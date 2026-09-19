import { addSeconds, ftol, type SceneClock } from './clock';
import type { CrtRandom, EngineRandom } from './rng';
import type { SeedRoutine, SeedValue } from './seed/types';
import type { SimNode } from './world';

// Routines (controllers) and the event lists that tick them, after ZEventBase, ZBaseConRout and
// ZEventList (events-and-frame-loop.md, "The event list" and "ZEventBase on PC").

export const EVENT = { TIMER: 0x08, FRAME: 0x10, COMMAND: 0x20, WHILE_PAUSED: 0x100, SCHEDULED: 0x1000 } as const;
const LISTED = EVENT.TIMER | EVENT.FRAME;
const REGISTERED = LISTED | EVENT.SCHEDULED;

/** EStatus. Routines receive events in Init..PostInit2. */
export const STATUS = { NEW: 0, INIT: 1, INIT2: 2, LOADED: 3, POSTINIT: 4, OK: 5, REMOVE: 6, END: 7 } as const;

/** Engine messages with fixed ids (the rest are assigned by name at load). */
export const MSG = { LOST_RENDER_ENTRY: 0x805, GAINED_RENDER_ENTRY: 0x806, SET_START_FRAME: 0x80a, SET_END_FRAME: 0x80b } as const;

/** What routines reach through the simulation. */
export interface SimContext {
  readonly clock: SceneClock;
  readonly events: EventList;
  readonly random: EngineRandom;
  readonly crtRandom: CrtRandom;
  /** Record that a controller changed a node's control word directly. */
  setControl(node: SimNode): void;
  messageId(name: string): number;
  sendCommand(target: SimNode, msg: number, data: unknown, sender: SimNode | null): void;
  makeActive(node: SimNode): void;
  makeInactive(node: SimNode): void;
  hide(node: SimNode, hidden: boolean): void;
  setMat(node: SimNode, mat: ArrayLike<number>): void;
  setPos(node: SimNode, pos: ArrayLike<number>): void;
  deleteGeom(node: SimNode): void;
  setVertAnimFrame(node: SimNode, frame: number): void;
  node(index: number): SimNode | null;
  /** ZEngineDataBase::m_fEvenOutTimers: phase-spreads new timers over ten slots. */
  nextTimerStagger(): number;
}

export class Routine {
  readonly name: string;
  readonly className: string | null;
  readonly node: SimNode;
  readonly sim: SimContext;
  readonly seed: SeedRoutine;
  /** m_lRoutCases: the cases this routine wants. */
  routCases: number;
  /** m_lEventLists: the cases it is actually registered for. */
  eventLists = 0;
  status: number = STATUS.NEW;
  readonly priority: number;
  timerInterval = 0;
  /** m_TimeNext: next due scene tick. */
  timeNext = 0;
  /** m_ClassCall: dispatched through the owner's class virtuals instead (not modelled). */
  classCall = false;
  // Intrusive event-list links.
  list = -1;
  prev: Routine | null = null;
  next: Routine | null = null;
  private dispatching = 0;

  constructor(sim: SimContext, node: SimNode, seed: SeedRoutine) {
    this.sim = sim;
    this.node = node;
    this.seed = seed;
    this.name = seed.name;
    this.className = seed.className;
    this.routCases = seed.routCases;
    this.priority = Math.max(0, Math.min(8, seed.priority));
  }

  get alive(): boolean {
    return this.status < STATUS.END;
  }

  // ---------------------------------------------------------------- loaded fields

  protected field(offset: number): SeedValue {
    return this.seed.fields[offset] ?? null;
  }
  protected f32(offset: number): number {
    const v = this.field(offset);
    return typeof v === 'number' ? Math.fround(v) : 0;
  }
  protected u32(offset: number): number {
    const v = this.field(offset);
    return typeof v === 'number' ? v >>> 0 : 0;
  }
  protected bool(offset: number): boolean {
    return this.field(offset) === true;
  }
  protected vec3(offset: number): Float32Array {
    const v = this.field(offset);
    return Float32Array.from(Array.isArray(v) && typeof v[0] === 'number' ? (v as number[]) : [0, 0, 0]);
  }
  protected enumValue(offset: number): number {
    return this.seed.enums[offset] ?? 0;
  }
  /** A ZMSG field: resolved to its id the way ZMessageResolver does at load (0 for none). */
  protected message(offset: number): number {
    const v = this.field(offset);
    return typeof v === 'string' && v ? this.sim.messageId(v) : 0;
  }
  protected refs(offset: number): SimNode[] {
    return (this.seed.refs[offset] ?? []).map((i) => this.sim.node(i)).filter((n): n is SimNode => !!n && !n.deleted);
  }

  // ---------------------------------------------------------------- virtuals (vt[14..17], [26..30], [33])

  init(): void {}
  init2(): void {}
  postInit(): void {}
  postInit2(): void {}
  end(): void {}
  frameUpdate(): void {}
  timeUpdate(): void {}
  command(_msg: number, _data: unknown): number {
    return 0;
  }
  schedUpdate(): void {}

  // ---------------------------------------------------------------- ZEventBase

  /** ZBaseConRout::DoEvent 0x000E1160. */
  doEvent(event: number, command: number, data: unknown): void {
    this.dispatching++;
    try {
      if (event === EVENT.FRAME) this.frameUpdate();
      else if (event === EVENT.TIMER) this.timeUpdate();
      else if (event === EVENT.COMMAND) this.command(command, data);
      else if (event === EVENT.SCHEDULED) this.schedUpdate();
    } finally {
      this.dispatching--;
    }
  }

  /** ZEventBase::Call 0x000E0F80: only statuses 1..5 receive events; a Remove completes afterwards. */
  call(event: number, data: unknown, command: number): boolean {
    if (this.status < STATUS.INIT || this.status > STATUS.OK) return true;
    this.doEvent(event, command, data);
    if (!this.alive) return false;
    if (this.status === STATUS.REMOVE) this.finishRemoval();
    return true;
  }

  /** ZEventBase::Remove: an event below OK goes straight to End; otherwise it ends after its dispatch. */
  remove(): void {
    if (!this.alive || this.status === STATUS.REMOVE) return;
    if (this.status < STATUS.OK) {
      this.finishRemoval();
      return;
    }
    this.status = STATUS.REMOVE;
    if (!this.dispatching) this.finishRemoval();
  }

  /** Step through End (vt[30]) and free the routine. */
  finishRemoval(): void {
    if (!this.alive) return;
    this.status = STATUS.END;
    this.end();
    this.sim.events.unlink(this);
    this.eventLists = 0;
    const list = this.node.routines;
    const i = list.indexOf(this);
    if (i >= 0) list.splice(i, 1);
  }

  /** ZEventBase::ActivateFrameUpdate 0x000E14E0. */
  activateFrameUpdate(alsoWhenPaused = false): void {
    this.routCases = (this.routCases & ~EVENT.WHILE_PAUSED) | (alsoWhenPaused ? EVENT.WHILE_PAUSED : 0) | EVENT.FRAME;
    this.changeEventActivity();
  }

  /** ZEventBase::DeactivateFrameUpdate 0x000E1510. */
  deactivateFrameUpdate(): void {
    this.routCases &= ~EVENT.FRAME;
    this.changeEventActivity();
  }

  /** ZEventBase::ActivateTimeUpdate 0x000E1520: new timers start phase-spread over ten slots. */
  activateTimeUpdate(interval: number): void {
    if (interval > 0) this.timerInterval = Math.fround(interval);
    this.timeNext = addSeconds(this.sim.clock.ticks, Math.fround(this.sim.nextTimerStagger() * this.timerInterval));
    this.routCases |= EVENT.TIMER;
    this.changeEventActivity();
  }

  deactivateTimeUpdate(): void {
    this.routCases &= ~EVENT.TIMER;
    this.changeEventActivity();
  }

  /**
   * ZEventBase::ChangeEventActivity 0x000E1420: register or unregister so the registered cases
   * match the wanted ones, with none wanted while the owner is inactive.
   */
  changeEventActivity(): void {
    if (!this.alive) return;
    let want = this.routCases;
    if (!this.node.active) want &= ~REGISTERED;
    const wantListed = (want & LISTED) !== 0;
    const isListed = this.list >= 0 && this.list < 9;
    if (wantListed && !isListed) this.sim.events.activate(this);
    else if (!wantListed && isListed) this.sim.events.deactivate(this);
    this.eventLists = (this.eventLists & ~REGISTERED) | (want & REGISTERED);
  }
}

/** ZEventList: nine updated priority lists (8 runs first) and the inactive list 9. */
export class EventList {
  private readonly heads: (Routine | null)[] = new Array<Routine | null>(10).fill(null);
  private readonly tails: (Routine | null)[] = new Array<Routine | null>(10).fill(null);
  private iterator: Routine | null = null;
  private current: Routine | null = null;

  unlink(r: Routine): void {
    if (r.list < 0) return;
    if (this.iterator === r) this.iterator = r.next;
    if (this.current === r) this.current = null;
    if (r.prev) r.prev.next = r.next;
    else this.heads[r.list] = r.next;
    if (r.next) r.next.prev = r.prev;
    else this.tails[r.list] = r.prev;
    r.prev = r.next = null;
    r.list = -1;
  }

  /** ZEventList::ActivateFrameUpdate 0x00061AB0: to the head of its priority list. */
  activate(r: Routine): void {
    this.unlink(r);
    const list = r.priority;
    r.list = list;
    r.next = this.heads[list] ?? null;
    if (r.next) r.next.prev = r;
    else this.tails[list] = r;
    this.heads[list] = r;
  }

  /** ZEventList::DeactivateFrameUpdate 0x00061AF0: to the tail of the inactive list. */
  deactivate(r: Routine): void {
    this.unlink(r);
    r.list = 9;
    r.prev = this.tails[9] ?? null;
    if (r.prev) r.prev.next = r;
    else this.heads[9] = r;
    this.tails[9] = r;
  }

  /** ZEventList::FrameUpdate 0x00061BF0. */
  frameUpdate(clock: SceneClock): void {
    for (let list = 8; list >= 0; list--) {
      for (let r = this.heads[list] ?? null; r; r = this.iterator) {
        // The iterator moves on before the event runs, so an event may unlink or free itself.
        this.iterator = r.next;
        this.current = r;
        if (!(r.eventLists & LISTED) || !r.node.active) continue;
        if (clock.paused && !(r.routCases & EVENT.WHILE_PAUSED)) continue;
        if (r.eventLists & EVENT.FRAME && !r.classCall) r.call(EVENT.FRAME, null, 0);
        if (this.current === r && r.alive && r.eventLists & EVENT.TIMER && !r.classCall && clock.ticks - r.timeNext >= 0) {
          r.timeNext = (r.timeNext + ftol(Math.fround(r.timerInterval * 1024))) | 0;
          r.call(EVENT.TIMER, null, 0);
        }
      }
    }
    this.iterator = null;
    this.current = null;
  }

  /** Routines currently in the updated lists, in update order. */
  *updated(): Generator<Routine> {
    for (let list = 8; list >= 0; list--) for (let r = this.heads[list] ?? null; r; r = r.next) yield r;
  }

  updatedCount(): number {
    let n = 0;
    for (const r of this.updated()) if (r) n++;
    return n;
  }
}
