import { CLIP_FRAME_SNAP, CLIP_QUATS, composeTransforms, depackVector } from '@hbm/formats';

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

  /**
   * `animBoneNames` is the scene .ANM's bone-name table, whose index is the bone id clip streams
   * use. The model's own bone ids (the PRM's id→index table, SBoneDefinition +0x3E) are numbered
   * differently, and the engine's remap between the two isn't traced yet; the names agree exactly,
   * so ids are matched to bones by name (a hypothesis until the remap is recovered).
   */
  constructor(bones: readonly RigBone[], animBoneNames: readonly string[]) {
    this.bones = bones;
    const n = bones.length;
    this.bind = new Float32Array(n * RECORD);
    this.records = new Float32Array(n * RECORD);
    this.model = new Float64Array(n * RECORD);
    const byName = new Map(bones.map((b, i) => [b.name.toLowerCase(), i]));
    animBoneNames.forEach((name, id) => {
      const i = byName.get(name.toLowerCase());
      if (i !== undefined && id < MAX_BONE_ID) this.idToPos[id] = i * RECORD;
    });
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
