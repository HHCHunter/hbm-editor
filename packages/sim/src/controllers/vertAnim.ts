import { subtractSeconds, ticksToSeconds } from '../clock';
import { MSG, Routine } from '../routine';

const f32 = Math.fround;

/**
 * ZVertAnim (zvertanim.cpp, a CBaseEvent<ZSTDOBJ>: FrameUpdate 0x142AE0 and Command 0x142900
 * matched; Init 0x142750 parked on nine stack displacements, behaviour identical; CopyData
 * 0x1429C0 matched but not modelled). Plays the vertex animation stored on the owner's
 * primitive. Fields: m_msgActivate +0x30, m_fFrameNr +0x34, m_lFrameStart +0x38, m_lFrameEnd +0x3C,
 * m_fStartTime +0x40, m_fFPS +0x44, m_bRunOffScreen +0x48, m_bForceUpdate +0x49, m_bDelete +0x4A,
 * m_bDeleteEmptyParent +0x4B, m_bDeactivate +0x4C, m_bLoop +0x4D, m_bAutoStart +0x4E, m_Phase +0x50.
 */
export class VertAnim extends Routine {
  private frameNr = 0;
  private startTime = 0;
  private get fps() {
    return this.f32(0x44);
  }
  private get runOffScreen() {
    return this.bool(0x48);
  }

  override init(): void {
    // ExGeomData _lControl |= 2 comes first; it is separate from CameraMessages and isn't modelled.
    if (!this.bool(0x4e)) this.deactivateFrameUpdate();
    this.startTime = this.sim.clock.ticks;
    const info = this.node.seed.vertAnim;
    if (!info) {
      this.remove();
      return;
    }
    this.frameNr = info.first;
    // After the Remove above: a geom without a vertex animation never gets camera messages.
    this.node.cameraMessages = true;
    if (!this.runOffScreen) this.deactivateFrameUpdate();
    let rand = 0;
    const phase = this.enumValue(0x50);
    if (phase === 1) rand = this.sim.random.randFloat();
    else if (phase === 2) {
      // The engine reseeds with the parent group's pointer; any stable per-group seed does.
      const saved = this.sim.random.rand();
      this.sim.random.seed = (this.node.parent?.index ?? 0) >>> 0;
      rand = this.sim.random.randFloat();
      this.sim.random.seed = saved;
    }
    this.startTime = subtractSeconds(this.startTime, f32(f32(f32((info.count - 1) / this.fps) * info.step) * rand));
  }

  override command(msg: number): number {
    if (msg === MSG.LOST_RENDER_ENTRY) {
      if (!this.runOffScreen) this.deactivateFrameUpdate();
    } else if (msg === MSG.GAINED_RENDER_ENTRY) {
      if (!this.runOffScreen) this.activateFrameUpdate(false);
      this.sim.setVertAnimFrame(this.node, this.frameNr);
    } else if (msg === this.message(0x30)) {
      this.sim.makeActive(this.node);
      this.activateFrameUpdate(false);
      this.startTime = this.sim.clock.ticks;
      this.frameNr = 0;
      this.frameUpdate();
    }
    return 0;
  }

  override frameUpdate(): void {
    const info = this.node.seed.vertAnim;
    if (!info) {
      this.remove();
      return;
    }
    const { first, step, count } = info;
    if (count === 1) return;
    const t = (this.sim.clock.ticks - this.startTime) * Math.trunc(this.fps) + first * 0x400;
    if (!this.bool(0x4d) && t > ((count - 1) * step + first) * 1024) {
      if (this.bool(0x4a)) {
        const parent = this.node.parent;
        if (this.bool(0x4b) && parent && parent.children.filter((c) => !c.deleted).length === 1) this.sim.deleteGeom(parent);
        else this.sim.deleteGeom(this.node);
        return;
      }
      if (this.bool(0x4c)) {
        this.sim.makeInactive(this.node);
        return;
      }
      this.deactivateFrameUpdate();
      return;
    }
    const k = Math.trunc((this.u32(0x38) * 0x400 - first * 1024 + t) / step) % ((count - 1) * 1024);
    this.frameNr = f32(f32(ticksToSeconds(k | 0) * step) + first);
    this.sim.setVertAnimFrame(this.node, this.frameNr);
  }
}
