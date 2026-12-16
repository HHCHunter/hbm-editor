import { hex, u32At, u8At } from '../binary/bytes';

// The compiled geom image inside a .GMS member, after unpackChunk. Layout from gms.md; records
// are SCompiledGeom (compiledscene.h, 0x38 bytes), which ZEngineDataBase::CreateGeoms 0x0005F2D0
// (matched) reaches as image + (dw0 & 0xFFFFFF) * 4. See poolRefs.ts for the REFs it hands out.
//
//   image+0x00  offset of the geom entry table: u32 count, then { u32 dw0, u32 dw1 } per geom
//               dw0 >> 25        levels to ascend before placing this geom
//               dw0 & 0x01000000 this geom has children
//   image+0x10  geom-type counts (CountNrGeoms)
//   image+0x14  per-group bucket counters: u32 count, then u32[24] per group (see poolRefs.ts)
//   image+0x1C  event length
//   image+0x3C  m_iHighestGeomNr; the geom-number remap table has that many + 1 entries

export interface GmsGeom {
  index: number;
  /** Parent geom index, or -1 when the scene root is the parent. */
  parent: number;
  /** 0 for children of the scene root. */
  depth: number;
  hasChildren: boolean;
  recordOffset: number;
  /** Byte offset of the geom's name in the sibling .BUF. */
  nameOffset: number;
  /** lOffsetMat: image offset of the 9-float rotation, stored with its rows reversed. */
  rotationOffset: number;
  /** lOffsetPos: image offset of the parent-local translation. */
  translationOffset: number;
  /** .PRM descriptor index of the geom's mesh root; 0 for none. Not a prim on every class. */
  prim: number;
  typeId: number;
  /**
   * lGeomAndGroupCon. CreateGeoms ORs the low 20 bits into m_lControl (either 0x8080 bit sets both;
   * otherwise m_uListID is cleared; a dynamic geom, 0x40000, loses 0x44000) and, for groups, the top
   * byte into m_lGroupCon.
   */
  geomAndGroupCon: number;
  /** Byte offset of raw data in the sibling .BUF; 0 for none. */
  rawDataOffset: number;
  /** lWorldFileId. */
  worldFileId: number;
  /** m_iGeomNr: the 1-based geom number, an index into the remap table (pRemaps[nr - 1]). */
  geomNr: number;
  /** cAssumedGeomDrawList: the ZBaseGeom pool bucket is the list type + 8 × this. */
  assumedGeomDrawList: number;
}

export interface GmsImage {
  image: Uint8Array;
  geoms: GmsGeom[];
  highestGeomNr: number;
  problems: string[];
}

/** The geom count alone: the u32 at the head of the geom entry table. */
export function readGeomCount(image: Uint8Array): number {
  return u32At(image, u32At(image, 0));
}

export function readGms(image: Uint8Array): GmsImage {
  const table = u32At(image, 0);
  const count = u32At(image, table);
  const problems: string[] = [];
  const geoms: GmsGeom[] = [];
  const open: number[] = [];

  for (let i = 0; i < count; i++) {
    const dw0 = u32At(image, table + 4 + i * 8);
    const ascend = dw0 >>> 25;
    if (ascend > open.length) {
      problems.push(`geom ${i} ascends ${ascend} levels from depth ${open.length}`);
    }
    open.length = Math.max(0, open.length - ascend);

    const r = (dw0 & 0x00ffffff) * 4;
    const hasChildren = (dw0 & 0x01000000) !== 0;
    geoms.push({
      index: i,
      parent: open.length ? open[open.length - 1]! : -1,
      depth: open.length,
      hasChildren,
      recordOffset: r,
      nameOffset: u32At(image, r),
      rotationOffset: u32At(image, r + 0x04),
      translationOffset: u32At(image, r + 0x08),
      prim: u32At(image, r + 0x0c),
      typeId: u32At(image, r + 0x14),
      geomAndGroupCon: u32At(image, r + 0x1c),
      rawDataOffset: u32At(image, r + 0x20),
      worldFileId: u32At(image, r + 0x28),
      geomNr: u32At(image, r + 0x30),
      assumedGeomDrawList: u8At(image, r + 0x35),
    });
    if (hasChildren) open.push(i);
  }

  const highestGeomNr = u32At(image, 0x3c);
  for (const g of geoms) {
    // The engine asserts only nr != 0; pRemaps[nr - 1] has m_iHighestGeomNr + 1 entries.
    if (g.geomNr === 0 || g.geomNr > highestGeomNr + 1) {
      problems.push(`geom ${g.index} has geom number ${g.geomNr}, outside 1..${highestGeomNr + 1}`);
      break;
    }
  }
  if (count && table + 4 + count * 8 > image.length) problems.push(`geom table at ${hex(table)} overruns the image`);

  return { image, geoms, highestGeomNr, problems };
}
