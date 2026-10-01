import type {
  BrowseDTO,
  ConfigDTO,
  LocEntryDTO,
  LocLookupDTO,
  MaterialDetailDTO,
  MaterialSummaryDTO,
  NavmeshDTO,
  NodeDetailDTO,
  RoomBoxesDTO,
  SceneGraphDTO,
  SceneAnimationsDTO,
  SceneListItemDTO,
  SceneScriptsDTO,
  SkeletonDTO,
  SurfaceDTO,
  TextureDTO,
} from '@hbm/protocol';
import { decodeMeshPack, type MeshPack } from '@hbm/scene';
import type { SimSeed } from '@hbm/sim';
import { getBytes, getJson, postJson } from './client';

const query = (params: Record<string, string | number | undefined>) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, String(v));
  return q.toString();
};
const sceneUrl = (route: string, scene: string, params: Record<string, string | number | undefined> = {}) =>
  `/api/scene/${route}?${query({ scene, ...params })}`;

export const getConfig = () => getJson<ConfigDTO>('/api/config');
export const chooseGame = (path: string) => postJson<ConfigDTO>('/api/config/game', { path });
export const browse = (path?: string) => getJson<BrowseDTO>(`/api/browse?${query({ path })}`);
export const listScenes = () => getJson<SceneListItemDTO[]>('/api/scenes');

export const getGraph = (scene: string) => getJson<SceneGraphDTO>(sceneUrl('graph', scene));
export const getSurfaces = (scene: string) => getJson<SurfaceDTO[]>(sceneUrl('surfaces', scene));
export const getNodeDetail = (scene: string, index: number, signal?: AbortSignal) =>
  getJson<NodeDetailDTO>(sceneUrl('node', scene, { index }), signal);

/** World transforms, 12 floats per node. */
export async function getTransforms(scene: string): Promise<Float32Array> {
  const bytes = await getBytes(sceneUrl('transforms', scene));
  return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
}

export async function getMeshPack(scene: string, roots: number[], signal?: AbortSignal): Promise<MeshPack> {
  return decodeMeshPack(await getBytes(sceneUrl('meshes', scene, { roots: roots.join(',') }), signal));
}

export const listTextures = (scene: string) => getJson<TextureDTO[]>(sceneUrl('textures', scene));
export const textureUrl = (scene: string, id: number, level?: number) => sceneUrl('texture', scene, { id, level, as: 'png' });
/** Raw R, G, B, A bytes, rows top first. */
export const textureRgbaUrl = (scene: string, id: number, level: number) => sceneUrl('texture', scene, { id, level, as: 'rgba' });

export const listMaterials = (scene: string) => getJson<MaterialSummaryDTO[]>(sceneUrl('materials', scene));
export const getMaterial = (scene: string, slot: number, signal?: AbortSignal) =>
  getJson<MaterialDetailDTO>(sceneUrl('material', scene, { slot }), signal);

export const getRoomBoxes = (scene: string) => getJson<RoomBoxesDTO>(sceneUrl('rooms', scene));
export const getNavmesh = (scene: string) => getJson<NavmeshDTO>(sceneUrl('navmesh', scene));
export const getSkeleton = (scene: string, root: number) => getJson<SkeletonDTO>(sceneUrl('skeleton', scene, { root }));

export const getSceneAnimations = (scene: string) => getJson<SceneAnimationsDTO>(sceneUrl('animations', scene));
/** One of a clip's streams, starting at byte 0. */
export const getClipStream = (scene: string, clip: number, track: 'quats' | 'state' | 'pose') =>
  getBytes(sceneUrl('animation/stream', scene, { clip, track }));

export const getSceneScripts = (scene: string) => getJson<SceneScriptsDTO>(sceneUrl('scripts', scene));

/** The scene's state after loading, for playback. */
export const getSimSeed = (scene: string) => getJson<SimSeed>(sceneUrl('sim', scene));

export const locChildren = (scene: string, path: string) => getJson<LocEntryDTO[]>(sceneUrl('loc/children', scene, { path }));
export const locLookup = (scene: string, path: string) => getJson<LocLookupDTO>(sceneUrl('loc/lookup', scene, { path }));
/** At most this many search results come back. */
export const LOC_SEARCH_LIMIT = 200;
export const locSearch = (scene: string, q: string) =>
  getJson<LocEntryDTO[]>(sceneUrl('loc/search', scene, { q, limit: LOC_SEARCH_LIMIT }));
