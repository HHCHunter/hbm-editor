import { CLIP_FRAME_SNAP, CLIP_HUMAN_STATE, depackVector } from '@hbm/formats';
import type { HumanState } from './stateFit';

// Header::DePackState 0x0018CB30: decode a clip's human-state stream into a ZHumanState.
// animation-runtime.md, "Header::DePackState".

/**
 * m_StateId2Pos (0x009A3D20): a channel id is a float index into the state, quaternion slot `i` at
 * float `4i` and float `f_k` at `40 + k`.
 */
export const STATE_ID_TO_POS = Int16Array.from({ length: 74 }, (_, i) => (i < 10 ? i * 4 : 40 + (i - 10)));

/** The clip fields DePackState reads. */
export interface StateClip {
  frames: number;
  fps: number;
  mask: number;
  stateData: number | null;
}

/**
 * Decode the clip's state at `t` (in frames) into `state`, leaving channels the stream doesn't
 * carry as they are. `boneCount` under 50 means a rig without fingers, which stops the walk at
 * channel 34. Returns false when the clip has no state or `t` is outside it.
 */
export function depackState(anm: Uint8Array, clip: StateClip, t: number, state: HumanState, boneCount: number): boolean {
  if (!(clip.mask & CLIP_HUMAN_STATE) || clip.stateData === null) return false;
  if (clip.mask & CLIP_FRAME_SNAP) t = Math.floor(Math.fround(Math.fround(clip.fps * t) * Math.fround(0.04)));
  if (t < 0 || t > clip.frames - 1) return false;
  depackVector(anm, clip.stateData, clip.frames, t, STATE_ID_TO_POS, state, boneCount < 50 ? 34 : 74);
  return true;
}
