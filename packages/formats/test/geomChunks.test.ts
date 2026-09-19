import { describe, expect, it } from 'vitest';
import { CHUNK_KEYS, findGeomChunk, readMatPosKeys } from '../src';

/**
 * A .BUF with one geom's chunk tree at 16: a parent chunk holding a KEYS child. Three samples;
 * positions keyed at samples 0 and 2, rotations at every sample.
 */
function keysBuf(): { buf: Uint8Array; root: number } {
  const buf = new Uint8Array(512);
  const v = new DataView(buf.buffer);
  const root = 16;
  const keysChunk = root + 0x10;
  const data = keysChunk + 8;
  v.setUint32(root, 0x544f4f52, true); // 'ROOT'
  v.setUint32(root + 0x0c, 1, true); // one child, table not extended
  v.setUint32(keysChunk, CHUNK_KEYS, true);
  // Header, then six .BUF offsets.
  const [rotKeyOf, rotSampleOf, rotations, posKeyOf, posSampleOf, positions] = [200, 208, 216, 240, 248, 256];
  [3, 0, 2, 1, rotKeyOf, rotSampleOf, rotations, posKeyOf, posSampleOf, positions].forEach((x, i) => v.setInt32(data + i * 4, x, true));
  const keysSize = 8 + 0x28;
  v.setUint32(keysChunk + 4, keysSize, true);
  v.setUint32(root + 4, 0x80000000 | (0x10 + keysSize), true);
  // Bit-packed tables: a width byte, then entries 1.. big-endian (entry 0 is always 0).
  buf.set([2, 0b0110_0000], rotKeyOf); // 0, 1, 2
  buf.set([2, 0b0110_0000], rotSampleOf); // 0, 1, 2
  buf.set([1, 0b0100_0000], posKeyOf); // 0, 0, 1
  buf.set([2, 0b1000_0000], posSampleOf); // 0, 2
  // Quaternions as i16 × 1/32512: identity, then a half turn about Z.
  [0, 0, 0, 32512, 0, 0, 23000, 23000, 0, 0, 32512, 0].forEach((q, i) => v.setInt16(rotations + i * 2, q, true));
  [0, 0, 0, 10, 20, 30].forEach((p, i) => v.setFloat32(positions + i * 4, p, true));
  return { buf, root };
}

describe('geom chunks', () => {
  it('finds a KEYS chunk and reads its tables and keys', () => {
    const { buf, root } = keysBuf();
    const data = findGeomChunk(buf, root, CHUNK_KEYS);
    expect(data).toBe(root + 0x18);
    const keys = readMatPosKeys(buf, data!)!;
    expect(keys).toMatchObject({ samples: 3, first: 0, last: 2, step: 1 });
    expect(keys.positionKeyOfSample).toEqual([0, 0, 1]);
    expect(keys.positionSampleOfKey).toEqual([0, 2]);
    expect(keys.positions).toEqual([0, 0, 0, 10, 20, 30]);
    expect(keys.rotationKeyOfSample).toEqual([0, 1, 2]);
    expect(keys.rotations.slice(0, 4).map((x) => Math.round(x * 1000) / 1000)).toEqual([0, 0, 0, 1]);
  });

  it('has no chunk for a missing type or a chunk without children', () => {
    const { buf, root } = keysBuf();
    expect(findGeomChunk(buf, root, 0x12345678)).toBeNull();
    expect(findGeomChunk(buf, root + 0x10, CHUNK_KEYS)).toBeNull();
  });
});
