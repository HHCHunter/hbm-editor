import type { EngineRandom } from '../rng';

// An NPC's blink (animation-runtime.md, "Facial poses", step 4): ZHM3Actor::GetPoseEffects
// 0x00236890, virtual slot 275, which the driver calls after the clip poses and before
// PoseRotationAndTranslation. Only ZHM3Actor implements it with a timer; the Hitman's slot 275 is
// ZLNKWHANDS's scripted-pose body, so 47 never blinks.
//
// Left out: the 15-way expression switch on m_Mood (+0xAD0) that follows the blink, and the two
// gates on vt[247] and m_bUBHoldAnimsEnabled (+0xB10).

const f = Math.fround;

/** The pose ZHM3Actor::ResolveStaticResourceRefs 0x00233880 (matched) stores in m_MoodBlinkid. */
export const BLINK_POSE_NAME = 'B_Blink';
/** The id the pose-name lookup 0x00189840 returns for a missing name. */
export const NO_POSE_ID = 0x7f;

/** The blink's countdown (ZHM3Actor::m_BlinkCycle +0xACC), in seconds of scene time. */
export class Blink {
  countdown = 0;

  /**
   * One frame of the blink: count down by `dt` (the scene delta) and store the blink pose's weight.
   * A face clip (Model::m_FaceAnimated) wins outright, and the countdown stands still under it.
   * A pose at position 0 is skipped, as the engine's `pos <= 0` test does.
   */
  update(weights: Float32Array, idToPos: Int16Array, blinkId: number, dt: number, random: EngineRandom, faceAnimated: boolean): void {
    const pos = blinkId === NO_POSE_ID ? -1 : (idToPos[blinkId] ?? -1);
    if (faceAnimated || pos <= 0) return;
    const t = f(this.countdown - dt);
    this.countdown = t;
    let w: number;
    if (t < 0) {
      // The gap to the next blink: 0.7 + 4·FRand() seconds.
      this.countdown = f(f(random.randFloat() * 4) + f(0.7));
      w = 0;
    } else if (t > f(0.3)) w = 0;
    else if (t > f(0.2)) w = f(1 - f(f(t - f(0.2)) * 10));
    else if (t > f(0.1)) w = 1;
    else w = f(t * 10);
    weights[pos] = f(w * f(0.4));
  }
}
