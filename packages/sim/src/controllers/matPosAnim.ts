import type { MatPosKeys } from '@hbm/formats';
import { ftol } from '../clock';
import { MSG, Routine } from '../routine';
import { RAW_IDENTITY, quatToRaw, rowsMul, rowsTMul, slerp, vmmul } from '../rawMath';

const f = Math.fround;

/**
 * ZRunMatPosAnim (0x1C bytes inside ZMatPosAnim at +0x30): Create 0x00038610, SetStartTime
 * 0x00038540, SetFrameStart/End 0x00038560/0x000385C0 and the interpolators ZKeysDepack::DepackV3
 * 0x00039940 / DepackQ4 0x00039A20 matched; Run 0x000382C0 parked.
 */
export class RunMatPosAnim {
  startTime = 0;
  fps = 0;
  loop = false;
  keys: MatPosKeys | null = null;
  start = 0;
  end = 0;

  create(keys: MatPosKeys, start: number, loop: boolean, fps: number): void {
    this.keys = keys;
    this.startTime = start;
    this.loop = loop;
    this.fps = fps;
    this.setFrameStart(0);
    this.setFrameEnd(-1);
  }

  /** Clamped to the keys' frames. */
  setFrameStart(frame: number): void {
    const keys = this.keys;
    if (!keys) return;
    this.start = f(frame < keys.first ? keys.first : frame > keys.last ? keys.last : frame);
  }

  /** Outside the keys' frames means the last frame. */
  setFrameEnd(frame: number): void {
    const keys = this.keys;
    if (!keys) return;
    this.end = f(frame < keys.first || frame > keys.last ? keys.last : frame);
  }

  /**
   * Pose at scene time `t` (ticks) into `mat` (stored form) and `pos`. Returns the key position,
   * or −1 once a non-looping animation has passed its end (posed at the end frame).
   */
  run(t: number, mat: number[], pos: number[]): number {
    const keys = this.keys;
    if (!keys) {
      mat.splice(0, 9, ...RAW_IDENTITY);
      pos.splice(0, 3, 0, 0, 0);
      return 0;
    }
    const { start, end } = this;
    const reversed = start > end;
    const elapsed = Math.max(0, (t - this.startTime) | 0);
    const fps = ftol(this.fps);
    const ticks = reversed ? (ftol(f(start * 1024)) - elapsed * fps) | 0 : (elapsed * fps - ftol(f(start * -1024))) | 0;

    let frame: number;
    let finished = false;
    if (!this.loop && (reversed ? ticks <= end * 1024 : ticks >= end * 1024)) {
      finished = true;
      frame = end;
    } else if (end - start === 0) {
      frame = start;
    } else {
      const span = ftol(f(end - start)) << 10;
      const rel = (ticks - ftol(f(start * 1024))) | 0;
      frame = f(f((span ? rel % span : 0) * (1 / 1024)) + start);
    }

    let key = f((frame - keys.first) / keys.step);
    if (key > keys.samples - 1) key = keys.samples - 1;

    this.position(key, pos);
    mat.splice(0, 9, ...quatToRaw(this.rotation(key)));
    if (finished) return this.loop ? start : -1;
    return key;
  }

  /**
   * 0x00039940: the key at or before the sample, blended linearly towards the next. The fraction
   * stays on the x87 stack in the matched DepackV3, so unlike DepackQ4's it isn't rounded to a float.
   */
  private position(key: number, out: number[]): void {
    const keys = this.keys!;
    const i = ftol(key);
    const k = keys.positionKeyOfSample[i] ?? 0;
    const from = keys.positionSampleOfKey[k] ?? 0;
    const p = keys.positions;
    out.splice(0, 3, p[k * 3]!, p[k * 3 + 1]!, p[k * 3 + 2]!);
    if (i >= keys.samples - 1) return;
    const to = keys.positionSampleOfKey[k + 1];
    if (to === undefined) return;
    const t = (key - from) / (to - from);
    if (t === 0) return;
    for (let c = 0; c < 3; c++) out[c] = f((p[(k + 1) * 3 + c]! - out[c]!) * t + out[c]!);
  }

  /** 0x00039A20: the same for rotations, blended with the engine's quaternion blend. */
  private rotation(key: number): number[] {
    const keys = this.keys!;
    const i = ftol(key);
    const k = keys.rotationKeyOfSample[i] ?? 0;
    const from = keys.rotationSampleOfKey[k] ?? 0;
    const q = keys.rotations;
    const a = q.slice(k * 4, k * 4 + 4);
    if (i >= keys.samples - 1) return a;
    const to = keys.rotationSampleOfKey[k + 1];
    if (to === undefined) return a;
    const t = f((key - from) / (to - from));
    return t === 0 ? a : slerp(a, q.slice((k + 1) * 4, (k + 1) * 4 + 4), t);
  }
}

/**
 * ZMatPosAnim (zmatposanim.cpp: FrameUpdate 0x0013E1F0 and SetAnimFrameTime 0x0013DD10 matched;
 * Init 0x0013D840 and Command 0x0013DEC0 parked, behaviour identical; the constructor, via the
 * factory producer 0x0013DDE0, decoded from the exe). Moves its geom along matrix and position keys.
 *
 * Fields: m_msgActivate +0x4C, m_vOffset +0x50, m_bDelete +0x8C, m_bDeactivate +0x8D,
 * m_bDeleteEmptyParent +0x8E, m_bRunOffScreen +0x8F, m_bRotFix +0x90, m_bLoop +0x91,
 * m_bGetMatPos +0x92, m_bRelative +0x93, m_bAutoStart +0x94, m_fMaxKeyDistOnCam +0xC4,
 * m_fFPS +0xC8, m_lFrameStart +0xCC, m_lFrameEnd +0xD0, m_Phase +0xD4.
 */
export class MatPosAnim extends Routine {
  readonly anim = new RunMatPosAnim();
  private offset = [0, 0, 0];
  private relativeOffset = [0, 0, 0];
  private matOffset = [...RAW_IDENTITY];
  /** m_mRotMat: reset by the constructor and never set by the routine itself. */
  private readonly rotMat = [...RAW_IDENTITY];
  private runOffScreen = false;
  private active = true;
  private stopTime = 0;
  /** m_fElapsedTime: where the animation's clock starts, in scene seconds relative to its start. */
  private elapsedTime = 0;

  /** A loaded bool, or the constructor's default when the scene doesn't set it. */
  private flag(offset: number, fallback: boolean): boolean {
    const v = this.seed.fields[offset];
    return typeof v === 'boolean' ? v : fallback;
  }
  private get fps() {
    const v = this.seed.fields[0xc8];
    return typeof v === 'number' ? f(v) : 25;
  }

  override init(): void {
    const keys = this.node.seed.matPosKeys;
    if (!keys) {
      this.remove();
      return;
    }
    this.offset = Array.from(this.vec3(0x50));
    this.runOffScreen = this.flag(0x8f, false);
    const m0: number[] = [];
    const p0: number[] = [];
    this.anim.create(keys, this.sim.clock.ticks, this.flag(0x91, true), this.fps);
    this.matOffset = [...RAW_IDENTITY];
    if (this.flag(0x93, true)) {
      // GetRootTM, then into the parent's space: the geom's own parent-local placement.
      this.matOffset = Array.from(this.node.mat);
      this.offset = Array.from(this.node.pos);
      this.anim.run(this.sim.clock.ticks, m0, p0);
      vmmul(p0, this.rotMat);
      for (let i = 0; i < 3; i++) this.offset[i] = f(this.offset[i]! - p0[i]!);
      rowsTMul(this.matOffset, m0);
    }
    if (this.flag(0x90, false)) {
      this.anim.run(this.sim.clock.ticks, m0, p0);
      this.relativeOffset = p0.map((v) => f(-v));
    }
    const frameStart = this.u32(0xcc) | 0;
    const frameEnd = this.u32(0xd0) | 0;
    if (frameStart) this.anim.setFrameStart(frameStart);
    if (frameEnd) this.anim.setFrameEnd(frameEnd);
    if (this.flag(0x92, false)) {
      this.anim.run(this.sim.clock.ticks, m0, p0);
      for (let i = 0; i < 3; i++) p0[i] = f(p0[i]! + this.offset[i]!);
      this.setMatPos(m0, p0);
    }
    if (!this.flag(0x94, true)) {
      this.runOffScreen = true;
      this.deactivateFrameUpdate();
      this.active = false;
    }
    if (!this.runOffScreen) {
      this.node.cameraMessages = true;
      this.deactivateFrameUpdate();
    }
    let rand = 0;
    const phase = this.enumValue(0xd4);
    if (phase === 1) rand = this.sim.random.randFloat();
    else if (phase === 2) {
      // The engine reseeds with the parent group's pointer; any stable per-group seed does.
      const saved = this.sim.random.rand();
      this.sim.random.seed = (this.node.parent?.index ?? 0) >>> 0;
      rand = this.sim.random.randFloat();
      this.sim.random.seed = saved;
    }
    // In frames, not seconds: the engine doesn't divide by the frame rate here.
    this.elapsedTime = f(this.elapsedTime - f(f(this.anim.end - this.anim.start) * rand));
  }

  private setMatPos(mat: number[], pos: number[]): void {
    this.sim.setMat(this.node, mat);
    this.sim.setPos(this.node, pos);
  }

  /** SetAnimFrameTime 0x0013DD10: pose at `t` seconds and return Run's result. */
  setAnimFrameTime(t: number): number {
    const m: number[] = [];
    const p: number[] = [];
    const result = this.anim.run(ftol(f(t * 1024)), m, p);
    vmmul(p, this.rotMat);
    if (this.flag(0x90, false)) {
      for (let i = 0; i < 3; i++) p[i] = f(p[i]! + this.relativeOffset[i]!);
      vmmul(p, this.matOffset);
      for (let i = 0; i < 3; i++) p[i] = f(p[i]! - this.relativeOffset[i]!);
    }
    const mat = [...this.matOffset];
    rowsMul(mat, m);
    for (let i = 0; i < 3; i++) p[i] = f(p[i]! + this.offset[i]!);
    this.setMatPos(mat, p);
    return result;
  }

  override frameUpdate(): void {
    const t = f(((this.sim.clock.ticks - ftol(f(this.elapsedTime * 1024))) | 0) * (1 / 1024));
    if (this.setAnimFrameTime(t) >= 0) return;
    if (this.flag(0x8c, true)) {
      const parent = this.node.parent;
      if (this.flag(0x8e, false) && parent && parent.children.filter((c) => !c.deleted).length === 1) this.sim.deleteGeom(parent);
      else this.sim.deleteGeom(this.node);
      return;
    }
    if (this.flag(0x8d, false)) {
      this.sim.makeInactive(this.node);
      return;
    }
    this.deactivateFrameUpdate();
    this.active = false;
  }

  override command(msg: number, data: unknown): number {
    const is = (name: string) => msg === this.sim.messageId(name);
    switch (msg) {
      case MSG.GAINED_RENDER_ENTRY:
        if (!this.runOffScreen && this.active) this.activateFrameUpdate(false);
        return 0;
      case MSG.LOST_RENDER_ENTRY:
        if (!this.runOffScreen && this.active) this.deactivateFrameUpdate();
        return 0;
      case MSG.SET_START_FRAME:
        this.anim.setFrameStart(typeof data === 'number' ? data : 0);
        return 0;
      case MSG.SET_END_FRAME:
        this.anim.setFrameEnd(typeof data === 'number' ? data : -1);
        return 0;
    }
    if (!(this.stopTime >> 10) && is('StopAnim')) {
      this.stopTime = this.sim.clock.ticks;
      this.deactivateFrameUpdate();
      this.active = false;
    } else if (is('ForceStopAnim')) {
      this.deactivateFrameUpdate();
    } else if (this.stopTime >> 10 && is('ContinueAnim')) {
      // No start-time compensation: the animation jumps ahead by the time it was stopped.
      this.stopTime = 0;
      this.activateFrameUpdate(false);
      this.active = true;
    } else if (msg === this.message(0x4c)) {
      this.active = true;
      this.anim.startTime = this.sim.clock.ticks;
      this.activateFrameUpdate(false);
      if (this.elapsedTime === 0) this.frameUpdate();
    } else if (is('RunOffScreen')) {
      // RunOffscreen 0x0013D820: store the flag, and run when it's set.
      this.runOffScreen = !!data;
      if (this.runOffScreen) this.activateFrameUpdate(false);
    } else if (is('FrameCurrent')) {
      this.setAnimFrameTime(f((typeof data === 'number' ? data : 0) / this.anim.fps));
    } else if (is('ReloadRelativePos')) {
      const m: number[] = [];
      const p: number[] = [];
      this.matOffset = Array.from(this.node.mat);
      this.offset = Array.from(this.node.pos);
      this.anim.run(this.anim.startTime, m, p);
      vmmul(p, this.rotMat);
      for (let i = 0; i < 3; i++) this.offset[i] = f(this.offset[i]! - p[i]!);
      rowsTMul(this.matOffset, m);
    }
    return 0;
  }
}
