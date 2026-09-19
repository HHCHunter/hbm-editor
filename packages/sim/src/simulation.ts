import { SceneClock } from './clock';
import { createRoutine } from './controllers/registry';
import { CrtRandom, EngineRandom } from './rng';
import { EVENT, EventList, MSG, STATUS, type Routine, type SimContext } from './routine';
import type { SimSeed } from './seed/types';
import { CONTROL, SimNode, emptyChanges, type FrameChanges } from './world';

export interface SimulationOptions {
  /**
   * Give every active geom with a model a render entry once loading ends, as if the whole level
   * were in view. The engine only does this for geoms in the rooms it draws, which the editor
   * doesn't model, so controllers that run only on screen (vertex animation, spins) all run.
   * Turn it off to compare with golden traces: there, render-entry-gated routines get their
   * Init-time frame update and then stay idle unless the camera sees them.
   */
  everythingInView?: boolean;
  /** The scene clock while the level loads (routines stamp start times in Init). */
  startTicks?: number;
}

/** Message ids the engine fixes; names get ids from here on, as ZMessageResolver assigns them at load. */
const FIRST_NAMED_MESSAGE = 0x2000;

/**
 * One scene's ambient simulation: the geoms, their routines and the clocks, stepped one engine
 * frame at a time (ZEngineDataBase::MainLoop's simulation block).
 */
export class Simulation implements SimContext {
  readonly clock = new SceneClock();
  readonly events = new EventList();
  readonly random = new EngineRandom();
  readonly crtRandom = new CrtRandom();
  readonly nodes: SimNode[] = [];
  frame = 0;
  private readonly messageIds = new Map<string, number>();
  private timerStagger = 0;
  private changes: FrameChanges = emptyChanges();
  private readonly options: Required<SimulationOptions>;

  constructor(
    readonly seed: SimSeed,
    options: SimulationOptions = {},
  ) {
    this.options = { everythingInView: true, startTicks: 0, ...options };
    this.clock.set(this.options.startTicks);
    this.clock.set(this.options.startTicks);
    this.load();
  }

  // ---------------------------------------------------------------- load

  private load(): void {
    for (const s of this.seed.nodes) this.nodes[s.index] = new SimNode(s);
    for (const node of this.nodes) {
      const parent = node.seed.parent >= 0 ? this.nodes[node.seed.parent] : undefined;
      if (parent) {
        node.parent = parent;
        parent.children.push(node);
      }
    }
    // Inactive parents make their subtrees inactive.
    for (const node of this.nodes) if (node.parent && !node.parent.active) node.control |= CONTROL.INACTIVE;

    // Routines are created with their class's wanted cases (InitBaseConRout), then stepped
    // through the load statuses one phase at a time.
    const routines: Routine[] = [];
    for (const node of this.nodes) {
      for (const seed of node.seed.routines) {
        const r = createRoutine(this, node, seed);
        node.routines.push(r);
        routines.push(r);
        r.changeEventActivity();
      }
    }
    const phases: [number, (r: Routine) => void][] = [
      [STATUS.INIT, (r) => r.init()],
      [STATUS.INIT2, (r) => r.init2()],
      [STATUS.LOADED, () => {}],
      [STATUS.POSTINIT, (r) => r.postInit()],
      [STATUS.OK, (r) => r.postInit2()],
    ];
    for (const [status, run] of phases) {
      for (const r of routines) {
        if (!r.alive || r.status === STATUS.REMOVE) continue;
        r.status = status;
        run(r);
        if (r.alive && (r.status as number) === STATUS.REMOVE) r.finishRemoval();
      }
    }
    if (this.options.everythingInView) {
      for (const node of this.nodes) if (node.prim && node.active) this.gainRenderEntry(node);
    }
  }

  // ---------------------------------------------------------------- frames

  /**
   * One engine frame. `realSeconds` advances the clocks; pass `sceneTicks` instead to replay a
   * recorded run's scene clock exactly.
   */
  step(realSeconds: number, sceneTicks?: number): FrameChanges {
    this.changes = emptyChanges();
    this.frame++;
    if (sceneTicks === undefined) this.clock.advance(realSeconds);
    else {
      this.clock.gameDelta = Math.fround(realSeconds);
      this.clock.set(sceneTicks);
    }
    // UpdateMovedGeoms is room and light bookkeeping; it clears the moved bits.
    for (const i of this.previousMoved) {
      const node = this.nodes[i];
      if (node) node.control &= ~CONTROL.MOVED;
    }
    // ScheduleEvents runs script threads, which aren't simulated yet.
    this.events.frameUpdate(this.clock);
    this.previousMoved = [...this.changes.moved];
    return this.changes;
  }
  private previousMoved: number[] = [];

  // ---------------------------------------------------------------- SimContext

  node(index: number): SimNode | null {
    return this.nodes[index] ?? null;
  }

  messageId(name: string): number {
    let id = this.messageIds.get(name);
    if (id === undefined) {
      id = FIRST_NAMED_MESSAGE + this.messageIds.size;
      this.messageIds.set(name, id);
    }
    return id;
  }

  nextTimerStagger(): number {
    const stagger = this.timerStagger;
    this.timerStagger = this.timerStagger + 0.1 >= 1 ? 0 : Math.fround(this.timerStagger + 0.1);
    return stagger;
  }

  /** ZGEOM::SendCommand: the geom's own handler (none modelled), then CallEvents(0x20). */
  sendCommand(target: SimNode, msg: number, data: unknown, _sender: SimNode | null): void {
    if (target.deleted) return;
    for (const r of [...target.routines]) {
      if (!r.alive || r.classCall || r.status < STATUS.INIT || r.status > STATUS.OK) continue;
      r.doEvent(EVENT.COMMAND, msg, data);
      if (target.deleted) return;
      if (r.alive && r.status === STATUS.REMOVE) r.finishRemoval();
    }
  }

  /** Send a message by name, as scripts and editor tools do. */
  send(target: SimNode, name: string, data: unknown = null): void {
    this.sendCommand(target, this.messageId(name), data, null);
  }

  setControl(node: SimNode): void {
    this.changes.control.add(node.index);
  }

  setMat(node: SimNode, mat: ArrayLike<number>): void {
    node.mat.set(mat);
    node.control |= CONTROL.MOVED;
    this.changes.moved.add(node.index);
  }

  setPos(node: SimNode, pos: ArrayLike<number>): void {
    node.pos.set(pos);
    node.control |= CONTROL.MOVED;
    this.changes.moved.add(node.index);
  }

  setVertAnimFrame(node: SimNode, frame: number): void {
    if (node.vertAnimFrame === frame) return;
    node.vertAnimFrame = frame;
    this.changes.vertAnim.add(node.index);
  }

  hide(node: SimNode, hidden: boolean): void {
    const before = node.control;
    node.control = hidden ? node.control | CONTROL.HIDDEN : node.control & ~CONTROL.HIDDEN;
    if (before !== node.control) this.changes.control.add(node.index);
  }

  /** ZBaseGeom::MakeInactive: groups take their children with them; routines stop updating. */
  makeInactive(node: SimNode): void {
    if (node.deleted) return;
    const visit = (n: SimNode) => {
      const was = n.control;
      n.control |= CONTROL.INACTIVE;
      if (was !== n.control) {
        this.changes.control.add(n.index);
        this.loseRenderEntry(n);
        for (const r of n.routines) r.changeEventActivity();
      }
      if (n.isA('ZGROUP')) for (const c of n.children) visit(c);
    };
    visit(node);
  }

  /** ZBaseGeom::MakeActive: refused under an inactive parent; groups bring their children back. */
  makeActive(node: SimNode): void {
    if (node.deleted || (node.parent && !node.parent.active)) return;
    const visit = (n: SimNode) => {
      const was = n.control;
      n.control &= ~CONTROL.INACTIVE;
      if (was !== n.control) {
        this.changes.control.add(n.index);
        for (const r of n.routines) r.changeEventActivity();
        if (this.options.everythingInView && n.prim) this.gainRenderEntry(n);
      }
      if (n.isA('ZGROUP')) for (const c of n.children) visit(c);
    };
    visit(node);
  }

  /** ZGEOM::Delete: the geom and everything under it go, with their routines. */
  deleteGeom(node: SimNode): void {
    const visit = (n: SimNode) => {
      if (n.deleted) return;
      n.deleted = true;
      this.changes.deleted.add(n.index);
      for (const r of [...n.routines]) r.finishRemoval();
      for (const c of n.children) visit(c);
    };
    visit(node);
  }

  /** ZRenderEntryGeom's constructor: control 0x1000, then 0x806 when the geom asked for camera messages. */
  private gainRenderEntry(node: SimNode): void {
    if (node.control & CONTROL.RENDER_ENTRY) return;
    node.control |= CONTROL.RENDER_ENTRY;
    if (node.cameraMessages) this.sendCommand(node, MSG.GAINED_RENDER_ENTRY, null, null);
  }

  private loseRenderEntry(node: SimNode): void {
    if (!(node.control & CONTROL.RENDER_ENTRY)) return;
    node.control &= ~CONTROL.RENDER_ENTRY;
    if (node.cameraMessages) this.sendCommand(node, MSG.LOST_RENDER_ENTRY, null, null);
  }
}
