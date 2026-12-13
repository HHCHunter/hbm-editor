import { Routine } from '../routine';
import { CONTROL, type SimNode } from '../world';

const f32 = Math.fround;

/**
 * ZAffectedByLightSwitch (affectedbylightswitch.cpp, all matched). Switches lamp geoms: the On list
 * gets the state, the Off list its inverse. Fields: m_OnGeoms +0x30, m_OffGeoms +0x4C, m_bState +0x68.
 */
export class AffectedByLightSwitch extends Routine {
  state = false;
  /** +0x69: a light switch has taken this lamp into its list (asserted clear before it is set). */
  claimed = false;
  private on: SimNode[] = [];
  private off: SimNode[] = [];

  override init(): void {
    this.on = this.refs(0x30);
    this.off = this.refs(0x4c);
    if (this.on.length <= 0 && this.off.length <= 0) {
      if (this.node.isA('ZROOM')) {
        this.remove();
        return;
      }
      this.on.push(this.node);
    }
    this.state = true;
  }

  override postInit(): void {
    this.setActiveAll(this.state);
  }

  /** The static SetActive(geom, on) 0x001D3600. Environment colours and light intensities aren't modelled. */
  static setActive(routine: Routine, geom: SimNode, on: boolean): void {
    if (geom.isA('ZENVIRONMENT')) return;
    if (geom.isA('ZParticleEmitter') && on) routine.sim.sendCommand(geom, routine.sim.messageId('Activate'), null, null);
    // A ZLIGHT first gets ZLIGHT::Activate 0x000ED300 (light-list control bits, static shadows),
    // which isn't modelled.
    if (on) routine.sim.makeActive(geom);
    else routine.sim.makeInactive(geom);
  }

  setActiveAll(on: boolean): void {
    for (const g of this.on) if (!g.deleted) AffectedByLightSwitch.setActive(this, g, on);
    for (const g of this.off) if (!g.deleted) AffectedByLightSwitch.setActive(this, g, !on);
  }

  setState(on: boolean): void {
    this.state = on;
    this.setActiveAll(on);
    const flicker = this.node.findRoutine('LightFlicker');
    // The engine skips this while a saved game loads (m_pEngineData->m_LoadingGame).
    if (flicker instanceof LightFlicker) flicker.setActive(on);
  }

  override command(msg: number, data: unknown): number {
    if (msg === this.sim.messageId('SetActive')) this.setState(!!data);
    else if (msg === this.sim.messageId('Activate')) this.setState(true);
    else if (msg === this.sim.messageId('Deactivate')) this.setState(false);
    return 0;
  }
}

/**
 * ZLightFlicker (lightflicker.cpp, matched: ctor 0x1DB930, SetActive 0x1DB8E0, Init 0x1DBA20, Toggle
 * 0x1DBCC0, FrameUpdate 0x1DBDE0).
 * Flickers its geoms on the game delta, with delays drawn from the C runtime's rand().
 * Fields: m_rSound +0x30, m_OnGeoms +0x34, m_OffGeoms +0x50, m_fOnTime +0x6C, m_fOffTime +0x70,
 * m_iFlickerTime +0x74 (u8).
 */
export class LightFlicker extends Routine {
  private switchRoutine: AffectedByLightSwitch | null = null;
  // Constructor 0x001DB930 (matched): on, no delay, the counter at 0x7E967699 (about 1e38).
  private state = true;
  private delay = 0;
  private counter = new Float32Array(new Uint32Array([0x7e967699]).buffer)[0]!;
  private on: SimNode[] = [];
  private off: SimNode[] = [];

  override init(): void {
    const found = this.node.findRoutine('AffectedByLightSwitch');
    this.switchRoutine = found instanceof AffectedByLightSwitch ? found : null;
    this.on = this.refs(0x34);
    this.off = this.refs(0x50);
    if (!this.u32(0x74)) this.activateFrameUpdate(false);
  }

  /**
   * ZLightFlicker::SetActive(bool) 0x001DB8E0 (matched), from the switch: switching on restarts the
   * flicker (its timed run from zero) unless the off time is zero; switching off stops it. The
   * engine skips the restart for timed flickers while ZSysInterface::m_lFrameCount (+0x44), which
   * starts at 1 and is never reset, is 2 or less: only before the game's first frames, never when a
   * level loads.
   */
  setActive(on: boolean): void {
    if (!on || this.f32(0x70) === 0) {
      this.deactivateFrameUpdate();
      return;
    }
    this.counter = 0;
    this.activateFrameUpdate(false);
  }

  override frameUpdate(): void {
    if (this.switchRoutine && !this.switchRoutine.state) return;
    const flickerTime = this.u32(0x74) & 0xff;
    const gameDelta = this.sim.clock.gameDelta;
    if (flickerTime) {
      if (flickerTime < this.counter && this.state) {
        this.deactivateFrameUpdate();
        return;
      }
      this.counter = f32(this.counter + gameDelta);
    }
    if (this.delay > 0) {
      this.delay = f32(this.delay - gameDelta);
      return;
    }
    this.state = !this.state;
    this.toggle();
    const time = this.state ? this.f32(0x6c) : this.f32(0x70);
    this.delay = f32(f32((this.sim.crtRandom.rand() % 101) * time) * f32(0.01));
  }

  private toggle(): void {
    if (this.switchRoutine) this.switchRoutine.setActiveAll(this.state);
    else if (this.on.length || this.off.length) {
      for (const g of this.on) this.setGeomActive(g, this.state);
      for (const g of this.off) this.setGeomActive(g, !this.state);
    } else this.setGeomActive(this.node, this.state);
    // PlaySound 0x001DBA50: sound isn't simulated.
  }

  /** SetActive(ZGEOM*, bool) 0x001DBBE0: lights change intensity, environments colour, anything else hides while off. */
  private setGeomActive(geom: SimNode, on: boolean): void {
    if (geom.deleted || geom.isA('ZLIGHT') || geom.isA('ZENVIRONMENT')) return;
    if (geom.active) this.sim.hide(geom, !on);
  }
}

/**
 * CLightOnOff::Command 0x001D62B0 (matched). Environments toggle colour (not modelled), lights are
 * enabled or disabled, anything else is made active or inactive.
 */
export class LightOnOff extends Routine {
  override command(msg: number): number {
    const on = msg === this.sim.messageId('Activate');
    if (!on && msg !== this.sim.messageId('Deactivate')) return 0;
    const node = this.node;
    if (node.isA('ZENVIRONMENT')) return 0;
    if (node.isA('ZLIGHT')) {
      const before = node.control;
      node.control = on ? node.control & ~CONTROL.DISABLED : node.control | CONTROL.DISABLED;
      if (before !== node.control) this.sim.setControl(node);
      return 0;
    }
    if (on) this.sim.makeActive(node);
    else this.sim.makeInactive(node);
    return 0;
  }
}
