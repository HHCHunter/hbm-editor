import { f32At, u16At, u32At, u8At } from '../binary/bytes';
import { decodeText } from '../binary/text';
import { PRIM_TYPE, type PrmFile } from './prm';

// A model root's skeleton (prm.md, "Skinning"). ZPrimControlBase::GetPrimPropertyBones (0x0006DA00) finds it:
// the root must be lType 7 with lPropertyFlags bit 0, lPropertyData is a descriptor of four u32s, and
// slot 1 of that is the BoneDeclHeader, itself descriptor indices:
//   +0x00 nBones  +0x04 SBoneDefinition[]  +0x08 global bind 3x4[]  +0x0C parent-relative 3x4[]
//   +0x18 local bone quaternions (the animation runtime's angel pose)
//   +0x20 EBoneID -> index  +0x24 index -> EBoneID (what Model::Init 0x00190AD0 reads)
//   +0x2C lBonePoseHeader, the facial-pose tables (m_Poses)
// ZPrimControlWintel's byte-matched getters read the same slots through it. An SBoneDefinition is
//   +0x00 V3 Center  +0x0C lPrevBoneNr (0xFFFFFFFF for the root)  +0x10 V3 Size  +0x1C char Name[34]
//   +0x3E u8 Id  +0x3F u8 BodyPart

export interface Bone {
  index: number;
  name: string;
  /** Parent bone index, or -1 for the root. */
  parent: number;
  id: number;
  bodyPart: number;
  center: [number, number, number];
  size: [number, number, number];
  /** Model-space bind transform: row-major 3x3 on column vectors, then the translation. */
  global: number[];
  /** The same relative to the parent bone. */
  local: number[];
}

/**
 * One facial-pose key: a rotation of `4·weight·angle` about `axis` and a translation of
 * `2·weight·trans`, applied to bone index `bone` in its own parent-local space
 * (animation-runtime.md, "Facial poses"). The record is 0x2C bytes; three floats at +0x1C the
 * engine never reads are skipped.
 */
export interface PoseKey {
  axis: [number, number, number];
  angle: number;
  trans: [number, number, number];
  bone: number;
}

/**
 * The facial-pose tables behind SPropertyBones +0x2C (`lBonePoseHeader`, kept raw as Model +0x1C
 * `m_Poses`). The record it names is itself a table of handles: +0x00 the key records, +0x04 the
 * per-pose first-key table, +0x0C pose id → weight slot, +0x10 the pose count.
 */
export interface PoseTable {
  count: number;
  /** Pose index → its keys. */
  keys: PoseKey[][];
  /** Pose id → weight slot, for the codec's id2pos; -1 where a pose id is absent. */
  idToPos: Int16Array;
}

export interface Skeleton {
  root: number;
  bones: Bone[];
  /** The facial-pose tables, or null when the model has none. */
  poses: PoseTable | null;
  /**
   * The animation runtime's own bone tables, baked into the PRM in EBoneID numbering (PELVIS 0 …
   * GROUND 56, the ids clip streams and the human state use): id → bone index (0xFF absent) and
   * index → id. Model::Init 0x00190AD0 takes these as they are; the table at SPropertyBones +0x14
   * uses a different numbering and is never read.
   */
  idToIndex: Uint8Array | null;
  indexToId: Uint16Array | null;
  /**
   * The angel pose (SPropertyBones +0x18, prim control slot 43 GetLocalPrimBonesQuats): per bone a
   * quaternion (x, y, z, w) then its position relative to the parent, 7 floats each.
   */
  angelPose: Float32Array | null;
}

const BONE_DEFINITION = 0x40;
const MATRIX = 48;

export function readSkeleton(prm: PrmFile, root: number): Skeleton | null {
  const header = prm.objectHeader(root);
  if (!header || header.type !== PRIM_TYPE.OBJECT_HEADER || !(header.propertyFlags & 1)) return null;
  const properties = prm.descriptor(header.propertyData);
  if (!properties || properties.size < 8) return null;
  const decl = prm.descriptor(u32At(prm.data, properties.offset + 4));
  if (!decl || decl.size < 0x10) return null;

  const count = u32At(prm.data, decl.offset);
  const defs = prm.descriptor(u32At(prm.data, decl.offset + 4));
  const global = prm.descriptor(u32At(prm.data, decl.offset + 8));
  const local = prm.descriptor(u32At(prm.data, decl.offset + 12));
  if (!count || count > 255 || !defs || defs.size < count * BONE_DEFINITION) return null;
  if (!global || global.size < count * 12 * 4) return null;

  const floats = (at: number, n: number) => Array.from({ length: n }, (_, i) => f32At(prm.data, at + i * 4));
  // Bind matrices are stored like GMS placements: the 3x3 with its rows reversed, transposed. Decoded
  // that way, every shipped bone's global transform is its parent's global composed with its local one.
  const matrix = (at: number) => {
    const m = floats(at, 12);
    return [m[6]!, m[3]!, m[0]!, m[7]!, m[4]!, m[1]!, m[8]!, m[5]!, m[2]!, m[9]!, m[10]!, m[11]!];
  };
  const bones: Bone[] = [];
  for (let i = 0; i < count; i++) {
    const d = defs.offset + i * BONE_DEFINITION;
    const nameBytes = prm.data.subarray(d + 0x1c, d + 0x1c + 34);
    const nul = nameBytes.indexOf(0);
    const parent = u32At(prm.data, d + 0x0c);
    bones.push({
      index: i,
      name: decodeText(nul < 0 ? nameBytes : nameBytes.subarray(0, nul)),
      parent: parent === 0xffffffff || parent >= count ? -1 : parent,
      id: u8At(prm.data, d + 0x3e),
      bodyPart: u8At(prm.data, d + 0x3f),
      center: floats(d, 3) as [number, number, number],
      size: floats(d + 0x10, 3) as [number, number, number],
      global: matrix(global.offset + i * MATRIX),
      local: local && local.size >= count * MATRIX ? matrix(local.offset + i * MATRIX) : [],
    });
  }
  /** A descriptor named by a SPropertyBones slot, when it holds at least `need` bytes. */
  const slot = (at: number, need: number) => {
    const d = decl.size >= at + 4 ? prm.descriptor(u32At(prm.data, decl.offset + at)) : null;
    return d && d.size >= need ? d : null;
  };
  const idToIndex = slot(0x20, 60);
  const indexToId = slot(0x24, count * 2);
  const angelPose = slot(0x18, count * 28);
  return {
    root,
    bones,
    poses: readPoses(prm, slot(0x2c, 0x14)),
    idToIndex: idToIndex ? prm.data.slice(idToIndex.offset, idToIndex.offset + idToIndex.size) : null,
    indexToId: indexToId ? Uint16Array.from({ length: count }, (_, i) => u16At(prm.data, indexToId.offset + i * 2)) : null,
    angelPose: angelPose ? Float32Array.from({ length: count * 7 }, (_, i) => f32At(prm.data, angelPose.offset + i * 4)) : null,
  };
}

const POSE_KEY = 0x2c;

/**
 * The pose header's four tables. `Model::PoseRotationAndTranslation` 0x0018CE50 resolves them as
 * `GetPrimData(header[0])` (keys), `GetPrimData(header[1])` (first-key indices) and `header[4]`
 * (the count, a value rather than a handle); `ZPoseCollection::idToPosLookup` 0x0018C320 resolves
 * `GetPrimData(header[3])`.
 */
function readPoses(prm: PrmFile, header: { offset: number; size: number } | null): PoseTable | null {
  if (!header) return null;
  const count = u32At(prm.data, header.offset + 0x10);
  const keyData = prm.descriptor(u32At(prm.data, header.offset));
  const first = prm.descriptor(u32At(prm.data, header.offset + 4));
  const idToPosData = prm.descriptor(u32At(prm.data, header.offset + 0x0c));
  if (!count || count > 0x1000 || !keyData || !first || first.size < (count + 1) * 4) return null;

  const starts = Array.from({ length: count + 1 }, (_, i) => u32At(prm.data, first.offset + i * 4));
  const keys: PoseKey[][] = [];
  for (let p = 0; p < count; p++) {
    const [from, to] = [starts[p]!, starts[p + 1]!];
    const pose: PoseKey[] = [];
    // The tables are shipped data: a run that leaves the block is dropped rather than trusted.
    if (to >= from && (to + 1) * POSE_KEY <= keyData.size) {
      for (let k = from; k < to; k++) {
        const at = keyData.offset + k * POSE_KEY;
        pose.push({
          axis: [f32At(prm.data, at), f32At(prm.data, at + 4), f32At(prm.data, at + 8)],
          angle: f32At(prm.data, at + 0x0c),
          trans: [f32At(prm.data, at + 0x10), f32At(prm.data, at + 0x14), f32At(prm.data, at + 0x18)],
          bone: u32At(prm.data, at + 0x28),
        });
      }
    }
    keys.push(pose);
  }
  // A pose id indexes this table; the codec writes that pose's weight at the slot it names.
  const slots = idToPosData ? Math.floor(idToPosData.size / 2) : 0;
  const idToPos = new Int16Array(slots).fill(-1);
  for (let i = 0; i < slots; i++) idToPos[i] = (u16At(prm.data, idToPosData!.offset + i * 2) << 16) >> 16;
  return { count, keys, idToPos };
}

/** `a ∘ b` for 3x4 transforms stored as a row-major 3x3 on column vectors plus a translation. */
export function composeTransforms(a: readonly number[], b: readonly number[]): number[] {
  const out = new Array<number>(12);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) out[r * 3 + c] = a[r * 3]! * b[c]! + a[r * 3 + 1]! * b[3 + c]! + a[r * 3 + 2]! * b[6 + c]!;
    out[9 + r] = a[r * 3]! * b[9]! + a[r * 3 + 1]! * b[10]! + a[r * 3 + 2]! * b[11]! + a[9 + r]!;
  }
  return out;
}
