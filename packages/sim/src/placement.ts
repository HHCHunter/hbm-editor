import { CONTROL, type SimNode } from './world';

// What a renderer needs from the simulation: world transforms in the same layout as the scene's
// placements (12 per node: a row-major 3×3 acting on column vectors, then the translation), and
// which nodes the game isn't drawing. Nodes are in pre-order, parents before children.

const IDENTITY = [1, 0, 0, 0, 1, 0, 0, 0, 1];
export const TRANSFORM_FLOATS = 12;

/** The stored 3×3 as a rotation: its rows reversed, then transposed ((J·A)ᵀ, as computePlacements). */
function localRotation(a: Float32Array): number[] {
  const r = [a[6]!, a[3]!, a[0]!, a[7]!, a[4]!, a[1]!, a[8]!, a[5]!, a[2]!];
  const det =
    r[0]! * (r[4]! * r[8]! - r[5]! * r[7]!) - r[1]! * (r[3]! * r[8]! - r[5]! * r[6]!) + r[2]! * (r[3]! * r[7]! - r[4]! * r[6]!);
  // A few records store an all-zero matrix; identity keeps their children in place.
  return Math.abs(det) < 0.5 ? IDENTITY : r;
}

function place(world: Float32Array, node: SimNode): void {
  const r = localRotation(node.mat);
  const t = node.pos;
  const out = node.index * TRANSFORM_FLOATS;
  if (!node.parent) {
    world.set(r, out);
    world.set(t, out + 9);
    return;
  }
  const p = node.parent.index * TRANSFORM_FLOATS;
  for (let row = 0; row < 3; row++) {
    const p0 = world[p + row * 3]!;
    const p1 = world[p + row * 3 + 1]!;
    const p2 = world[p + row * 3 + 2]!;
    for (let col = 0; col < 3; col++) world[out + row * 3 + col] = p0 * r[col]! + p1 * r[3 + col]! + p2 * r[6 + col]!;
    world[out + 9 + row] = p0 * t[0]! + p1 * t[1]! + p2 * t[2]! + world[p + 9 + row]!;
  }
}

/** World transforms of every node. */
export function worldTransforms(nodes: readonly SimNode[]): Float32Array {
  const world = new Float32Array(nodes.length * TRANSFORM_FLOATS);
  for (const node of nodes) place(world, node);
  return world;
}

/** Recompute the moved nodes and everything under them; returns the nodes whose transform changed. */
export function updateWorldTransforms(nodes: readonly SimNode[], world: Float32Array, moved: Iterable<number>): number[] {
  const changed: number[] = [];
  const seen = new Set<number>();
  const visit = (node: SimNode) => {
    if (seen.has(node.index)) return;
    seen.add(node.index);
    place(world, node);
    changed.push(node.index);
    for (const c of node.children) visit(c);
  };
  // Parents first, so a moved child under a moved parent is placed from the new parent.
  for (const i of [...moved].sort((a, b) => a - b)) {
    const node = nodes[i];
    if (node) visit(node);
  }
  return changed;
}

/**
 * Which of the primitive's stored frames a vertex-animated node shows, as the old-mesh draw code
 * works it out (0x00098C19, decoded from the exe): key = (frame − first) / step, 0 while the frame
 * is 0. The whole part draws key ⌊k⌋ blended towards min(⌊k⌋ + 1, count − 1) by the fraction.
 * Null when the node isn't showing an animation frame.
 */
export function vertAnimKey(node: SimNode): number | null {
  const info = node.seed.vertAnim;
  const frame = node.vertAnimFrame;
  if (!info || frame === null || info.count < 2) return null;
  if (frame === 0 || !info.step) return 0;
  return Math.fround(Math.fround(frame - info.first) / info.step);
}

/** 1 for each node the game isn't drawing: deleted, inactive or hidden, itself or an ancestor. */
export function notDrawn(nodes: readonly SimNode[], out: Uint8Array = new Uint8Array(nodes.length)): Uint8Array {
  for (const node of nodes) {
    const own = node.deleted || (node.control & (CONTROL.INACTIVE | CONTROL.HIDDEN)) !== 0;
    out[node.index] = own || (node.parent && out[node.parent.index]) ? 1 : 0;
  }
  return out;
}
