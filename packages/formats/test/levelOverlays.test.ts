import { describe, expect, it } from 'vitest';
import { ByteWriter, PF4_ACTION, navmeshBlob, readNavmesh, readRoomTree, roomBoxCorners } from '../src';

describe('room tree (.RMC/.RMI)', () => {
  /** A one-node tree with two objects, padded with 0xCD, then two room records. */
  function roomTree(): Uint8Array {
    const nodesEnd = 0x14 + 8; // one 6-byte node, padded to 4 bytes
    const records = nodesEnd + 2 * 16;
    const w = new ByteWriter();
    w.u32(nodesEnd).f32(0).f32(0).f32(0).f32(0.5);
    w.u16((2 << 3) | 0x8000).u16(0).u16(0).bytes([0xcd, 0xcd]);
    for (const at of [records + 0x54, records]) w.u32(at).u16(0).u16(0).u16(0).u16(0).u16(0).u16(0);
    const record = (kind: number, centre: number[], extents: number[], ref: number) => {
      w.u32(kind);
      for (const x of [0, 0, 1, 0, 1, 0, 1, 0, 0]) w.f32(x);
      for (const x of [...centre, 0, 0, 0, ...extents]) w.f32(x);
      w.u32(ref).u32(0);
    };
    record(1, [100, 0, -50], [10, 20, 30], 7);
    record(1, [0, 0, 0], [0, 0, 0], 8);
    return w.toBytes();
  }

  it('reads the room records the objects point at', () => {
    const tree = readRoomTree(roomTree());
    expect(tree.problems).toEqual([]);
    expect(tree.scale).toBe(0.5);
    expect(tree.rooms.map((r) => [r.matIsAxisAligned, r.centre, r.halfExtents, r.roomRef])).toEqual([
      [1, [100, 0, -50], [10, 20, 30], 7],
      [1, [0, 0, 0], [0, 0, 0], 8],
    ]);
  });

  it('gives an axis-aligned room its box corners', () => {
    const corners = roomBoxCorners(readRoomTree(roomTree()).rooms[0]!);
    expect(corners[0]).toEqual([90, -20, -80]);
    expect(corners[7]).toEqual([110, 20, -20]);
  });

  it('reads an oriented room\'s matrix in stored form, as vmtmul does', () => {
    const room = readRoomTree(roomTree()).rooms[0]!;
    // The fixture's matrix is the stored identity, so the oriented box is the axis-aligned one.
    expect(roomBoxCorners({ ...room, matIsAxisAligned: 0 })).toEqual(roomBoxCorners(room));
    // A quarter turn about Y. vmtmul takes room x from stored row 2 (world z) and room z from
    // stored row 0 (minus world x).
    const turned = roomBoxCorners({ ...room, matIsAxisAligned: 0, rotation: [-1, 0, 0, 0, 1, 0, 0, 0, 1] });
    expect(turned[0]).toEqual([130, -20, -60]);
  });
});

describe('PF4 navmesh', () => {
  /** One graph: a square component of four vertices, one exit with a door link to itself. */
  function blob(): Uint8Array {
    const counts = [0, 0, 0, 1, 1, 1, 4, 1, 0, 4, 0, 0, 0];
    const w = new ByteWriter();
    for (const c of counts) w.u16(c);
    w.u16(0);
    // ZComponent: 4 corners, graph 0, first corner 0.
    w.u8(4).u8(0).u8(0).u8(0).u32(0).u16(0).u16(0).u16(0).u16(0xffff).u16(0).u16(0);
    // ZGraph: 1 node, 4 vertices, 1 component, 1 exit, entrances 0xCDCD, firsts 0, bbox.
    w.u16(1).u16(4).u16(1).u16(1).u16(0xcdcd).u16(0).u16(0).u16(0).u16(0).u16(0).u16(0).u16(0);
    for (const x of [0, 0, 0, 10, 0, 10]) w.f32(x);
    // ZNode: x 5, z 5, height 1, links 0..1, component 0, graph 0.
    w.f32(5).f32(5).f32(1).u16(0).u16(1).u16(0).u16(0);
    for (const [x, z] of [
      [0, 0],
      [0, 10],
      [10, 10],
      [10, 0],
    ]) {
      w.f32(x!).f32(z!).f32(2).f32(0).f32(0);
    }
    // ZLink: a door link to exit 0 of graph 0, door 3.
    w.u16(0).u16(0).u16(0).u8(2).u8(PF4_ACTION.DOOR).u16(1).u16(0).u32(3);
    // Corners: walls all round.
    for (let k = 0; k < 4; k++) w.u16(0xffff).u16(k);
    return w.toBytes();
  }

  it('reads the arrays back to back, to the end of the blob', () => {
    const nav = readNavmesh(blob());
    expect(nav.problems).toEqual([]);
    expect(nav.graphs).toHaveLength(1);
    expect(nav.graphs[0]!.exits).toBe(1);
    expect(nav.components[0]!.corners.map((c) => [c.vertex, c.neighbour])).toEqual([
      [0, -1],
      [1, -1],
      [2, -1],
      [3, -1],
    ]);
    // x, height, z.
    expect(Array.from(nav.vertices.subarray(3, 6))).toEqual([0, 2, 10]);
    expect(nav.nodes[0]!.position).toEqual([5, 1, 5]);
    expect(nav.links[0]).toMatchObject({ type: 2, action: PF4_ACTION.DOOR, door: 3, keyMask: 1 });
  });

  it('finds the blob through the .GMS image header', () => {
    const b = blob();
    const image = new Uint8Array(0x40 + 4 + b.length);
    new DataView(image.buffer).setUint32(0x34, 0x40, true);
    new DataView(image.buffer).setUint32(0x40, b.length, true);
    image.set(b, 0x44);
    expect(navmeshBlob(image)).toEqual(b);
  });

  it('reports a blob whose counts do not add up', () => {
    expect(readNavmesh(blob().subarray(0, 40)).problems[0]).toMatch(/the arrays end at/);
  });
});
