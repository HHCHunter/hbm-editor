import { f32At, u32At } from '../binary/bytes';

// The room trees, .RMC (coli) and .RMI (inside): one ZOctreeCompiled blob followed by 0x54-byte
// room records that run to the end of the file (rmc.md, "The whole file"; oct.md for the blob).
// The two files share the layout; the .RMI's rooms are a subset of the .RMC's.
//
//   blob    +0x00 u32 end of the node array (from the file start)  +0x04 f32[3] origin  +0x10 f32 scale
//           +0x14 6-byte nodes up to the end, then 16-byte objects whose u32 is a file offset to a record
//   record  +0x00 u32 kind (0 oriented box, else axis-aligned)  +0x04 f32[9] rotation into the room
//           +0x28 f32[3] centre  +0x34 f32[3] hull centre  +0x40 f32[3] half-extents
//           +0x4C u32 the ZROOM's REF  +0x50 u32 a hull geom's REF, or 0
//
// A point p is inside when every component of R·(p − centre) is within the half-extents
// (ZCollisionWintel's room point callback 0x000BC840).

export const ROOM_RECORD_SIZE = 0x54;

export interface RoomRecord {
  /** Byte offset of the record in the file. */
  offset: number;
  /** 0: an oriented box, turned by `rotation`. Anything else: axis-aligned. */
  kind: number;
  /** Row-major 3×3 taking a world offset from the centre into the room's frame. */
  rotation: number[];
  centre: [number, number, number];
  hullCentre: [number, number, number];
  halfExtents: [number, number, number];
  /** The ZROOM's REF slot id (GmsGeom.refId). */
  roomRef: number;
  /** The hull geom's REF slot id, or 0 when the box alone decides. */
  hullRef: number;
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
      kind: u32At(data, offset),
      rotation: Array.from({ length: 9 }, (_, i) => f32At(data, offset + 4 + i * 4)),
      centre: vec3(data, offset + 0x28),
      hullCentre: vec3(data, offset + 0x34),
      halfExtents: vec3(data, offset + 0x40),
      roomRef: u32At(data, offset + 0x4c),
      hullRef: u32At(data, offset + 0x50),
    });
  }
  return { origin, scale, rooms, problems };
}

/** The eight corners of a room's box in world space, x varying fastest. */
export function roomBoxCorners(room: RoomRecord): number[][] {
  const [ex, ey, ez] = room.halfExtents;
  const r = room.kind === 0 ? room.rotation : [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const corners: number[][] = [];
  for (let k = 0; k < 8; k++) {
    const local = [k & 1 ? ex : -ex, k & 2 ? ey : -ey, k & 4 ? ez : -ez];
    // local = R·(p − c), and R is a rotation, so p = c + Rᵀ·local.
    corners.push([0, 1, 2].map((c) => room.centre[c]! + r[c]! * local[0]! + r[3 + c]! * local[1]! + r[6 + c]! * local[2]!));
  }
  return corners;
}
