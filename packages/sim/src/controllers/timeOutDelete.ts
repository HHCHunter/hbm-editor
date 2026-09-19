import { addSeconds } from '../clock';
import { Routine } from '../routine';

/**
 * CTimeOutDelete (allocmany.cpp, matched: Init 0x0FFE80, StartCountdown 0x0FFD20, FrameUpdate
 * 0x0FFD60, Command 0x0FFDF0). After m_fTimeOut seconds, make the owner inactive or delete it.
 * Fields: m_fTimeOut +0x30, m_msgActivate +0x34, m_bAutoStart +0x36, m_eOperation +0x38,
 * m_fEndTime +0x3C.
 */
export class TimeOutDelete extends Routine {
  private endTime = 0;
  private get timeOut() {
    return this.f32(0x30);
  }

  override init(): void {
    if (this.bool(0x36) && this.node.active) this.startCountdown();
  }

  private startCountdown(): void {
    this.endTime = addSeconds(this.sim.clock.ticks, this.timeOut);
    this.activateFrameUpdate(false);
  }

  override frameUpdate(): void {
    if (this.endTime > this.sim.clock.ticks) return;
    switch (this.enumValue(0x38)) {
      case 0:
        this.deactivateFrameUpdate();
        // A pooled ZAllocMany instance would also go back to its pool (FreeOne); not modelled.
        this.sim.makeInactive(this.node);
        break;
      case 1:
        this.sim.deleteGeom(this.node);
        break;
    }
  }

  override command(msg: number): number {
    if (msg === this.message(0x34)) this.startCountdown();
    return 0;
  }
}
