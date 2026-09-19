import { FormatError, VERTEX_LAYOUTS, decodeVertices, type PrmFile, type VertexLayout } from '@hbm/formats';
import type { MeshPart } from './parts';

// A compact binary form of decoded mesh parts, for sending to the renderer:
//
//   "HBMP"  u32 version  u32 header length  JSON header  padding to 4  body
//
// The header lists each part and the byte range of each attribute in the body. Every array starts
// on a 4-byte boundary so the browser can view it without copying. Positions are engine coordinates.

export const MESH_PACK_VERSION = 1;
const MAGIC = [0x48, 0x42, 0x4d, 0x50];

/** [byte offset into the body, element count]. */
export type PackRange = [number, number];

export interface MeshPackPart {
  root: number;
  object: number;
  materialSlot: number;
  lodMask: number;
  variantId: number;
  drawMode: number;
  vertexCount: number;
  indexCount: number;
  position: PackRange;
  normal: PackRange | null;
  uv: PackRange | null;
  /** R, G, B, A bytes per vertex. */
  color: PackRange;
  /** u16 triangle-list indices. */
  index: PackRange;
  /**
   * Vertex-animated parts: how many frames the primitive stores, and every frame's positions and
   * normals, frame after frame; `position` and `normal` are frame 0 at the start of these ranges.
   * Absent for one frame.
   */
  frames?: number;
  framePositions?: PackRange;
  frameNormals?: PackRange | null;
  /**
   * Skinned parts: the bone indices the palette slots name, and for weighted parts four f32 weights
   * and four u8 palette slots per vertex. A rigid part (no weights) follows `palette[0]` entirely.
   */
  palette?: number[];
  weights?: PackRange;
  slots?: PackRange;
}

export interface MeshPack {
  parts: MeshPackPart[];
  body: Uint8Array;
}

const align4 = (n: number) => (n + 3) & ~3;

/** Pack every part that has a known vertex layout. */
export function encodeMeshPack(prm: PrmFile, parts: readonly MeshPart[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  let bodyLength = 0;
  const add = (bytes: Uint8Array, count: number): PackRange => {
    const offset = align4(bodyLength);
    if (offset > bodyLength) chunks.push(new Uint8Array(offset - bodyLength));
    chunks.push(bytes);
    bodyLength = offset + bytes.length;
    return [offset, count];
  };
  const view = (a: Float32Array | Uint16Array) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);

  const packed: MeshPackPart[] = [];
  for (const part of parts) {
    const layout = part.stride === null ? null : (VERTEX_LAYOUTS as Record<number, VertexLayout>)[part.stride];
    if (!layout) continue;
    // Frames are stored one after another with the same layout, so one decode covers them all;
    // frame 0's ranges are the start of the whole-animation ones.
    const frames = Math.max(1, part.frames);
    const count = part.vertexCount;
    const vertices = decodeVertices(prm.vertexBytes(part.subMesh, layout.stride), count * frames, layout);
    const indices = prm.triangleIndices(part.subMesh);
    const positions = add(view(vertices.positions), count * frames);
    const normals = vertices.normals ? add(view(vertices.normals), count * frames) : null;
    packed.push({
      root: part.root,
      object: part.object,
      materialSlot: part.materialSlot,
      lodMask: part.lodMask,
      variantId: part.variantId,
      drawMode: part.drawMode,
      vertexCount: count,
      indexCount: indices.length,
      position: [positions[0], count],
      normal: normals && [normals[0], count],
      uv: vertices.uvs ? add(view(vertices.uvs.subarray(0, count * 2)), count) : null,
      color: add(vertices.colors.subarray(0, count * 4), count),
      index: add(view(indices), indices.length),
      ...(frames > 1 && { frames, framePositions: positions, frameNormals: normals }),
      ...(part.palette.length > 0 && { palette: part.palette }),
      ...(part.palette.length > 0 &&
        vertices.blendWeights &&
        vertices.blendIndices && {
          weights: add(view(vertices.blendWeights.subarray(0, count * 4)), count),
          slots: add(vertices.blendIndices.subarray(0, count * 4), count),
        }),
    });
  }

  const header = new TextEncoder().encode(JSON.stringify({ parts: packed }));
  const bodyStart = align4(12 + header.length);
  const out = new Uint8Array(bodyStart + bodyLength);
  out.set(MAGIC, 0);
  const v = new DataView(out.buffer);
  v.setUint32(4, MESH_PACK_VERSION, true);
  v.setUint32(8, header.length, true);
  out.set(header, 12);
  let at = bodyStart;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

export function decodeMeshPack(bytes: Uint8Array): MeshPack {
  if (bytes.length < 12 || MAGIC.some((b, i) => bytes[i] !== b)) throw new FormatError('not a mesh pack', 0);
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = v.getUint32(4, true);
  if (version !== MESH_PACK_VERSION) throw new FormatError(`mesh pack version ${version} isn't supported`, 4);
  const headerLength = v.getUint32(8, true);
  const { parts } = JSON.parse(new TextDecoder().decode(bytes.subarray(12, 12 + headerLength))) as { parts: MeshPackPart[] };
  return { parts, body: bytes.subarray(align4(12 + headerLength)) };
}
