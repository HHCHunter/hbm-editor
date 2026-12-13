// The engine's clocks (events-and-frame-loop.md, "One frame"). Everything the simulation schedules
// runs on the scene clock: an i32 count of 1/1024 s ticks that stands still while paused. The
// scene delta is the change since the previous frame, in seconds. Light flicker and light
// switches use the game delta instead, which keeps running under the scene clock's pause.

export const TICKS_PER_SECOND = 1024;

const f32 = Math.fround;

/** MSVC's float-to-int conversion (`_ftol`): truncation toward zero, as an i32. */
export function ftol(x: number): number {
  return Math.trunc(x) | 0;
}

/** TIMETYPE + seconds: `secs - ftol(seconds * -1024.0f)` (timetype.h). */
export function addSeconds(ticks: number, seconds: number): number {
  return (ticks - ftol(f32(f32(seconds) * -1024))) | 0;
}

/** TIMETYPE -= seconds, as ZVertAnim::Init uses it: `secs += ftol(seconds * -1024.0f)`. */
export function subtractSeconds(ticks: number, seconds: number): number {
  return (ticks + ftol(f32(f32(seconds) * -1024))) | 0;
}

/** Ticks to seconds: TIMETYPE::operator float, × 1.0f/1024 in single precision. */
export function ticksToSeconds(ticks: number): number {
  return f32(ticks * f32(1 / TICKS_PER_SECOND));
}

export class SceneClock {
  /** Scene clock (ZSysInterface +0x48). */
  ticks = 0;
  /** The previous frame's scene clock (+0x4C). */
  previous = 0;
  /** Scene delta in seconds (+0x50). */
  delta = 0;
  /** Game delta in seconds (+0x3C), scaled by the time multiplier. */
  gameDelta = 0;
  /** ZEngineDataBase +0xBC: the scene clock stands still and only 0x100 events run. */
  paused = false;
  /** ZSysInterface +0xB28. */
  timeMultiplier = 1;
  private gameSeconds = 0;
  /** The smoothed frame time (+0x1440 m_fInterpolatedTimeDiff, a double). */
  private smoothed = 0;
  private pauseOffset = 0;

  /**
   * Advance by a wall-clock frame time, as ZSysInterfaceWintel::StepTime 0x00051640 does
   * (determinism.md, "Game clock"): clamp to 1 s, smooth as 0.3 × dt + 0.7 × the previous value,
   * cap at 0.1 s, then scale by the multiplier. The game seconds accumulate the double; +0x3C keeps
   * it as a float. An unset smoothed value is seeded with dt and then still blended, as the matched
   * StepTime does: in doubles 0.3 × dt + 0.7 × dt is not always dt.
   */
  advance(realSeconds: number): void {
    const dt = Math.min(Math.max(realSeconds, 0), 1);
    if (this.smoothed === 0) this.smoothed = dt;
    this.smoothed = 0.3 * dt + 0.7 * this.smoothed;
    const gameDelta = Math.min(this.smoothed, 0.1) * this.timeMultiplier;
    this.gameDelta = f32(gameDelta);
    this.gameSeconds += gameDelta;
    const gameTicks = ftol(this.gameSeconds * TICKS_PER_SECOND);
    if (this.paused) this.pauseOffset = this.ticks - gameTicks;
    this.set(gameTicks + this.pauseOffset);
  }

  /** Set the scene clock directly, e.g. to replay a recorded run's clock. */
  set(ticks: number): void {
    this.previous = this.ticks;
    this.ticks = ticks | 0;
    this.delta = ticksToSeconds(this.ticks - this.previous);
  }

  /** ZSysInterfaceWintel::ClearTime 0x000519B0, which keeps the scene delta (+0x50) and the game delta (+0x3C). */
  reset(): void {
    this.ticks = this.previous = 0;
    this.gameSeconds = this.smoothed = this.pauseOffset = 0;
  }
}
