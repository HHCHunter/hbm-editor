import { describe, expect, it } from 'vitest';
import { ROOT_POOL_REF, baseGeomListType, geomPoolRefs, readGms, type ClassRegistry } from '../src';
import { makeGmsImage, type GeomSpec } from './fixtures/assetBuilders';

const classes: [number, string, string | null][] = [
  [0x100010, 'ZGROUP', null],
  [0x100021, 'ZROOM', 'ZGROUP'],
  [0x200001, 'ZSTDOBJ', null],
  [0x200002, 'ZBOUND', 'ZSTDOBJ'],
  [0x400001, 'ZLIGHT', null],
  [0x500001, 'ZCAMERA', null],
];
const byTypeId = new Map(classes.map(([typeId, name, parentName]) => [typeId, { typeId, name, parentName, size: 0 }]));
const registry: ClassRegistry = { byTypeId, byName: new Map([...byTypeId.values()].map((c) => [c.name, c])), unresolved: [] };

const geom = (typeId: number, ascend: number, hasChildren: boolean, drawList = 0): GeomSpec => ({
  ascend,
  hasChildren,
  typeId,
  drawList,
  stored: [0, 0, 1, 0, 1, 0, 1, 0, 0],
  translation: [0, 0, 0],
});
const counts = (byBucket: Record<number, number>) => Array.from({ length: 24 }, (_, i) => byBucket[i] ?? 0);

describe('geomPoolRefs', () => {
  it('classifies lists in GetBaseGeomListType order', () => {
    expect([0x100021, 0x200001, 0x200002, 0x400001, 0x500001, 0x999999].map((t) => baseGeomListType(registry, t))).toEqual([0, 1, 3, 2, 3, null]);
  });

  it('hands out REFs per group block and bucket, after ROOT', () => {
    // A room holding a light and a stdobj, then a stdobj and a bound (draw list 1) under the root.
    const image = makeGmsImage(
      [geom(0x100021, 0, true), geom(0x400001, 0, false), geom(0x200001, 0, false), geom(0x200001, 1, false), geom(0x200002, 0, false, 1)],
      5,
      [counts({ 0: 1, 1: 1, 11: 1 }), counts({ 1: 1, 2: 1 })],
    );
    const pool = geomPoolRefs(readGms(image), registry);
    expect(pool.problems).toEqual([]);
    // Root block: slot 1 group, 2 stdobj, 3 bound (bucket 3 + 8). Room block: 4 stdobj, 5 light.
    expect([...pool.refs]).toEqual([2, 6, 5, 3, 4]);
    expect(pool.geomByRef.get(ROOT_POOL_REF)).toBeUndefined();
    expect(pool.geomByRef.get(6)).toBe(1);
  });

  it('reports a geom its group has no slot for', () => {
    const pool = geomPoolRefs(readGms(makeGmsImage([geom(0x200001, 0, false)], 2, [counts({})])), registry);
    expect(pool.problems).toEqual(['geom 0 finds no free slot in bucket 1']);
  });
});
