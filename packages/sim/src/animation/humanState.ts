import { CLIP_FRAME_SNAP, CLIP_HUMAN_STATE, depackVector } from '@hbm/formats';
import { STATE_FLOATS, type HumanState } from './stateFit';

// Header::DePackState 0x0018CB30: decode a clip's human-state stream into a ZHumanState.
// animation-runtime.md, "Header::DePackState". Its cached path (DePackBlock 0x001880E0 /
// DePackBlockVector 0x00188A10) isn't ported: the manager's m_Cache is 0 on PC.

const f = Math.fround;

/**
 * The nine channel groups a clip's `states` mask selects (InitStaticData 0x00189FE0;
 * animation-runtime.md, "Human-state groups"). A clip carries only the channels of the groups it
 * claims, so an upper-body clip leaves the pelvis and legs to whatever else is playing.
 */
export const STATE_GROUPS = [
  { bit: 0x001, name: 'pelvis' },
  { bit: 0x002, name: 'chest' },
  { bit: 0x004, name: 'neck and head' },
  { bit: 0x008, name: 'left leg' },
  { bit: 0x010, name: 'right leg' },
  { bit: 0x020, name: 'left arm' },
  { bit: 0x040, name: 'right arm' },
  { bit: 0x080, name: 'left fingers' },
  { bit: 0x100, name: 'right fingers' },
] as const;

/** Every group: what a full-body clip claims. */
export const ALL_STATE_GROUPS = 0x1ff;

/**
 * ZHumanState::Reset 0x00189C60: the state a model starts from, and the one a clip's unclaimed
 * groups keep. A slack standing pose — not zeros, which would be degenerate quaternions.
 */
export function resetHumanState(state: HumanState = new Float32Array(STATE_FLOATS)): HumanState {
  state.fill(0);
  for (let c = 0; c < 10; c++) state[c * 4 + 3] = 1;
  const float = (k: number, v: number) => (state[40 + k] = v);
  const quat = (i: number, x: number, y: number, z: number, w: number) => state.set([x, y, z, w], i * 4);
  float(1, 1);
  float(18, f(0.3));
  float(16, f(-0.2));
  float(22, f(-0.3));
  float(20, f(-0.2));
  float(3, 30);
  float(4, 0);
  float(5, 0);
  const r = f(1 / f(Math.sqrt(2)));
  quat(0, r, r, 0, 0);
  quat(6, 0, 1, 0, 0);
  quat(8, 0, 1, 0, 0);
  quat(4, r, -r, 0, 0);
  quat(5, r, -r, 0, 0);
  return state;
}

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
  if (clip.mask & CLIP_FRAME_SNAP) t = Math.floor(clip.fps * t * Math.fround(0.04)); // formed in x87 double
  if (t < 0 || t > clip.frames - 1) return false;
  depackVector(anm, clip.stateData, clip.frames, t, STATE_ID_TO_POS, state, boneCount < 50 ? 34 : 74);
  return true;
}
