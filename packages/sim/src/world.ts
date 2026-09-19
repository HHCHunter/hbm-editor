import type { Routine } from './routine';
import type { SeedNode } from './seed/types';

// Geoms as the simulation keeps them: the ZBaseGeom fields controllers read and write
// (events-and-frame-loop.md, "Geom control word").

export const CONTROL = {
  INACTIVE: 0x400,
  HIDDEN: 0x800,
  RENDER_ENTRY: 0x1000,
  DISABLED: 0x2000,
  MOVED: 0x100000,
} as const;

export class SimNode {
  readonly index: number;
  readonly name: string;
  readonly className: string | null;
  readonly bases: ReadonlySet<string>;
  readonly prim: number;
  readonly seed: SeedNode;
  parent: SimNode | null = null;
  readonly children: SimNode[] = [];
  /** Engine-encoded parent-local 3×3 and position. */
  readonly mat: Float32Array;
  readonly pos: Float32Array;
  control: number;
  routines: Routine[] = [];
  deleted = false;
  /** ExGeomData _lControl bit 0: send 0x806/0x805 as the geom gains and loses a render entry. */
  cameraMessages = false;
  /** The vertex-animation frame the primitive shows (prim manager vt[54]). */
  vertAnimFrame: number | null = null;

  constructor(seed: SeedNode) {
    this.seed = seed;
    this.index = seed.index;
    this.name = seed.name;
    this.className = seed.className;
    this.bases = new Set(seed.bases);
    this.prim = seed.prim;
    this.mat = Float32Array.from(seed.mat);
    this.pos = Float32Array.from(seed.pos);
    this.control = seed.control >>> 0;
  }

  isA(className: string): boolean {
    return this.bases.has(className);
  }

  get active(): boolean {
    return !(this.control & CONTROL.INACTIVE);
  }

  /** The routine registered under a controller name (ZGEOM::GetEvent / FindEvent). */
  findRoutine(name: string): Routine | null {
    return this.routines.find((r) => r.name === name && r.alive) ?? null;
  }
}

/** What the simulation changed in a frame, for renderers. */
export interface FrameChanges {
  /** Nodes whose local transform changed. */
  moved: Set<number>;
  /** Nodes whose control word changed (visibility, activity). */
  control: Set<number>;
  /** Nodes whose vertex-animation frame changed. */
  vertAnim: Set<number>;
  /** Nodes deleted. */
  deleted: Set<number>;
}

export function emptyChanges(): FrameChanges {
  return { moved: new Set(), control: new Set(), vertAnim: new Set(), deleted: new Set() };
}
