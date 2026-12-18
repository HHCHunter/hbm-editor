import { PRIM_SUBTYPE_RIGID, PRIM_SUBTYPE_WEIGHTED, layoutForMaterialClass, type MatFile, type PrmFile, type PrimSubMesh } from '@hbm/formats';

/** One drawable submesh of a model root, with what the renderer needs to filter and shade it. */
export interface MeshPart {
  root: number;
  object: number;
  subMesh: PrimSubMesh;
  materialSlot: number;
  /** Bytes per vertex, from the material class; null when the class selects no known layout. */
  stride: number | null;
  vertexCount: number;
  triangleCount: number;
  /** One bit per LOD level; bit 0 is the nearest. */
  lodMask: number;
  /** 0 draws for every variant. */
  variantId: number;
  drawMode: number;
  weighted: boolean;
  staticShadow: boolean;
  /** Vertex-animation frames the primitive stores; the mesh pack carries them all when above 1. */
  frames: number;
  /** Skinned parts: the bones the blend indices address (weighted), or the one bone a rigid part follows. */
  palette: number[];
}

/** Every submesh under an object-header root, in object-table order. */
export function meshParts(prm: PrmFile, mat: MatFile, root: number): MeshPart[] {
  const header = prm.objectHeader(root);
  if (!header) return [];
  const parts: MeshPart[] = [];
  for (const object of prm.objects(header)) {
    const mesh = prm.mesh(object);
    if (!mesh) continue;
    const weighted = object.subType === PRIM_SUBTYPE_WEIGHTED;
    // Only 0x40-byte mesh records carry a palette; a rigid subtype names its one bone inline.
    const skinned = object.descriptorSize >= 0x40 && !mesh.staticShadow && (weighted || object.subType === PRIM_SUBTYPE_RIGID);
    const palette = skinned ? prm.bonePalette(mesh) : [];
    const material = mat.bySlot.get(object.materialId);
    const layout = material ? layoutForMaterialClass(material.className, weighted) : null;
    for (const subMesh of prm.subMeshes(mesh)) {
      parts.push({
        root,
        object: object.index,
        subMesh,
        materialSlot: object.materialId,
        stride: layout?.stride ?? null,
        vertexCount: subMesh.numVertices,
        triangleCount: Math.floor(prm.triangleIndices(subMesh).length / 3),
        lodMask: object.lodMask,
        variantId: object.variantId,
        drawMode: object.drawMode,
        weighted,
        staticShadow: mesh.staticShadow,
        frames: mesh.numFrames,
        palette,
      });
    }
  }
  return parts;
}

/**
 * Whether a geom asking for `requested` draws an object whose `lVariantId` is `objectVariant`
 * (prm.md, "lVariantId selects one character"). ZRenderEntryGeom::Notify 0x00077750 (matched) compares
 * bytes: 0 draws everything, otherwise only the matching object draws.
 */
export function drawsVariant(requested: number, objectVariant: number): boolean {
  const byte = requested & 0xff;
  return byte === 0 || byte === (objectVariant & 0xff);
}

/** The LOD levels a mask draws at, nearest first. */
export function lodLevels(mask: number): number[] {
  const levels: number[] = [];
  for (let i = 0; i < 8; i++) if (mask & (1 << i)) levels.push(i);
  return levels;
}
