import {
  CHUNK_KEYS,
  PRIM_TYPE,
  findGeomChunk,
  readMatPosKeys,
  type ClassRegistry,
  type GmsImage,
  type PrmFile,
  type SchemaRegistry,
} from '@hbm/formats';
import { bindNodeProperties, type PrpStream, type SceneGraph } from '@hbm/scene';
import type { SeedNode, SeedRoutine, SeedValue, SeedVertAnim, SimSeed } from './types';

// Builds the simulation's starting state from a parsed scene. Checked against the post-load
// snapshot in golden traces: the engine keeps the GMS record's raw 3×3 and position, and the GMS
// control word's inactive bit (the PRP's bInactive is read and discarded by an empty setter).

/** The m_lControl bits carried over from the GMS record; the rest are rebuilt at load. */
export const SEED_CONTROL_MASK = 0x400;
/** The controller field offset is the record's member offset plus the ZSerializableBase subobject. */
const MEMBER_BASE = 4;

export interface SeedInput {
  scene: string;
  graph: SceneGraph;
  gms: GmsImage;
  /** The .BUF image: per-geom chunk data (animation keys) lives here. */
  buf: Uint8Array;
  prp: PrpStream;
  prm: PrmFile;
  registry: ClassRegistry | null;
  schemas: SchemaRegistry | null;
}

function classChain(registry: ClassRegistry | null, className: string | null): string[] {
  const chain: string[] = [];
  for (let name = className; name && !chain.includes(name); name = registry?.byName.get(name)?.parentName ?? null) chain.push(name);
  return chain;
}

/**
 * ZPrimControlWintel::GetVertAnimInfo 0x000872F0 (prim manager vt[53], decoded from the exe): an
 * object header flagged as vertex-animated (property bit 2) gives the first mesh object's key
 * start, step and count. A count of 1 is still "animated"; ZVertAnim then does nothing.
 */
function vertAnimInfo(prm: PrmFile, prim: number): SeedVertAnim | null {
  const root = prim ? prm.objectHeader(prim) : null;
  if (!root || !(root.propertyFlags & 2)) return null;
  for (const object of prm.objects(root)) {
    if (object.type !== PRIM_TYPE.MESH) continue;
    const mesh = prm.mesh(object);
    if (mesh) return { first: mesh.frameStart, step: mesh.frameStep, count: mesh.numFrames };
  }
  return null;
}

/** Resolve "ROOT\M11/M11_CHARACTERS.zip\Items!Specials!…" by child names, case-insensitively. */
function pathResolver(graph: SceneGraph): (path: string) => number {
  const children = new Map<number, Map<string, number>>();
  for (const n of graph.nodes) {
    let m = children.get(n.parent);
    if (!m) children.set(n.parent, (m = new Map()));
    const key = n.name.toLowerCase();
    if (!m.has(key)) m.set(key, n.index);
  }
  return (path) => {
    const parts = path.split('\\').filter(Boolean);
    if (parts[0]?.toUpperCase() === 'ROOT') parts.shift();
    let at = -1;
    for (const part of parts) {
      const next = children.get(at)?.get(part.toLowerCase());
      if (next === undefined) return -1;
      at = next;
    }
    return parts.length ? at : -1;
  };
}

export function buildSimSeed({ scene, graph, gms, buf, prp, prm, registry, schemas }: SeedInput): SimSeed {
  const view = new DataView(gms.image.buffer, gms.image.byteOffset, gms.image.byteLength);
  const floats = (at: number, n: number) => Array.from({ length: n }, (_, i) => view.getFloat32(at + i * 4, true));
  const resolve = pathResolver(graph);
  const prpMatches = prp.tree.nodes.length - 1 === gms.geoms.length;

  const nodes: SeedNode[] = graph.nodes.map((n) => {
    const geom = gms.geoms[n.index]!;
    const routines: SeedRoutine[] = [];
    const bound = prpMatches && schemas ? bindNodeProperties(prp, n.index, n.className, schemas) : null;
    for (const c of bound?.controllers ?? []) {
      const controller = schemas?.controllers().get(c.name) ?? null;
      const fields: Record<number, SeedValue> = {};
      const enums: Record<number, number> = {};
      const refs: Record<number, number[]> = {};
      for (const p of c.bound?.properties ?? []) {
        if (p.memberOffset === null) continue;
        const at = p.memberOffset + MEMBER_BASE;
        fields[at] = p.value;
        if (p.enumInfo && typeof p.value === 'string') {
          enums[at] = p.enumInfo.options.find((o) => o.name === p.value)?.value ?? 0;
        }
        if (p.type === 'geom-reference' && typeof p.value === 'string') refs[at] = p.value ? [resolve(p.value)] : [];
        if (p.type === 'reference-table' && Array.isArray(p.value)) refs[at] = (p.value as string[]).map(resolve);
      }
      routines.push({
        name: c.name,
        className: c.className,
        routCases: controller?.routCases ?? 0x20,
        priority: controller?.eventPriority ?? 0,
        fields,
        enums,
        refs,
      });
    }
    // Only geoms whose routines read chunk data carry it, to keep seeds small.
    const keys = routines.some((r) => r.className === 'ZMatPosAnim') && geom.rawDataOffset ? findGeomChunk(buf, geom.rawDataOffset, CHUNK_KEYS) : null;
    return {
      index: n.index,
      parent: n.parent,
      name: n.name,
      className: n.className,
      bases: classChain(registry, n.className),
      control: geom.controlFlags & SEED_CONTROL_MASK,
      mat: floats(geom.rotationOffset, 9),
      pos: floats(geom.translationOffset, 3),
      prim: n.meshRoot,
      vertAnim: vertAnimInfo(prm, n.meshRoot),
      ...(keys !== null && { matPosKeys: readMatPosKeys(buf, keys) }),
      routines,
    };
  });
  return { scene, nodes };
}
