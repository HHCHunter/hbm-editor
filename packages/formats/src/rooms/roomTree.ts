import { f32At, u32At } from '../binary/bytes';

// The room trees, .RMC (coli) and .RMI (inside): one ZOctreeCompiled blob followed by 0x54-byte
// room records that run to the end of the file (rmc.md, "The whole file"; oct.md for the blob).
// The two files share the layout; the .RMI's rooms (not records: a room can have several boxes) are
// a subset of the .RMC's.
//
//   blob    +0x00 u32 end of the node array (from the file start)  +0x04 f32[3] origin  +0x10 f32 scale
//           +0x14 6-byte nodes up to the end, then 16-byte objects whose u32 is a file offset to a record
//   record  SRoomTreeBox: +0x00 u32 m_lMatIsAxisAligned  +0x04 f32[9] m_mMat, the rotation into the
//           room in stored form  +0x28 f32[3] m_vCen  +0x34 f32[3] m_vPos, the bound's origin
//           +0x40 f32[3] m_vSize, half-extents  +0x4C REF m_rRoom  +0x50 REF m_rZBound, or 0
//
// A point p is inside when every component of vmtmul(p − m_vCen, m_mMat) is within the half-extents
// (InnerRoomFuncPoint 0x000BC840). vmtmul takes component i from stored row 2 − i, so the rotation
// is J·m_mMat with J reversing the rows, as for every stored matrix. If m_rZBound is set, the point
// must also be inside that geom's prim, measured from m_vPos (InnerRoomFuncBox 0x000BC990 uses
// m_vCen instead).

export const ROOM_RECORD_SIZE = 0x54;

export interface RoomRecord {
  /** Byte offset of the record in the file. */
  offset: number;
  /** m_lMatIsAxisAligned. 0: an oriented box, turned by `rotation`. Anything else: axis-aligned. */
  matIsAxisAligned: number;
  /** m_mMat, the stored matrix (rows reversed) taking a world offset from the centre into the room. */
  rotation: number[];
  centre: [number, number, number];
  /** m_vPos: the origin the bound geom's prim test measures from. */
  boundOrigin: [number, number, number];
  halfExtents: [number, number, number];
  /**
   * m_rRoom: the ZROOM as a runtime ZBaseGeom pool REF (pool index + 1), in CreateGeoms' allocation
   * order: geomPoolRefs maps it to a GMS index. ROOT_POOL_REF is the scene root, a ZROOM too.
   */
  roomRef: number;
  /** m_rZBound: a ZBOUND's pool REF, or 0 when the box alone decides. Shipped .RMC files never set it; .RMI files do. */
  boundRef: number;
}

export interface RoomTree {
  origin: [number, number, number];
  scale: number;
  rooms: RoomRecord[];
  problems: string[];
}

const vec3 = (data: Uint8Array, at: number): [number, number, number] => [f32At(data, at), f32At(data, at + 4), f32At(data, at + 8)];

export function readRoomTree(data: Uint8Array): RoomTree {
  const problems: string[] = [];
  if (data.length < 0x14) return { origin: [0, 0, 0], scale: 0, rooms: [], problems: ['shorter than the tree header'] };
  const nodesEnd = u32At(data, 0);
  const origin = vec3(data, 4);
  const scale = f32At(data, 0x10);
  if (nodesEnd < 0x14 || nodesEnd > data.length) {
    return { origin, scale, rooms: [], problems: [`node array end ${nodesEnd} doesn't fit the file`] };
  }

  // The objects run from the end of the node array (which is padded with 0xCD) up to the first
  // room record, and each points at one record. The records sit on a 0x54 grid that ends at EOF.
  const offsets = new Set<number>();
  let firstRecord = data.length;
  for (let at = nodesEnd; at + 16 <= firstRecord; at += 16) {
    const offset = u32At(data, at);
    if (offset < at + 16 || offset + ROOM_RECORD_SIZE > data.length || (data.length - offset) % ROOM_RECORD_SIZE) {
      problems.push(`the object at ${at} points at ${offset}, which isn't a room record`);
      break;
    }
    offsets.add(offset);
    firstRecord = Math.min(firstRecord, offset);
  }

  const rooms: RoomRecord[] = [];
  for (const offset of [...offsets].sort((a, b) => a - b)) {
    rooms.push({
      offset,
      matIsAxisAligned: u32At(data, offset),
      rotation: Array.from({ length: 9 }, (_, i) => f32At(data, offset + 4 + i * 4)),
      centre: vec3(data, offset + 0x28),
      boundOrigin: vec3(data, offset + 0x34),
      halfExtents: vec3(data, offset + 0x40),
      roomRef: u32At(data, offset + 0x4c),
      boundRef: u32At(data, offset + 0x50),
    });
  }
  return { origin, scale, rooms, problems };
}

/** The eight corners of a room's box in world space, x varying fastest. */
export function roomBoxCorners(room: RoomRecord): number[][] {
  const [ex, ey, ez] = room.halfExtents;
  // J·m_mMat: the stored rows reversed.
  const m = room.rotation;
  const r = room.matIsAxisAligned === 0 ? [...m.slice(6, 9), ...m.slice(3, 6), ...m.slice(0, 3)] : [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const corners: number[][] = [];
  for (let k = 0; k < 8; k++) {
    const local = [k & 1 ? ex : -ex, k & 2 ? ey : -ey, k & 4 ? ez : -ez];
    // local = R·(p − c), and R is a rotation, so p = c + Rᵀ·local.
    corners.push([0, 1, 2].map((c) => room.centre[c]! + r[c]! * local[0]! + r[3 + c]! * local[1]! + r[6 + c]! * local[2]!));
  }
  return corners;
}
