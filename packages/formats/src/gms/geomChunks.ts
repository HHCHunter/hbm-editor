import { f32At, i32At, u32At } from '../binary/bytes';

// Per-geom chunk data: a GMS record's raw-data offset (+0x20) points into the scene's .BUF at a
// CHUNKFILE tree, which the engine parks on the geom and controllers query by type
// (ZGEOM::GetChunkData 0x000E7FD0 → CHUNKFILE::FindChild 0x00038A70, both byte-matched).
//
//   CHUNKFILE  +0x00 u32 type (a FourCC read as a little-endian u32, e.g. 'KEYS' = 0x4B455953)
//              +0x04 u32 flags: bit 31 has children, bit 30 extended child table,
//                        low 30 bits the chunk's whole size
//              +0x08 u32 data offset (when either top bit is set; otherwise data starts at +8)
//              +0x0C u32 child count        +0x10 u32 table size
//   Children start at +0x10, or past the table (+0x14 + 4 × table size) when extended.

export const CHUNK_KEYS = 0x4b455953;

/** The byte offset of a chunk's data. */
function chunkData(buf: Uint8Array, chunk: number): number {
  return u32At(buf, chunk + 4) & 0xc0000000 ? chunk + u32At(buf, chunk + 8) : chunk + 8;
}

/** The data offset of the child chunk of `type` under the chunk at `root`, or null. */
export function findGeomChunk(buf: Uint8Array, root: number, type: number): number | null {
  if (root <= 0 || root + 0x14 > buf.length) return null;
  const flags = u32At(buf, root + 4);
  if (!(flags & 0x80000000)) return null;
  let child = flags & 0x40000000 ? root + u32At(buf, root + 0x10) * 4 + 0x14 : root + 0x10;
  for (let n = u32At(buf, root + 0xc); n > 0 && child + 8 <= buf.length; n--) {
    if (u32At(buf, child) === type) return chunkData(buf, child);
    const size = u32At(buf, child + 4) & 0x3fffffff;
    if (!size) break;
    child += size;
  }
  return null;
}

/**
 * Entry `n` of a bit-packed table (ZKeysDepack::ReadOffset 0x00039880): byte 0 is the entry width
 * in bits, entries 1.. follow big-endian from byte 1; entry 0 is always 0.
 */
function packedEntry(buf: Uint8Array, table: number, n: number): number {
  if (!n) return 0;
  const bits = (buf[table]! << 24) >> 24;
  const bit = (n - 1) * bits;
  const at = table + 1 + (bit >> 3);
  const window = ((buf[at]! << 16) | (buf[at + 1]! << 8) | buf[at + 2]!) << 8;
  return (window >> (32 - (bit & 7) - bits)) & ((1 << bits) - 1);
}

/** A matrix/position animation (ZRunMatPosAnim's key data). */
export interface MatPosKeys {
  /** Samples: one per `step` frames from `first` to `last`. */
  samples: number;
  first: number;
  last: number;
  step: number;
  /** Per sample, the position key at or before it; per key, its sample; the keys (x, y, z). */
  positionKeyOfSample: number[];
  positionSampleOfKey: number[];
  positions: number[];
  /** The same for rotations; keys are quaternions (x, y, z, w). */
  rotationKeyOfSample: number[];
  rotationSampleOfKey: number[];
  rotations: number[];
}

/** About 1/32512, the engine's constant at 0x007571E4: packed quaternion components to floats. */
const QUAT_SCALE = Math.fround(3.075787390116602e-5);

/**
 * The KEYS chunk ZMatPosAnim plays (ZRunMatPosAnim::Run 0x000382C0 and its interpolators
 * ZKeysDepack::DepackV3 0x00039940 / DepackQ4 0x00039A20). The header (SKeysHeader) is { u32 samples, i32 first frame,
 * i32 last frame, i32 frame step }, then six offsets into the .BUF: rotation sample→key table,
 * rotation key→sample table, packed rotations (4 × i16), position sample→key, key→sample, and
 * positions (3 × f32).
 */
export function readMatPosKeys(buf: Uint8Array, data: number): MatPosKeys | null {
  if (data + 0x28 > buf.length) return null;
  const samples = u32At(buf, data);
  if (!samples || samples > 0x100000) return null;
  const [rotKeyOf, rotSampleOf, rotations, posKeyOf, posSampleOf, positions] = [0x10, 0x14, 0x18, 0x1c, 0x20, 0x24].map((o) =>
    u32At(buf, data + o),
  );
  const keyTable = (table: number) => Array.from({ length: samples }, (_, i) => packedEntry(buf, table, i));
  const positionKeyOfSample = keyTable(posKeyOf!);
  const rotationKeyOfSample = keyTable(rotKeyOf!);
  const positionKeys = positionKeyOfSample[samples - 1]! + 1;
  const rotationKeys = rotationKeyOfSample[samples - 1]! + 1;
  const out: MatPosKeys = {
    samples,
    first: i32At(buf, data + 4),
    last: i32At(buf, data + 8),
    step: i32At(buf, data + 0xc),
    positionKeyOfSample,
    positionSampleOfKey: Array.from({ length: positionKeys }, (_, k) => packedEntry(buf, posSampleOf!, k)),
    positions: Array.from({ length: positionKeys * 3 }, (_, i) => f32At(buf, positions! + i * 4)),
    rotationKeyOfSample,
    rotationSampleOfKey: Array.from({ length: rotationKeys }, (_, k) => packedEntry(buf, rotSampleOf!, k)),
    rotations: Array.from({ length: rotationKeys * 4 }, (_, i) => {
      const at = rotations! + i * 2;
      return Math.fround(((buf[at]! | (buf[at + 1]! << 8)) << 16 >> 16) * QUAT_SCALE);
    }),
  };
  return out;
}
