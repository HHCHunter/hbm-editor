import { f32At, u16At, u32At, u8At } from '../binary/bytes';

// The PathFinder 4 navmesh (pf4.md): one blob in the .GMS image, at image + [image + 0x34] as
// { u32 size; u8 blob[size] }. PF4RunTime::ZData::LoadDataBlock 0x000DB570 reads a 28-byte header of
// thirteen counts (signed, except the exit-distance count) and then thirteen arrays back to back.
//
// A navmesh is a set of graphs; each owns a slice of the components (convex walkable polygons,
// clockwise in x/z), vertices and nodes. Links join an exit of one graph to an exit of another:
// a seam, or an action link (a door, a rappel or an elevator).

/** Record sizes of the thirteen arrays, in header order. */
const RECORD_SIZES = [16, 16, 12, 20, 48, 20, 20, 16, 2, 4, 8, 2, 4] as const;
const HEADER_SIZE = 28;

export const PF4_LINK = { SEAM: 1, ACTION: 2 } as const;
/** PF4::EPathWayActions on an action link. */
export const PF4_ACTION = { RAPPEL: 6, DOOR: 7, ENTER_ELEVATOR: 8, EXIT_ELEVATOR: 9 } as const;

export interface NavGraph {
  nodes: number;
  vertices: number;
  components: number;
  /** The first `exits` nodes are the graph's exits, the only nodes that own links. */
  exits: number;
  firstNode: number;
  firstVertex: number;
  firstComponent: number;
  /** min x, y, z then max x, y, z. */
  bbox: number[];
}

export interface NavComponent {
  graph: number;
  /** Per corner: the vertex (absolute) and the neighbour across the edge to the next corner. */
  corners: { vertex: number; neighbour: number }[];
}

export interface NavNode {
  position: [number, number, number];
  /** Exits: the run of links they own; portal nodes: −1/−1. */
  firstLink: number;
  lastLink: number;
  graph: number;
}

export interface NavLink {
  cost: number;
  /** The target exit, local to `graph`. */
  node: number;
  graph: number;
  type: number;
  /** Action links: PF4::EPathWayActions. Seams: a corner of the source component. */
  action: number;
  keyMask: number;
  /** The door's 1-based number on disk (a geom REF slot id), or 0. */
  door: number;
}

export interface Navmesh {
  graphs: NavGraph[];
  components: NavComponent[];
  /** x, y (height), z per vertex. */
  vertices: Float32Array;
  nodes: NavNode[];
  links: NavLink[];
  problems: string[];
}

const i16At = (data: Uint8Array, at: number) => (u16At(data, at) << 16) >> 16;

const EMPTY: Navmesh = { graphs: [], components: [], vertices: new Float32Array(0), nodes: [], links: [], problems: [] };

/** The navmesh blob of a .GMS image (image + [image + 0x34]), or null when there isn't room for one. */
export function navmeshBlob(image: Uint8Array): Uint8Array | null {
  if (image.length < 0x38) return null;
  const at = u32At(image, 0x34);
  if (!at || at + 4 > image.length) return null;
  const size = u32At(image, at);
  return at + 4 + size <= image.length ? image.subarray(at + 4, at + 4 + size) : null;
}

export function readNavmesh(blob: Uint8Array): Navmesh {
  if (blob.length < HEADER_SIZE) return { ...EMPTY, problems: ['shorter than the navmesh header'] };
  const counts = RECORD_SIZES.map((_, i) => (i === 8 ? u16At(blob, i * 2) : Math.max(0, i16At(blob, i * 2))));
  const starts: number[] = [];
  let at = HEADER_SIZE;
  for (let i = 0; i < RECORD_SIZES.length; i++) {
    starts.push(at);
    at += counts[i]! * RECORD_SIZES[i]!;
  }
  if (at !== blob.length) return { ...EMPTY, problems: [`the arrays end at ${at}, the blob at ${blob.length}`] };
  const [, , , componentAt, graphAt, nodeAt, vertexAt, linkAt, , cornerAt] = starts as number[];
  const [, , , componentCount, graphCount, nodeCount, vertexCount, linkCount, , cornerCount] = counts as number[];

  const graphs: NavGraph[] = Array.from({ length: graphCount! }, (_, g) => {
    const r = graphAt! + g * 48;
    return {
      nodes: i16At(blob, r),
      vertices: i16At(blob, r + 2),
      components: i16At(blob, r + 4),
      exits: i16At(blob, r + 6),
      firstNode: i16At(blob, r + 0x0a),
      firstVertex: i16At(blob, r + 0x0c),
      firstComponent: i16At(blob, r + 0x0e),
      bbox: Array.from({ length: 6 }, (_, k) => f32At(blob, r + 0x18 + k * 4)),
    };
  });

  const problems: string[] = [];
  const components: NavComponent[] = Array.from({ length: componentCount! }, (_, c) => {
    const r = componentAt! + c * 20;
    const count = u8At(blob, r);
    const first = i16At(blob, r + 0x0a);
    if (first < 0 || first + count > cornerCount!) {
      problems.push(`component ${c} has corners ${first}..${first + count}, outside the corner array`);
      return { graph: i16At(blob, r + 8), corners: [] };
    }
    return {
      graph: i16At(blob, r + 8),
      corners: Array.from({ length: count }, (_, k) => {
        const corner = cornerAt! + (first + k) * 4;
        return { neighbour: i16At(blob, corner), vertex: i16At(blob, corner + 2) };
      }),
    };
  });

  // ZVertex: x, z, then the height.
  const vertices = new Float32Array(vertexCount! * 3);
  for (let v = 0; v < vertexCount!; v++) {
    const r = vertexAt! + v * 20;
    vertices.set([f32At(blob, r), f32At(blob, r + 8), f32At(blob, r + 4)], v * 3);
  }

  const nodes: NavNode[] = Array.from({ length: nodeCount! }, (_, n) => {
    const r = nodeAt! + n * 20;
    return {
      position: [f32At(blob, r), f32At(blob, r + 8), f32At(blob, r + 4)],
      firstLink: i16At(blob, r + 0x0c),
      lastLink: i16At(blob, r + 0x0e),
      graph: i16At(blob, r + 0x12),
    };
  });

  const links: NavLink[] = Array.from({ length: linkCount! }, (_, l) => {
    const r = linkAt! + l * 16;
    return {
      cost: i16At(blob, r),
      node: i16At(blob, r + 2),
      graph: i16At(blob, r + 4),
      type: u8At(blob, r + 6),
      action: u8At(blob, r + 7),
      keyMask: u16At(blob, r + 8),
      door: u32At(blob, r + 0x0c),
    };
  });

  return { graphs, components, vertices, nodes, links, problems };
}
