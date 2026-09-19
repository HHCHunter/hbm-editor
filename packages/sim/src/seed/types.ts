// What the simulation starts from: the scene as the engine has it right after loading.

import type { MatPosKeys } from '@hbm/formats';

/** A loaded property value; references and messages stay as names until the simulation resolves them. */
export type SeedValue = number | boolean | string | number[] | string[] | null;

export interface SeedRoutine {
  /** The controller name scenes use, e.g. "TimeOutDelete". */
  name: string;
  /** Its PC class, e.g. "CTimeOutDelete", or null when the executable didn't resolve it. */
  className: string | null;
  /** ZROUTCLASSINFO m_lRoutCases: the event cases a new routine wants. */
  routCases: number;
  /** GetEventPriority: which of the nine updated event lists it runs in. */
  priority: number;
  /**
   * Member properties by their offset in the routine object (the record's member offset + 4,
   * past the ZSerializableBase subobject), matching the engine's field layout.
   */
  fields: Record<number, SeedValue>;
  /** Enum fields' numeric values, by the same offsets. */
  enums: Record<number, number>;
  /** Geom-reference and reference-table fields resolved to node indices (-1 when unresolved). */
  refs: Record<number, number[]>;
}

export interface SeedVertAnim {
  /** First key time, key step and key count of the primitive's vertex animation (prim manager vt[53]). */
  first: number;
  step: number;
  count: number;
}

export interface SeedNode {
  index: number;
  parent: number;
  name: string;
  className: string | null;
  /** The class and every base class, most derived first, for class tests. */
  bases: string[];
  /** m_lControl bits the engine keeps from the GMS record (inactive 0x400). */
  control: number;
  /** Parent-local 3×3 as the engine stores it (rows reversed, transposed; see gms placements). */
  mat: number[];
  /** Parent-local position. */
  pos: number[];
  /** The model the geom draws, or 0. */
  prim: number;
  vertAnim: SeedVertAnim | null;
  /** The geom's KEYS chunk, for ZMatPosAnim; only kept for geoms that have one. */
  matPosKeys?: MatPosKeys | null;
  routines: SeedRoutine[];
}

export interface SimSeed {
  scene: string;
  nodes: SeedNode[];
}
