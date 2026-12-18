import { vmmul } from '../rawMath';
import { MSG, Routine } from '../routine';
import { CONTROL } from '../world';

const f32 = Math.fround;

/**
 * Rotate each row of a 3×3 by euler angles, rows 2, 1, 0 in turn (0x000371C0 with 0x00037080):
 * about Z by a[2], then X by a[0], then Y by a[1], each step using the previous result.
 */
export function rotateRows(m: Float32Array, a: ArrayLike<number>): void {
  const cz = Math.cos(a[2]!), sz = Math.sin(a[2]!);
  const cx = Math.cos(a[0]!), sx = Math.sin(a[0]!);
  const cy = Math.cos(a[1]!), sy = Math.sin(a[1]!);
  for (const row of [2, 1, 0]) {
    let x = m[row * 3]!, y = m[row * 3 + 1]!, z = m[row * 3 + 2]!;
    [x, y] = [cz * x - sz * y, sz * x + cz * y];
    [y, z] = [cx * y - sx * z, sx * y + cx * z];
    [z, x] = [cy * z - sy * x, sy * z + cy * x];
    m[row * 3] = f32(x);
    m[row * 3 + 1] = f32(y);
    m[row * 3 + 2] = f32(z);
  }
}

type V3 = [number, number, number];

/** vsetlen 0x00036A10: scale to length `to`; a zero vector is left alone. */
function scaleTo(v: V3, to: number): void {
  const len = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
  if (len === 0) return;
  const s = to / len;
  for (let i = 0; i < 3; i++) v[i] = f32(v[i]! * s);
}

/**
 * vnorm 0x000280A0 (IOI's x87 asm): normalise in place and return the length as a float (0, untouched,
 * for a zero vector). 1/len stays on the x87 stack; only the stores and the result are rounded.
 */
function vnorm(m: Float32Array, at: number): number {
  const x = m[at]!, y = m[at + 1]!, z = m[at + 2]!;
  if (x === 0 && y === 0 && z === 0) return 0;
  const len = Math.sqrt(x * x + y * y + z * z);
  const inv = 1 / len;
  m[at] = f32(x * inv);
  m[at + 1] = f32(y * inv);
  m[at + 2] = f32(z * inv);
  return f32(len);
}

/** vcross 0x000286E0: a × b into m at `out`. */
function cross(m: Float32Array, out: number, a: V3, b: V3): void {
  m[out] = f32(a[1] * b[2] - a[2] * b[1]);
  m[out + 1] = f32(a[2] * b[0] - a[0] * b[2]);
  m[out + 2] = f32(a[0] * b[1] - a[1] * b[0]);
}

const row = (m: Float32Array, at: number): V3 => [m[at]!, m[at + 1]!, m[at + 2]!];

/**
 * createmat 0x00037550 as CorrectMatrix calls it: rebuild an orthonormal basis from row 0, with row 1 as the
 * up hint. A degenerate row 0 becomes (0, 0, 1); one almost along the hint becomes (0, 1, 0).
 * Then row 2 = normalise(up × row 0) and row 1 = row 0 × row 2.
 */
function orthonormalize(m: Float32Array): void {
  if (vnorm(m, 0) < f32(1.220703125e-4)) m.set([0, 0, 1], 0);
  const up = row(m, 3);
  const r0 = row(m, 0);
  if (Math.abs(up[2] * r0[2] + up[1] * r0[1] + r0[0] * up[0]) > f32(0.9998779296875)) m.set([0, 1, 0], 0);
  cross(m, 6, up, row(m, 0));
  vnorm(m, 6);
  cross(m, 3, row(m, 0), row(m, 6));
}

/**
 * ZSpin (stdrouts.cpp, a CBaseEvent<ZGEOM>): FrameUpdate 0x13B200, Command 0x13B2C0 and
 * CorrectMatrix 0x13AE90 matched; Init 0x13B080 parked (behaviour exact). Retail sums CorrectMatrix's
 * length and dot product z first, as here, though the C++ spells them x first. Turns the owner's
 * local matrix by m_vSpeed per 1/60 s while it is on screen, pulling the rows back onto their
 * circles about the spin axis each frame. Field: m_vSpeed +0x34 (degrees, turned to radians in the
 * local frame by Init).
 */
export class Spin extends Routine {
  private spinDown = false;
  private spinUp = false;
  private started = false;
  private rampStart = 0;
  private speed: V3 = [0, 0, 0];
  private msgStart = 0;
  private msgStop = 0;
  private axis: V3 = [0, 0, 0];
  private axisDot: V3 = [0, 0, 0];
  private radius: V3 = [0, 0, 0];

  override init(): void {
    const degrees = this.vec3(0x34);
    const k = f32(0.017453292);
    const speed = [f32(degrees[0]! * k), f32(degrees[1]! * k), f32(degrees[2]! * k)];
    // Into the local frame: R·v with the geom's own matrix (vmmul(out, v, m) 0x00035F50).
    vmmul(speed, this.node.mat);
    this.speed = speed as V3;
    this.spinDown = this.spinUp = this.started = false;
    this.msgStart = this.sim.messageId('MSG_StartAnimation');
    this.msgStop = this.sim.messageId('MSG_StopAnimation');
    this.axis = [...this.speed];
    scaleTo(this.axis, 1);
    const m = this.node.mat;
    const [ax, ay, az] = this.axis;
    const dot = (at: number) => f32(m[at]! * ax + m[at + 1]! * ay + m[at + 2]! * az);
    this.axisDot = [dot(6), dot(3), dot(0)];
    this.radius = this.axisDot.map((d) => (Math.abs(d) < 1 ? f32(Math.sqrt(1 - d * d)) : 0)) as V3;
    this.node.cameraMessages = true;
  }

  /** CorrectMatrix 0x0013AE90: each row back onto its circle about the axis, then re-orthonormalised. */
  private correctMatrix(m: Float32Array): void {
    [6, 3, 0].forEach((at, i) => {
      const c = this.axis.map((a) => f32(a * this.axisDot[i]!)) as V3;
      const d = [f32(m[at]! - c[0]), f32(m[at + 1]! - c[1]), f32(m[at + 2]! - c[2])] as V3;
      const len = Math.sqrt(d[2] * d[2] + d[1] * d[1] + d[0] * d[0]);
      if (len > 0) {
        // IOI divides by |d|, so this isn't an exact projection.
        const p = f32((d[2] * this.axis[2] + d[1] * this.axis[1] + d[0] * this.axis[0]) / len);
        for (let k = 0; k < 3; k++) d[k] = f32(d[k]! - f32(this.axis[k]! * p));
      }
      scaleTo(d, this.radius[i]!);
      for (let k = 0; k < 3; k++) m[at + k] = f32(d[k]! + c[k]!);
    });
    orthonormalize(m);
  }

  override frameUpdate(): void {
    const dt = f32(this.sim.clock.delta * 60);
    const elapsed = this.sim.clock.ticks - this.rampStart;
    if (this.spinDown) {
      if (elapsed > 0x800) {
        this.spinDown = false;
        this.deactivateFrameUpdate();
      }
    } else if (this.spinUp && elapsed > 0x400) {
      this.spinUp = false;
    }
    const angles = [f32(this.speed[0] * dt), f32(this.speed[1] * dt), f32(this.speed[2] * dt)];
    const m = Float32Array.from(this.node.mat);
    rotateRows(m, angles);
    this.correctMatrix(m);
    this.sim.setMat(this.node, m);
  }

  override command(msg: number): number {
    if (msg === MSG.GAINED_RENDER_ENTRY) {
      this.activateFrameUpdate(false);
      return 0;
    }
    if (msg === MSG.LOST_RENDER_ENTRY) {
      this.deactivateFrameUpdate();
      return 0;
    }
    if (msg === this.msgStart) {
      if (!this.spinUp && !this.started) {
        this.rampStart = this.sim.clock.ticks;
        this.spinUp = true;
        this.started = true;
      }
      if (this.node.control & CONTROL.RENDER_ENTRY) this.activateFrameUpdate(false);
    } else if (msg === this.msgStop) {
      this.spinDown = true;
      this.spinUp = false;
      this.started = false;
      this.rampStart = this.sim.clock.ticks;
    }
    return 0;
  }
}
