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

/**
 * ZSpin (stdrouts.cpp, matched: FrameUpdate 0x13B200, Command 0x13B2C0). Rotates the owner's local
 * matrix by m_vSpeed per 1/60 s. Fields: m_msgStart +0x30, m_msgStop +0x32 (set by Init 0x13B080,
 * not recovered, so a scene's spins never start here), m_vSpeed +0x34.
 * CorrectMatrix (vt[36]) isn't decoded; it is taken to leave the matrix as it is.
 */
export class Spin extends Routine {
  private spinDown = false;
  private spinUp = false;
  private started = false;
  private rampStart = 0;
  private readonly speed = this.vec3(0x34);
  private readonly msgStart = 0;
  private readonly msgStop = 0;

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
    const angles = [f32(this.speed[0]! * dt), f32(this.speed[1]! * dt), f32(this.speed[2]! * dt)];
    const m = Float32Array.from(this.node.mat);
    rotateRows(m, angles);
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
    if (this.msgStart && msg === this.msgStart) {
      if (!this.spinUp && !this.started) {
        this.rampStart = this.sim.clock.ticks;
        this.spinUp = true;
        this.started = true;
      }
      if (this.node.control & CONTROL.RENDER_ENTRY) this.activateFrameUpdate(false);
    } else if (this.msgStop && msg === this.msgStop) {
      this.spinDown = true;
      this.spinUp = false;
      this.started = false;
      this.rampStart = this.sim.clock.ticks;
    }
    return 0;
  }
}
