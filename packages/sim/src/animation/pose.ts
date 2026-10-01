import { CLIP_FRAME_SNAP, CLIP_QUATS, composeTransforms, depackVector, type PoseTable } from '@hbm/formats';
import { depackPose, poseRotationAndTranslation, type PoseClip } from './facialPose';
import { depackState, resetHumanState, type StateClip } from './humanState';
import { stateFit, type HumanState, type StateFitRig } from './stateFit';

// A model's bones as the animation runtime keeps them (animation-runtime.md): one 12-float record
// per bone, with the local rotation as a quaternion (x, y, z, w) at +0, the local position at +9
// (bone channels also copy it to +4), filled from the bind pose and overwritten by clip streams;
// then the model-space transforms Model::ModelSpaceBones 0x0018BBC0 builds from them.
//
// Transforms here are decoded ones: a row-major 3×3 acting on column vectors, then the translation
// (as Skeleton.global). The engine works on stored matrices, (J·A)ᵀ of these; Q2S of a quaternion
// decodes to its ordinary rotation matrix, so the compositions carry over unchanged.

export const RECORD = 12;
/** Bone ids are PS2 EBoneID bytes. */
const MAX_BONE_ID = 256;

/** Bone ids whose angel-pose lengths make up the arm and hip scales (Model::Init 0x00190AD0). */
const ARM_SCALE_IDS = [14, 15, 16, 17, 20, 21, 22, 23];
const HIP_SCALE_IDS = [7, 8, 11, 12];

export interface RigBone {
  name: string;
  parent: number;
  /** Model-space bind transform. */
  global: readonly number[];
  /** Bind transform relative to the parent. */
  local: readonly number[];
}

/** The clip fields DePackQuats reads (Animation::Header). */
export interface QuatClip {
  frames: number;
  fps: number;
  mask: number;
  quatData: number | null;
}

/** An ordinary rotation matrix to a quaternion (x, y, z, w). */
export function matrixToQuat(m: readonly number[]): number[] {
  const [m00, m01, m02, m10, m11, m12, m20, m21, m22] = m as [number, number, number, number, number, number, number, number, number];
  const trace = m00 + m11 + m22;
  let q: number[];
  if (trace > 0) {
    const s = Math.sqrt(trace + 1) * 2;
    q = [(m21 - m12) / s, (m02 - m20) / s, (m10 - m01) / s, s / 4];
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
    q = [s / 4, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s];
  } else if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
    q = [(m01 + m10) / s, s / 4, (m12 + m21) / s, (m02 - m20) / s];
  } else {
    const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
    q = [(m02 + m20) / s, (m12 + m21) / s, s / 4, (m10 - m01) / s];
  }
  return q;
}

/** A quaternion's rotation matrix (Q2S 0x00035DE0, decoded). */
export function quatToMatrix(q: ArrayLike<number>): number[] {
  const [x, y, z, w] = [q[0]!, q[1]!, q[2]!, q[3]!];
  return [
    1 - 2 * (y * y + z * z),
    2 * (x * y - w * z),
    2 * (x * z + w * y),
    2 * (x * y + w * z),
    1 - 2 * (x * x + z * z),
    2 * (y * z - w * x),
    2 * (x * z - w * y),
    2 * (y * z + w * x),
    1 - 2 * (x * x + y * y),
  ];
}

export class Pose {
  readonly bones: readonly RigBone[];
  /** m_BoneIdToPosLookup (Model +0x20): bone id → float index of its record, −1 when absent. */
  readonly idToPos = new Int16Array(MAX_BONE_ID).fill(-1);
  /** The bind pose's records. */
  readonly bind: Float32Array;
  /** m_Bones: the current records. */
  readonly records: Float32Array;
  /** Model-space transforms, 12 per bone. */
  readonly model: Float64Array;

  /** EBoneID → bone index, as Model::Init takes it from the PRM (0xFF for a bone the rig lacks). */
  readonly idToIndex: Uint8Array;
  /**
   * m_State (Model +0x298): the human state the clips decode into. It persists across frames, as
   * the engine's does — a clip writes only the channels its groups claim, and the rest stay as the
   * last clip left them, or at ZHumanState::Reset's standing pose.
   */
  readonly state: HumanState = resetHumanState();
  /** m_Poses (Model +0x1C): the PRM's facial-pose tables, or null for a model without them. */
  readonly poses: PoseTable | null;
  /**
   * m_PoseWeights (Model +0x28C): one weight per pose, zeroed at init. Like the human state it
   * persists across frames -- the engine decays it and clip streams refresh it.
   */
  readonly poseWeights: Float32Array;
  /** The rig the human state needs: the angel pose and the arm and hip scales. */
  readonly rig: StateFitRig | null;

  /**
   * `idToIndex` and `angelPose` are the model's own tables (Skeleton.idToIndex / angelPose, from
   * the PRM). Without them a rig can't play human-state clips, and its bone ids fall back to
   * matching the .ANM's bone names, which agree with the ids the streams use.
   */
  constructor(
    bones: readonly RigBone[],
    animBoneNames: readonly string[],
    idToIndex?: Uint8Array | null,
    angelPose?: Float32Array | null,
    poses?: PoseTable | null,
  ) {
    this.bones = bones;
    this.poses = poses ?? null;
    this.poseWeights = new Float32Array(poses?.count ?? 0);
    const n = bones.length;
    this.bind = new Float32Array(n * RECORD);
    this.records = new Float32Array(n * RECORD);
    this.model = new Float64Array(n * RECORD);
    if (idToIndex) {
      this.idToIndex = idToIndex.slice(0, MAX_BONE_ID);
      idToIndex.forEach((index, id) => {
        if (id < MAX_BONE_ID && index !== 0xff && index < n) this.idToPos[id] = index * RECORD;
      });
    } else {
      this.idToIndex = new Uint8Array(MAX_BONE_ID).fill(0xff);
      const byName = new Map(bones.map((b, i) => [b.name.toLowerCase(), i]));
      animBoneNames.forEach((name, id) => {
        const i = byName.get(name.toLowerCase());
        if (i !== undefined && id < MAX_BONE_ID) {
          this.idToPos[id] = i * RECORD;
          this.idToIndex[id] = i;
        }
      });
    }
    const length = (id: number) => {
      const i = this.idToIndex[id]!;
      if (!angelPose || i === 0xff) return 0;
      return Math.hypot(angelPose[i * 7 + 4]!, angelPose[i * 7 + 5]!, angelPose[i * 7 + 6]!);
    };
    this.rig = angelPose
      ? {
          boneCount: n,
          idToIndex: this.idToIndex,
          angelPose,
          armScale: Math.fround(0.5 * ARM_SCALE_IDS.reduce((s, id) => s + length(id), 0)),
          hipScale: Math.fround(0.5 * HIP_SCALE_IDS.reduce((s, id) => s + length(id), 0)),
        }
      : null;
    bones.forEach((bone, i) => {
      // The pelvis (index 1) is kept in model space, so its bind record is its global transform.
      const t = i === 1 ? bone.global : bone.local.length ? bone.local : bone.global;
      const r = i * RECORD;
      this.bind.set(matrixToQuat(t), r);
      this.bind.set([t[9]!, t[10]!, t[11]!], r + 4);
      this.bind.set([t[9]!, t[10]!, t[11]!], r + 9);
    });
    this.reset();
  }

  /** Back to the bind pose (the driver's m_Bones ← m_BlendBones, before any clip). */
  reset(): void {
    this.records.set(this.bind);
  }

  /**
   * Animation::Header::DePackQuats 0x001899C0: decode the clip's quaternion stream at `t` into the
   * records. Returns false when the clip has no such stream or `t` is outside it.
   */
  applyQuats(anm: Uint8Array, clip: QuatClip, t: number): boolean {
    if (!(clip.mask & CLIP_QUATS) || clip.quatData === null) return false;
    if (clip.mask & CLIP_FRAME_SNAP) t = Math.floor(Math.fround(Math.fround(clip.fps * t) * Math.fround(0.04)));
    if (t < 0 || t > clip.frames - 1) return false;
    depackVector(anm, clip.quatData, clip.frames, t, this.idToPos, this.records);
    return true;
  }

  /**
   * Header::DePackState then Model::StateFit: decode the clip's human state at `t` (in frames) and
   * fit it onto the bones. Returns false when the clip has no human state or the rig can't take it.
   */
  applyState(anm: Uint8Array, clip: StateClip, t: number, state: HumanState = this.state): boolean {
    if (!this.rig || !depackState(anm, clip, t, state, this.bones.length)) return false;
    return stateFit(this.rig, this.records, state) !== null;
  }

  /**
   * Header::DePackPose: decode the clip's facial-pose weights at `t` (in frames). Returns false when
   * the clip carries no pose stream or the model has no pose tables.
   */
  decodePose(anm: Uint8Array, clip: PoseClip, t: number): boolean {
    return this.poses !== null && depackPose(anm, clip, t, this.poses, this.poseWeights);
  }

  /**
   * Model::PoseRotationAndTranslation: apply the pose weights to the bones, whatever set them (a
   * clip, a blink or nothing but the decay). The driver runs this after the clip streams and before
   * ModelSpaceBones, and only for a rig of more than 60 bones.
   */
  applyPoseWeights(): void {
    if (!this.poses || this.bones.length <= 60) return;
    poseRotationAndTranslation(this.poses, this.poseWeights, this.records, this.bones.length);
  }

  /** Model::ModelSpaceBones 0x0018BBC0: bone 0 at the origin, the pelvis as is, the rest down the tree. */
  modelSpace(): void {
    const { records, model, bones } = this;
    model.set([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], 0);
    for (let i = 1; i < bones.length; i++) {
      const r = i * RECORD;
      const local = [...quatToMatrix(records.subarray(r, r + 4)), records[r + 9]!, records[r + 10]!, records[r + 11]!];
      const parent = bones[i]!.parent;
      const world = i === 1 || parent < 0 ? local : composeTransforms(Array.from(model.subarray(parent * RECORD, parent * RECORD + RECORD)), local);
      model.set(world, r);
    }
  }

  /** Bone `i`'s skinning transform: its model-space pose after the inverse of its bind pose. */
  skin(i: number, out: Float32Array | Float64Array | number[], at = 0): void {
    const g = this.bones[i]!.global;
    const m = this.model.subarray(i * RECORD, i * RECORD + RECORD);
    // inverse(G) = [Gᵀ | −Gᵀ·t]; then M ∘ inverse(G).
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) out[at + r * 3 + c] = m[r * 3]! * g[c * 3]! + m[r * 3 + 1]! * g[c * 3 + 1]! + m[r * 3 + 2]! * g[c * 3 + 2]!;
    }
    for (let r = 0; r < 3; r++) {
      const gt = -(out[at + r * 3]! * g[9]! + out[at + r * 3 + 1]! * g[10]! + out[at + r * 3 + 2]! * g[11]!);
      out[at + 9 + r] = gt + m[9 + r]!;
    }
  }
}
