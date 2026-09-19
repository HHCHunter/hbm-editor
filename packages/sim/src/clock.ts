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

/** Ticks to seconds (× 1/1024 in single precision). */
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
  private pauseOffset = 0;

  /** Advance by a wall-clock frame time, the way the frame timer does (clamped to 1 s, then scaled). */
  advance(realSeconds: number): void {
    const dt = f32(Math.min(Math.max(realSeconds, 0), 1) * this.timeMultiplier);
    this.gameDelta = dt;
    this.gameSeconds += dt;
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

  reset(): void {
    this.ticks = this.previous = 0;
    this.delta = this.gameDelta = 0;
    this.gameSeconds = this.pauseOffset = 0;
  }
}
