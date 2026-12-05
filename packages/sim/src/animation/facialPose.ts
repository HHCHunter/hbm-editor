import { CLIP_POSE, depackVector, type PoseTable } from '@hbm/formats';
import { RECORD } from './pose';
import { qmul } from './quat';

// The facial-pose path (animation-runtime.md, "Facial poses: from m_PoseWeights to m_Bones"):
// a clip's pose stream decodes into per-pose weights, and PoseRotationAndTranslation turns those
// weights into edits on the FA_* bones. Nothing else in the engine writes them.

const f = Math.fround;

/** The clip fields DePackPose reads. */
export interface PoseClip {
  frames: number;
  fps: number;
  mask: number;
  poseData: number | null;
}

/**
 * Header::DePackPose 0x00189A90: decode the clip's pose stream at `t` (in frames) into `weights`.
 * A pose channel is an ordinary codec channel whose id is a pose id and whose destination is a
 * weight slot, so this is the shared codec with the pose table's own id2pos and no bail id.
 * Returns false when the clip carries no pose stream or `t` is outside it.
 */
export function depackPose(anm: Uint8Array, clip: PoseClip, t: number, poses: PoseTable, weights: Float32Array): boolean {
  if (!(clip.mask & CLIP_POSE) || clip.poseData === null) return false;
  if (t < 0 || t > clip.frames - 1) return false;
  depackVector(anm, clip.poseData, clip.frames, t, poses.idToPos, weights);
  return true;
}

/**
 * The rate BlendOutPoseWeights fades a pose weight at: the float at VA 0x007635A8, read out of the
 * retail image's .rdata (the same read returns the documented 0.5 at 0x007566F8 and −0.5 at
 * 0x00763480). At 25 fps a weight of 1 fades in five frames.
 */
export const POSE_BLEND_OUT_RATE = 5;

/**
 * Model::BlendOutPoseWeights 0x0018E0A0: every weight is pulled toward 0 by `dt · rate` and
 * clamped there, from either side, so a pose nobody refreshes fades out. The driver runs this before AnimateState,
 * so a stream that stops carrying a channel lets it decay rather than freezing it.
 */
export function blendOutPoseWeights(weights: Float32Array, dt: number, rate = POSE_BLEND_OUT_RATE): void {
  const step = f(dt * rate);
  for (let i = 0; i < weights.length; i++) {
    const w = weights[i]!;
    if (w > 0) {
      const v = f(w - step);
      weights[i] = v < 0 ? 0 : v;
    } else if (w < 0) {
      const v = f(step + w);
      weights[i] = v > 0 ? 0 : v;
    }
  }
}

/**
 * Model::PoseRotationAndTranslation 0x0018CE50: apply the pose weights to the bone records, the
 * last thing the driver does before ModelSpaceBones. Each key rotates its bone by `4·w·angle`
 * about its axis and shifts it by `2·w·trans`, in the bone's own parent-local space, on top of
 * whatever the clip streams left. The rotation post-multiplies, so poses compose in table order.
 *
 * A key's `bone` is a skeleton index the exporter baked in, not an EBoneID.
 */
export function poseRotationAndTranslation(poses: PoseTable, weights: Float32Array, bones: Float32Array, boneCount: number): void {
  for (let p = 0; p < poses.count; p++) {
    const w = weights[p] ?? 0;
    if (w === 0) continue;
    const w2 = f(w + w);
    for (const key of poses.keys[p]!) {
      const i = key.bone;
      if (i < 0 || i >= boneCount) continue;
      const at = i * RECORD;
      for (let c = 0; c < 3; c++) bones[at + 9 + c] = f(bones[at + 9 + c]! + f(key.trans[c]! * w2));
      if (key.angle === 0) continue;
      const h = f(w2 * key.angle);
      const s = f(Math.sin(h)); // CosSin stores the sine as a float
      const q: [number, number, number, number] = [f(s * key.axis[0]!), f(s * key.axis[1]!), f(s * key.axis[2]!), f(Math.cos(h))];
      const out = qmul(bones.subarray(at, at + 4), q);
      for (let c = 0; c < 4; c++) bones[at + c] = out[c]!;
    }
  }
}
