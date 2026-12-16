import { u32At } from '../binary/bytes';
import { isA, type ClassRegistry } from '../classreg/classRegistry';
import type { GmsImage } from './gms';

// The runtime REF each geom gets when a scene loads. Room trees (.RMC/.RMI) and other runtime
// tables store these, not GMS indices. A REF is a ZBaseGeom's pool index + 1, and a fresh pool hands
// out slots in order. AllocRootGroup 0x0005A840 takes slot 0 for ROOT (REF 1), then
// ZEngineDataBase::CreateGeoms 0x0005F2D0 walks the GMS geoms in file order:
//
//   - On entering a group (and at the start), it reads that group's 24 bucket counters from the
//     table at image+0x14 (u32 count, then u32[24] per group, numbered in the order the walk reaches
//     geoms with lGeomType bit 0x100000, root first) and allocates their sum in one block, bucket
//     by bucket.
//   - Each geom takes the next slot of bucket GetBaseGeomListType + 8 × cAssumedGeomDrawList.
//   - Leaving a group restores the parent group's bucket cursors.

/** The scene root's REF: AllocRootGroup's ROOT, which has no GMS record. */
export const ROOT_POOL_REF = 1;

/** GetBaseGeomListType's lists (BGLT_Group, BGLT_StdObj, BGLT_Light, BGLT_Other). */
export const BASE_GEOM_LIST = { GROUP: 0, STDOBJ: 1, LIGHT: 2, OTHER: 3 } as const;

const BUCKETS = 24;

/** GetBaseGeomListType 0x00031AC0, tested in the engine's order. Null when the class isn't registered. */
export function baseGeomListType(registry: ClassRegistry, typeId: number): number | null {
  if (!registry.byTypeId.has(typeId)) return null;
  const is = (name: string) => isA(registry, typeId, name);
  if (is('ZSHAPE')) return BASE_GEOM_LIST.STDOBJ;
  if (is('ZSTDOBJ')) return is('ZBOUND') || is('ZSNDOBJ') ? BASE_GEOM_LIST.OTHER : BASE_GEOM_LIST.STDOBJ;
  if (is('ZGROUP')) return BASE_GEOM_LIST.GROUP;
  if (is('ZLIGHT')) return BASE_GEOM_LIST.LIGHT;
  return BASE_GEOM_LIST.OTHER;
}

export interface GeomPoolRefs {
  /** REF per GMS geom index; 0 where it couldn't be worked out. */
  refs: Uint32Array;
  /** GMS geom index per REF. ROOT_POOL_REF is the scene root and isn't in the map. */
  geomByRef: Map<number, number>;
  problems: string[];
}

export function geomPoolRefs(gms: GmsImage, registry: ClassRegistry): GeomPoolRefs {
  const { image, geoms } = gms;
  const problems: string[] = [];
  const refs = new Uint32Array(geoms.length);
  const geomByRef = new Map<number, number>();
  const table = u32At(image, 0);
  const counters = u32At(image, 0x14);
  const groupCount = u32At(image, counters);

  // One cursor block per open group level: the next slot and the end of each bucket.
  const levels: { next: number[]; end: number[] }[] = [];
  let level = 0;
  let nextSlot = ROOT_POOL_REF; // slot 0 is ROOT
  let groupNr = 1;
  let newGroup = true;

  for (const g of geoms) {
    level -= u32At(image, table + 4 + g.index * 8) >>> 25;
    if (level < 0) {
      problems.push(`geom ${g.index} ascends past the root`);
      level = 0;
    }
    if (newGroup) {
      const next = new Array<number>(BUCKETS).fill(-1);
      const end = new Array<number>(BUCKETS).fill(-1);
      if (groupNr > groupCount) problems.push(`group ${groupNr} has no counter record (the table holds ${groupCount})`);
      else {
        for (let i = 0; i < BUCKETS; i++) {
          const n = u32At(image, counters + 4 + (groupNr - 1) * BUCKETS * 4 + i * 4);
          if (!n) continue;
          next[i] = nextSlot;
          end[i] = nextSlot += n;
        }
      }
      levels[level] = { next, end };
      newGroup = false;
    }

    const list = baseGeomListType(registry, g.typeId);
    const cursor = levels[level]!;
    const bucket = (list ?? BASE_GEOM_LIST.OTHER) + 8 * g.assumedGeomDrawList;
    if (list === null) problems.push(`geom ${g.index}'s class ${g.typeId.toString(16)} isn't registered, so its list is a guess`);
    if (bucket >= BUCKETS || cursor.next[bucket]! < 0 || cursor.next[bucket]! >= cursor.end[bucket]!) {
      problems.push(`geom ${g.index} finds no free slot in bucket ${bucket}`);
    } else {
      const ref = cursor.next[bucket]!++ + 1;
      refs[g.index] = ref;
      geomByRef.set(ref, g.index);
    }

    if (g.typeId & 0x100000) groupNr++;
    if (g.hasChildren) {
      level++;
      newGroup = true;
    }
  }
  return { refs, geomByRef, problems };
}
