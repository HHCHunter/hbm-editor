import * as THREE from 'three';
import type { NavLinkKindDTO, NavmeshDTO, RoomBoxesDTO, SkeletonDTO, SurfaceDTO, TextureDTO } from '@hbm/protocol';
import { drawsVariant, partHiddenReason } from '@hbm/scene';
import { getNavmesh, getRoomBoxes, listTextures } from '../api/endpoints';
import type { PlaybackView } from '../playback/playback';
import { effectiveFlags, meshNodeIndices, positionBounds, TRANSFORM } from '../scene/sceneModel';
import type { CameraState, EditorState, LoadedScene } from '../state/store';
import { VERTICAL_FOV_DEG, cameraBasis, orbit, pan, zoom } from './camera';
import { loadSceneMeshes, meshPartsOf, type MeshLoad, type MeshPartData } from './meshStore';
import { blendFrames, skinVertices } from './morph';
import { fetchGameTexture, levelFor, partGeometry } from './gameTextures';
import { keepSkeletonsFor, skeletonFor } from './skeletonStore';

export interface RendererCallbacks {
  onCamera: (cam: CameraState) => void;
  onPick: (index: number | null, additive: boolean) => void;
  onMeshProgress: (loaded: number, total: number, failed: number) => void;
  onStats: (text: string) => void;
  /** Something the user should know about: a load that failed, or a limit that was reached. */
  onMessage: (message: string) => void;
}

/** Largest texture edge uploaded; bigger textures use a smaller mip level. */
const MAX_TEXTURE_EDGE = 1024;
const MAX_HIGHLIGHTS = 256;
const MAX_SKELETONS = 400;
const DRAG_THRESHOLD = 4;
const CLEAR_COLOR = 0x1c1c1c;

interface PartMesh {
  part: MeshPartData;
  mesh: THREE.InstancedMesh;
  /** Node index per instance. */
  nodes: number[];
  /** Instance index by node. */
  slots: Map<number, number>;
}

/** A vertex-animated part drawn on its own for one node, with its current frame's vertices. */
interface Morph {
  entry: PartMesh;
  mesh: THREE.Mesh;
  positions: Float32Array;
  normals: Float32Array | null;
}

/** One character's drawn bones: the lines, and the bone each of their endpoints sits on. */
interface SkeletonLines {
  lines: THREE.LineSegments;
  skeleton: SkeletonDTO;
  /** Bone index per line endpoint, two per line. */
  ends: number[];
  /** The endpoints' model-space positions, the geometry's own buffer. */
  positions: Float32Array;
}

type ViewKey =Pick<EditorState['view'], 'W' | 'Li' | 'Tx'>;

/** A box's twelve edges, as pairs of corner indices (x varies fastest, then y, then z). */
const BOX_EDGES = [0, 1, 2, 3, 4, 5, 6, 7, 0, 2, 1, 3, 4, 6, 5, 7, 0, 4, 1, 5, 2, 6, 3, 7];
const ROOM_COLOR = 0x8c8cff;
const LINK_COLORS: Record<NavLinkKindDTO, number> = { door: 0xff9a3c, rappel: 0x5cd65c, elevator: 0x4cc3ff };
/** A door link joins two exits less than a unit apart, so it is drawn as a post this tall. */
const DOOR_POST = 120;

function nodeMatrix(transforms: Float32Array, index: number, out: THREE.Matrix4): THREE.Matrix4 {
  const t = transforms.subarray(index * TRANSFORM, (index + 1) * TRANSFORM);
  // Row-major rotation acting on column vectors, then the translation.
  return out.set(t[0]!, t[1]!, t[2]!, t[9]!, t[3]!, t[4]!, t[5]!, t[10]!, t[6]!, t[7]!, t[8]!, t[11]!, 0, 0, 0, 1);
}

/**
 * Draws a loaded scene: one InstancedMesh per model part, placed at every node that uses the model.
 * Everything lives under a group that flips Z, converting the engine's left-handed coordinates.
 */
export class SceneRenderer {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly camera = new THREE.PerspectiveCamera(VERTICAL_FOV_DEG, 1, 1, 2_000_000);
  private readonly scene = new THREE.Scene();
  private readonly world = new THREE.Group();
  private readonly models = new THREE.Group();
  private readonly overlays = new THREE.Group();
  private readonly skeletons = new THREE.Group();
  /** Room boxes and the navmesh, drawn on request. */
  private readonly levelOverlays = new THREE.Group();
  private levelOverlayGeneration = 0;
  private roomBoxes: { scene: string; data: Promise<RoomBoxesDTO> } | null = null;
  private navmesh: { scene: string; data: Promise<NavmeshDTO> } | null = null;
  /** The bones drawn for each posed node. */
  private skeletonLines = new Map<number, SkeletonLines>();
  private skeletonGeneration = 0;
  private readonly sun = new THREE.DirectionalLight(0xffffff, 1.6);
  private readonly resizeObserver: ResizeObserver;

  private state: EditorState | null = null;
  private loaded: LoadedScene | null = null;
  private load: MeshLoad | null = null;
  private parts: PartMesh[] = [];
  private instancesByNode = new Map<number, PartMesh[]>();
  private hiddenNodes: Uint8Array = new Uint8Array(0);
  private frozenNodes: Uint8Array = new Uint8Array(0);
  private playback: PlaybackView | null = null;
  /** Nodes drawing a vertex-animation frame or a skinned pose, by node. */
  private morphs = new Map<number, Morph[]>();
  /** Skinning transforms of posed nodes (animation preview). */
  private skinPoses = new Map<number, Float32Array>();

  private materials = new Map<string, THREE.Material>();
  private textures = new Map<number, Promise<THREE.Texture | null>>();
  private textureInfo: Promise<Map<number, TextureDTO>> | null = null;
  /** Whether this scene has already reported a texture it couldn't load. */
  private textureFailureReported = false;
  private grid: THREE.GridHelper | null = null;
  private markers: THREE.Points | null = null;

  private needsRender = true;
  private frame = 0;
  private lastRenderMs = 0;
  private drag: { x: number; y: number; button: number; shift: boolean; moved: boolean } | null = null;

  constructor(
    private readonly host: HTMLElement,
    private readonly callbacks: RendererCallbacks,
  ) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, logarithmicDepthBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setClearColor(CLEAR_COLOR);
    host.appendChild(this.renderer.domElement);

    this.world.scale.set(1, 1, -1);
    this.world.add(this.models, this.overlays, this.skeletons, this.levelOverlays);
    this.scene.add(this.world);
    this.scene.add(new THREE.HemisphereLight(0xdfe6ee, 0x3a3630, 1.4));
    this.scene.add(this.camera);
    this.camera.add(this.sun);
    this.sun.position.set(0.4, 1, 0.3);

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(host);
    this.resize();
    this.bindPointer();
    this.frame = requestAnimationFrame(this.tick);
  }

  // ---------------------------------------------------------------- state

  update(state: EditorState): void {
    const prev = this.state;
    this.state = state;

    if (state.scene !== this.loaded) this.setScene(state.scene);
    if (!prev || prev.cam !== state.cam) this.applyCamera(state.cam);
    if (!prev || prev.view.W !== state.view.W || prev.view.Li !== state.view.Li || prev.view.Tx !== state.view.Tx) {
      this.refreshMaterials();
    }
    if (!prev || prev.view.F !== state.view.F || prev.cam.dist !== state.cam.dist) this.applyFog();
    if (this.grid) this.grid.visible = state.view.G;
    if (!prev || prev.view.P !== state.view.P || prev.scene !== state.scene) this.buildMarkers();
    if (!prev || prev.filters !== state.filters) this.applyFilters();
    if (!prev || prev.hidden !== state.hidden || prev.scene !== state.scene) {
      this.hiddenNodes = state.scene ? effectiveFlags(state.scene.graph.nodes, state.hidden) : new Uint8Array(0);
      for (const part of this.parts) this.placeInstances(part);
      this.placeMorphs();
    }
    if (!prev || prev.frozen !== state.frozen || prev.scene !== state.scene) {
      this.frozenNodes = state.scene ? effectiveFlags(state.scene.graph.nodes, state.frozen) : new Uint8Array(0);
    }
    if (!prev || prev.sel !== state.sel || prev.hidden !== state.hidden) this.buildHighlights();
    if (!prev || prev.view.Rm !== state.view.Rm || prev.view.Nv !== state.view.Nv || prev.scene !== state.scene) this.buildLevelOverlays();
    if (!prev || prev.sel !== state.sel || prev.hidden !== state.hidden || prev.view.Bn !== state.view.Bn || prev.scene !== state.scene) {
      this.buildSkeletons();
    }
    this.needsRender = true;
  }

  private setScene(scene: LoadedScene | null): void {
    this.load?.cancel();
    this.load = null;
    this.clearModels();
    this.clearSkeletons();
    this.loaded = scene;
    this.playback = null;
    this.skinPoses.clear();
    this.textureInfo = null;
    this.textureFailureReported = false;
    if (!scene) return;
    keepSkeletonsFor(scene.id);

    const placed = new Map<number, number[]>();
    for (const node of scene.graph.nodes) {
      if (!node.meshRoot) continue;
      const list = placed.get(node.meshRoot) ?? [];
      list.push(node.index);
      placed.set(node.meshRoot, list);
    }
    this.buildGrid(scene);

    const roots = [...placed.keys()];
    let failed = 0;
    let firstError = '';
    const progress = (done: number) => {
      this.callbacks.onMeshProgress(done, roots.length, failed);
      if (done === roots.length && failed) {
        this.callbacks.onMessage(`${failed} of ${roots.length} models couldn't be read: ${firstError}`);
      }
    };
    this.callbacks.onMeshProgress(0, roots.length, 0);
    this.load = loadSceneMeshes(
      scene.id,
      roots,
      (batch, done) => {
        if (this.loaded !== scene) return;
        for (const root of batch) this.addRoot(scene, root, placed.get(root) ?? []);
        progress(done);
        this.needsRender = true;
      },
      (batch, err, done) => {
        if (this.loaded !== scene) return;
        failed += batch.length;
        firstError ||= err instanceof Error ? err.message : String(err);
        progress(done);
      },
    );
  }

  private addRoot(scene: LoadedScene, root: number, nodes: number[]): void {
    const parts = meshPartsOf(scene.id, root) ?? [];
    for (const part of parts) {
      // Each placement draws only the character it asks for (0 draws the whole model).
      const drawn = nodes.filter((n) => drawsVariant(scene.graph.nodes[n]!.variantId, part.variantId));
      if (!part.indices.length || !drawn.length) continue;
      const geometry = partGeometry(part);

      const mesh = new THREE.InstancedMesh(geometry, this.materialFor(part.materialSlot), drawn.length);
      const entry: PartMesh = { part, mesh, nodes: drawn, slots: new Map(drawn.map((n, i) => [n, i])) };
      this.placeInstances(entry);
      this.applyPartFilter(entry);
      this.models.add(mesh);
      this.parts.push(entry);
      for (const node of drawn) {
        const list = this.instancesByNode.get(node) ?? [];
        list.push(entry);
        this.instancesByNode.set(node, list);
      }
    }
    if (this.state?.sel.some((i) => nodes.includes(i))) this.buildHighlights();
  }

  private placeInstances(entry: PartMesh): void {
    const { mesh, nodes } = entry;
    if (!this.loaded) return;
    const m = new THREE.Matrix4();
    nodes.forEach((node, i) => mesh.setMatrixAt(i, this.instanceMatrix(node, m, entry)));
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
  }

  /** Whether the editor or, while playing, the game hides a node. */
  private nodeHidden(node: number): boolean {
    return !!(this.hiddenNodes[node] || this.playback?.notDrawn[node]);
  }

  /** Where a node's part goes: hidden ones, and ones drawn by their own mesh instead, shrink to nothing. */
  private instanceMatrix(node: number, out: THREE.Matrix4, entry: PartMesh): THREE.Matrix4 {
    if (this.nodeHidden(node) || this.morphs.get(node)?.some((m) => m.entry === entry)) return out.makeScale(0, 0, 0);
    return nodeMatrix(this.playback?.world ?? this.loaded!.transforms, node, out);
  }

  /** Re-place one node's instances after its own meshes or visibility changed. */
  private placeNode(node: number, touched: Set<PartMesh>): void {
    const m = new THREE.Matrix4();
    for (const entry of this.instancesByNode.get(node) ?? []) {
      const slot = entry.slots.get(node);
      if (slot === undefined) continue;
      entry.mesh.setMatrixAt(slot, this.instanceMatrix(node, m, entry));
      touched.add(entry);
    }
  }

  // ---------------------------------------------------------------- playback

  /**
   * Draw the simulation's state instead of the authored one, or go back to it with null. `changed`
   * lists the nodes to update; null redraws every instance.
   */
  setPlayback(view: PlaybackView | null, changed: readonly number[] | null): void {
    this.playback = view;
    if (!changed || !view) {
      for (const node of [...this.morphs.keys()]) this.dropMorph(node);
      const deformed = new Set(this.skinPoses.keys());
      if (view) view.vertAnimKeys.forEach((key, node) => !Number.isNaN(key) && deformed.add(node));
      for (const node of deformed) this.updateMorph(node);
      for (const part of this.parts) this.placeInstances(part);
      this.placeMorphs();
      for (const node of this.skeletonLines.keys()) this.poseSkeleton(node);
    } else {
      const touched = new Set<PartMesh>();
      for (const node of changed) {
        this.updateMorph(node);
        this.placeNode(node, touched);
        this.placeMorph(node);
        this.poseSkeleton(node);
      }
      for (const entry of touched) entry.mesh.instanceMatrix.needsUpdate = true;
    }
    this.needsRender = true;
  }

  /**
   * Pose a node's skinned parts with bone skinning transforms (12 per bone, as Skeleton.global),
   * or give it back its bind pose with null.
   */
  setSkinPose(node: number, skins: Float32Array | null): void {
    if (skins) this.skinPoses.set(node, skins);
    else this.skinPoses.delete(node);
    this.updateMorph(node);
    const touched = new Set<PartMesh>();
    this.placeNode(node, touched);
    for (const entry of touched) entry.mesh.instanceMatrix.needsUpdate = true;
    this.placeMorph(node);
    this.poseSkeleton(node);
    this.needsRender = true;
  }

  /**
   * A node showing a vertex-animation frame or a skinned pose can't share its instanced models, so
   * those parts get meshes of their own with the deformed vertices; its other parts stay instanced.
   */
  private updateMorph(node: number): void {
    const key = this.playback?.vertAnimKeys[node] ?? NaN;
    const skins = this.skinPoses.get(node) ?? null;
    const skinned = (part: MeshPartData) => !!skins && part.palette.length > 0;
    const animated = (part: MeshPartData) => !Number.isNaN(key) && part.frames > 1 && !!part.framePositions;
    const wanted = (this.instancesByNode.get(node) ?? []).filter(({ part }) => skinned(part) || animated(part));
    let list = this.morphs.get(node);
    if (list && (list.length !== wanted.length || list.some((m, i) => m.entry !== wanted[i]))) {
      this.dropMorph(node);
      list = undefined;
    }
    if (!wanted.length) return;
    if (!list) {
      list = wanted.map((entry) => {
        const { part } = entry;
        const positions = part.positions.slice();
        const normals = part.normals?.slice() ?? null;
        const mesh = new THREE.Mesh(partGeometry({ ...part, positions, normals }), entry.mesh.material);
        mesh.matrixAutoUpdate = false;
        // Deformed vertices can leave the bind pose's bounds.
        mesh.frustumCulled = false;
        this.models.add(mesh);
        return { entry, mesh, positions, normals: part.normals ? normals : null };
      });
      this.morphs.set(node, list);
    }
    for (const morph of list) {
      const { part } = morph.entry;
      const geometry = morph.mesh.geometry;
      if (skins && part.palette.length) {
        skinVertices(part.positions, part.weights, part.slots, part.palette, skins, morph.positions, false);
        if (morph.normals && part.normals) skinVertices(part.normals, part.weights, part.slots, part.palette, skins, morph.normals, true);
      } else {
        blendFrames(part.framePositions!, morph.positions.length, part.frames, key, morph.positions);
        if (morph.normals && part.frameNormals) blendFrames(part.frameNormals, morph.normals.length, part.frames, key, morph.normals);
      }
      geometry.getAttribute('position').needsUpdate = true;
      if (morph.normals) geometry.getAttribute('normal').needsUpdate = true;
    }
  }

  private placeMorph(node: number): void {
    const list = this.morphs.get(node);
    if (!list || !this.loaded) return;
    const hidden = this.nodeHidden(node);
    for (const { entry, mesh } of list) {
      mesh.material = entry.mesh.material;
      mesh.visible = entry.mesh.visible && !hidden;
      nodeMatrix(this.playback?.world ?? this.loaded.transforms, node, mesh.matrix);
      mesh.matrixWorldNeedsUpdate = true;
    }
  }

  private dropMorph(node: number): void {
    for (const { mesh } of this.morphs.get(node) ?? []) {
      this.models.remove(mesh);
      mesh.geometry.dispose();
    }
    this.morphs.delete(node);
  }

  private placeMorphs(): void {
    for (const node of this.morphs.keys()) this.placeMorph(node);
  }

  private clearModels(): void {
    for (const node of [...this.morphs.keys()]) this.dropMorph(node);
    for (const { mesh } of this.parts) {
      mesh.geometry.dispose();
      mesh.dispose();
    }
    this.models.clear();
    this.parts = [];
    this.instancesByNode.clear();
    this.clearOverlays();
    for (const material of this.materials.values()) material.dispose();
    this.materials.clear();
    for (const pending of this.textures.values()) void pending.then((texture) => texture?.dispose());
    this.textures.clear();
    if (this.grid) {
      this.scene.remove(this.grid);
      this.grid.dispose();
      this.grid = null;
    }
    if (this.markers) {
      this.world.remove(this.markers);
      this.markers.geometry.dispose();
      (this.markers.material as THREE.Material).dispose();
      this.markers = null;
    }
  }

  // ---------------------------------------------------------------- filters

  private applyFilters(): void {
    for (const part of this.parts) this.applyPartFilter(part);
    this.placeMorphs();
  }

  private applyPartFilter(entry: PartMesh): void {
    const state = this.state;
    const scene = this.loaded;
    if (!state || !scene) return;
    const { part } = entry;
    const lodOk = part.lodMask === 0 || (part.lodMask & (1 << state.filters.lod)) !== 0;
    const surface = scene.surfaces[part.materialSlot];
    const reason = surface ? partHiddenReason(surface, part.drawMode) : null;
    const reasonOk = reason === null || state.filters.show[reason];
    entry.mesh.visible = lodOk && reasonOk;
    // Non-surface geometry is drawn as a see-through overlay so it doesn't hide the level.
    if (reason) entry.mesh.material = this.helperMaterial(reason);
  }

  // ---------------------------------------------------------------- materials and textures

  private materialFor(slot: number): THREE.Material {
    const view = this.viewKey();
    const key = `${slot}|${view.W}|${view.Li}|${view.Tx}`;
    let material = this.materials.get(key);
    if (material) return material;

    const surface: SurfaceDTO | undefined = this.loaded?.surfaces[slot];
    const params: THREE.MeshLambertMaterialParameters = {
      color: new THREE.Color().setRGB(...((surface?.baseColor.slice(0, 3) ?? [1, 1, 1]) as [number, number, number]), THREE.SRGBColorSpace),
      wireframe: view.W,
      vertexColors: true,
      side: surface?.doubleSided ? THREE.DoubleSide : THREE.FrontSide,
    };
    if (surface?.alpha === 'mask') params.alphaTest = surface.alphaCutoff ?? 0.5;
    if (surface?.alpha === 'blend' || surface?.additive) {
      params.transparent = true;
      params.depthWrite = false;
      params.opacity = surface.opacity;
      if (surface.additive) params.blending = THREE.AdditiveBlending;
    }
    material = view.Li ? new THREE.MeshLambertMaterial(params) : new THREE.MeshBasicMaterial(params);
    this.materials.set(key, material);

    if (view.Tx && surface?.diffuseTextureId != null) {
      const target = material as THREE.MeshLambertMaterial;
      void this.texture(surface.diffuseTextureId).then((texture) => {
        if (!texture) return;
        target.map = texture;
        target.needsUpdate = true;
        this.needsRender = true;
      });
    }
    return material;
  }

  private helperMaterial(reason: string): THREE.Material {
    const key = `helper|${reason}|${this.viewKey().W}`;
    let material = this.materials.get(key);
    if (!material) {
      const colors: Record<string, number> = { collision: 0x40c0ff, bounds: 0xffa030, shadow: 0x606060, placeholder: 0xff40ff, helper: 0x80ff80 };
      material = new THREE.MeshBasicMaterial({
        color: colors[reason] ?? 0xffffff,
        wireframe: true,
        transparent: true,
        opacity: 0.35,
        depthWrite: false,
      });
      this.materials.set(key, material);
    }
    return material;
  }

  private viewKey(): ViewKey {
    const view = this.state?.view;
    return { W: view?.W ?? false, Li: view?.Li ?? true, Tx: view?.Tx ?? true };
  }

  private refreshMaterials(): void {
    const old = [...this.materials.values()];
    this.materials.clear();
    for (const entry of this.parts) entry.mesh.material = this.materialFor(entry.part.materialSlot);
    this.applyFilters();
    for (const material of old) material.dispose();
    this.buildHighlights();
  }

  /** One request per texture id, shared by every material that uses it. */
  private texture(id: number): Promise<THREE.Texture | null> {
    let pending = this.textures.get(id);
    if (!pending) {
      pending = this.loadTexture(id);
      this.textures.set(id, pending);
    }
    return pending;
  }

  private async loadTexture(id: number): Promise<THREE.Texture | null> {
    const scene = this.loaded;
    if (!scene) return null;

    try {
      if (!this.textureInfo) {
        const info = listTextures(scene.id).then((list) => new Map(list.map((t) => [t.id, t])));
        this.textureInfo = info;
        // A failed list isn't kept, so the next texture asks again.
        info.catch(() => {
          if (this.textureInfo === info) this.textureInfo = null;
        });
      }
      const info = (await this.textureInfo).get(id);
      if (!info || levelFor(info, MAX_TEXTURE_EDGE) < 0) return null;
      const texture = await fetchGameTexture(scene.id, info, { maxEdge: MAX_TEXTURE_EDGE });
      if (this.loaded !== scene) {
        texture.dispose();
        return null;
      }
      return texture;
    } catch (err) {
      if (this.loaded !== scene) return null;
      // Forget the failure so a later material rebuild asks again.
      this.textures.delete(id);
      if (!this.textureFailureReported) {
        this.textureFailureReported = true;
        this.callbacks.onMessage(`Some textures couldn't be loaded, so their models are drawn untextured: ${err instanceof Error ? err.message : String(err)}`);
      }
      return null;
    }
  }

  // ---------------------------------------------------------------- overlays

  private buildGrid(scene: LoadedScene): void {
    const bounds = positionBounds(scene.transforms, meshNodeIndices(scene.graph));
    if (!bounds) return;
    const extent = Math.max(bounds.max[0] - bounds.min[0], bounds.max[2] - bounds.min[2], 100);
    const step = 10 ** Math.ceil(Math.log10(extent / 50));
    const size = Math.ceil(extent / step / 2) * 2 * step + 2 * step;
    this.grid = new THREE.GridHelper(size, size / step, 0x555555, 0x333333);
    this.grid.position.set((bounds.min[0] + bounds.max[0]) / 2, bounds.min[1], -(bounds.min[2] + bounds.max[2]) / 2);
    this.grid.visible = this.state?.view.G ?? true;
    this.scene.add(this.grid);
  }

  /** A dot for every node that has no model: lights, cameras, markers and plain groups. */
  private buildMarkers(): void {
    if (this.markers) {
      this.world.remove(this.markers);
      this.markers.geometry.dispose();
      (this.markers.material as THREE.Material).dispose();
      this.markers = null;
    }
    const scene = this.loaded;
    if (!scene || !this.state?.view.P) return;
    const positions: number[] = [];
    const colors: number[] = [];
    const palette = { light: [1, 0.9, 0.3], camera: [0.3, 0.9, 1], room: [0.6, 0.6, 1], group: [0.6, 0.6, 0.6], other: [0.9, 0.5, 0.9], mesh: [1, 1, 1] };
    for (const node of scene.graph.nodes) {
      if (node.meshRoot || node.kind === 'group' || node.kind === 'room') continue;
      const o = node.index * TRANSFORM;
      positions.push(scene.transforms[o + 9]!, scene.transforms[o + 10]!, scene.transforms[o + 11]!);
      colors.push(...palette[node.kind]);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    this.markers = new THREE.Points(geometry, new THREE.PointsMaterial({ size: 6, sizeAttenuation: false, vertexColors: true }));
    this.world.add(this.markers);
  }

  private clearOverlays(): void {
    for (const child of [...this.overlays.children]) {
      this.overlays.remove(child);
      if (child instanceof THREE.LineSegments) {
        child.geometry.dispose();
        (child.material as THREE.Material).dispose();
      }
    }
  }

  /** A box around each selected node's models, or a small cross where it has none. */
  private buildHighlights(): void {
    this.clearOverlays();
    const scene = this.loaded;
    const state = this.state;
    if (!scene || !state) return;
    const m = new THREE.Matrix4();
    if (state.sel.length > MAX_HIGHLIGHTS) {
      this.callbacks.onMessage(`Outlining the first ${MAX_HIGHLIGHTS} of ${state.sel.length} selected objects`);
    }
    for (const index of state.sel.slice(0, MAX_HIGHLIGHTS)) {
      nodeMatrix(scene.transforms, index, m);
      const entries = this.instancesByNode.get(index);
      if (entries?.length) {
        const box = new THREE.Box3();
        for (const { mesh } of entries) {
          if (mesh.visible && mesh.geometry.boundingBox) box.union(mesh.geometry.boundingBox);
        }
        if (box.isEmpty()) continue;
        // Box3Helper would place itself from the box and drop the node transform, so build the edges here.
        const size = box.getSize(new THREE.Vector3());
        const edges = new THREE.EdgesGeometry(new THREE.BoxGeometry(size.x, size.y, size.z));
        edges.translate(...box.getCenter(new THREE.Vector3()).toArray());
        const outline = new THREE.LineSegments(edges, new THREE.LineBasicMaterial({ color: 0xffe040, depthTest: false }));
        outline.renderOrder = 1;
        outline.matrixAutoUpdate = false;
        outline.matrix.copy(m);
        this.overlays.add(outline);
      } else {
        const size = Math.max(10, state.cam.dist * 0.01);
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute(
          'position',
          new THREE.Float32BufferAttribute([-size, 0, 0, size, 0, 0, 0, -size, 0, 0, size, 0, 0, 0, -size, 0, 0, size], 3),
        );
        const cross = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color: 0xffe040, depthTest: false }));
        cross.matrixAutoUpdate = false;
        cross.matrix.copy(m);
        this.overlays.add(cross);
      }
    }
  }

  /** The room boxes and the navmesh, each fetched once per scene the first time it is shown. */
  private buildLevelOverlays(): void {
    const generation = ++this.levelOverlayGeneration;
    for (const child of [...this.levelOverlays.children]) {
      this.levelOverlays.remove(child);
      if (child instanceof THREE.Mesh || child instanceof THREE.LineSegments) {
        child.geometry.dispose();
        (child.material as THREE.Material).dispose();
      }
    }
    const scene = this.loaded;
    const state = this.state;
    if (!scene || !state) return;
    const current = () => generation === this.levelOverlayGeneration && this.loaded === scene;
    const failed = (what: string) => (err: unknown) => {
      if (current()) this.callbacks.onMessage(`The ${what} couldn't be read: ${err instanceof Error ? err.message : String(err)}`);
    };

    if (state.view.Rm) {
      if (this.roomBoxes?.scene !== scene.id) this.roomBoxes = { scene: scene.id, data: getRoomBoxes(scene.id) };
      this.roomBoxes.data.then((rooms) => {
        if (!current()) return;
        if (!rooms.boxes.length) this.callbacks.onMessage('This scene has no room boxes');
        const positions: number[] = [];
        for (const box of rooms.boxes) for (const k of BOX_EDGES) positions.push(box[k * 3]!, box[k * 3 + 1]!, box[k * 3 + 2]!);
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
        this.levelOverlays.add(new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color: ROOM_COLOR, transparent: true, opacity: 0.7 })));
        this.needsRender = true;
      }, failed('room boxes'));
    }

    if (state.view.Nv) {
      if (this.navmesh?.scene !== scene.id) this.navmesh = { scene: scene.id, data: getNavmesh(scene.id) };
      this.navmesh.data.then((nav) => {
        if (!current()) return;
        if (!nav.triangles.length) this.callbacks.onMessage('This scene has no navigation mesh');
        this.levelOverlays.add(...navmeshObjects(nav));
        this.needsRender = true;
      }, failed('navigation mesh'));
    }
  }

  private clearSkeletons(): void {
    this.skeletonLines.clear();
    for (const child of [...this.skeletons.children]) {
      this.skeletons.remove(child);
      if (child instanceof THREE.LineSegments) {
        child.geometry.dispose();
        (child.material as THREE.Material).dispose();
      }
    }
  }

  /** Bones for the selected characters, or for every character with the Bn flag. */
  private buildSkeletons(): void {
    const generation = ++this.skeletonGeneration;
    this.clearSkeletons();
    const scene = this.loaded;
    const state = this.state;
    if (!scene || !state) return;

    const skinned = (index: number) => {
      const node = scene.graph.nodes[index];
      return !!node?.meshRoot && (scene.roots[node.meshRoot]?.bones ?? 0) > 0 && !this.hiddenNodes[index];
    };
    const skinnedNodes = (state.view.Bn ? scene.graph.nodes.map((n) => n.index) : state.sel).filter(skinned);
    if (skinnedNodes.length > MAX_SKELETONS) {
      this.callbacks.onMessage(`Drawing the skeletons of the first ${MAX_SKELETONS} of ${skinnedNodes.length} characters`);
    }
    const wanted = skinnedNodes.slice(0, MAX_SKELETONS);

    for (const index of wanted) {
      const root = scene.graph.nodes[index]!.meshRoot;
      void skeletonFor(scene.id, root).then((skeleton) => {
        if (!skeleton || generation !== this.skeletonGeneration || this.loaded !== scene) return;
        const ends: number[] = [];
        skeleton.bones.forEach((bone, i) => {
          const parent = skeleton.bones[bone.parent];
          // The root bone (GROUND) is the placement origin, not a joint: its links to PELVIS and to
          // camera_bone (in front of the head) would draw as lines through and beside the body.
          if (!parent || parent.parent < 0) return;
          // Deformation helpers, not joints: the twenty FA_* facial bones all hang off HEAD and draw
          // as a fan across the face, and the xtra_*mus_* muscle bones as spurs inside the body.
          if (/^(FA_|xtra_)/.test(bone.name)) return;
          ends.push(bone.parent, i);
        });
        const positions = new Float32Array(ends.length * 3);
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
        const lines = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color: 0x40e0ff, depthTest: false }));
        lines.renderOrder = 2;
        lines.matrixAutoUpdate = false;
        // A posed skeleton leaves its bind pose's bounds.
        lines.frustumCulled = false;
        this.skeletonLines.set(index, { lines, skeleton, ends, positions });
        this.poseSkeleton(index);
        this.skeletons.add(lines);
        this.needsRender = true;
      });
    }
  }

  /**
   * Put a node's drawn bones where they are now: bent by the pose it's playing, or in the bind pose
   * without one, and placed by the transform the node has while playing.
   */
  private poseSkeleton(node: number): void {
    const entry = this.skeletonLines.get(node);
    if (!entry || !this.loaded) return;
    const { lines, skeleton, ends, positions } = entry;
    const skins = this.skinPoses.get(node) ?? null;
    ends.forEach((bone, i) => {
      const g = skeleton.bones[bone]!.global;
      const s = bone * 12;
      // A bone's skinning transform undoes its bind pose, so its bind position lands on the posed one.
      const posed = skins && s + 12 <= skins.length;
      positions[i * 3] = posed ? skins[s]! * g[9]! + skins[s + 1]! * g[10]! + skins[s + 2]! * g[11]! + skins[s + 9]! : g[9]!;
      positions[i * 3 + 1] = posed ? skins[s + 3]! * g[9]! + skins[s + 4]! * g[10]! + skins[s + 5]! * g[11]! + skins[s + 10]! : g[10]!;
      positions[i * 3 + 2] = posed ? skins[s + 6]! * g[9]! + skins[s + 7]! * g[10]! + skins[s + 8]! * g[11]! + skins[s + 11]! : g[11]!;
    });
    lines.geometry.getAttribute('position').needsUpdate = true;
    lines.visible = !this.nodeHidden(node);
    nodeMatrix(this.playback?.world ?? this.loaded.transforms, node, lines.matrix);
    lines.matrixWorldNeedsUpdate = true;
    this.needsRender = true;
  }

  // ---------------------------------------------------------------- camera, fog, size

  private applyCamera(cam: CameraState): void {
    const { eye } = cameraBasis(cam);
    this.camera.position.set(eye.x, eye.y, -eye.z);
    this.camera.near = Math.max(0.5, cam.dist * 0.002);
    this.camera.far = Math.max(cam.dist * 50, 100_000);
    this.camera.updateProjectionMatrix();
    this.camera.lookAt(cam.tx, cam.ty, -cam.tz);
  }

  private applyFog(): void {
    const state = this.state;
    this.scene.fog = state?.view.F ? new THREE.Fog(CLEAR_COLOR, state.cam.dist * 0.5, state.cam.dist * 4) : null;
  }

  private resize(): void {
    const { clientWidth: w, clientHeight: h } = this.host;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.needsRender = true;
  }

  private readonly tick = () => {
    this.frame = requestAnimationFrame(this.tick);
    if (!this.needsRender) return;
    this.needsRender = false;
    const start = performance.now();
    this.renderer.render(this.scene, this.camera);
    this.lastRenderMs = performance.now() - start;
    const info = this.renderer.info.render;
    const visible = this.parts.reduce((n, p) => n + (p.mesh.visible ? 1 : 0), 0);
    this.callbacks.onStats(`${visible} parts · ${info.calls} draws · ${Math.round(info.triangles / 1000)}k tris · ${this.lastRenderMs.toFixed(1)} ms`);
  };

  // ---------------------------------------------------------------- pointer

  private bindPointer(): void {
    const el = this.renderer.domElement;
    el.addEventListener('contextmenu', (e) => e.preventDefault());
    el.addEventListener('pointerdown', (e) => {
      el.setPointerCapture(e.pointerId);
      this.drag = { x: e.clientX, y: e.clientY, button: e.button, shift: e.shiftKey, moved: false };
    });
    el.addEventListener('pointermove', (e) => {
      const drag = this.drag;
      const cam = this.state?.cam;
      if (!drag || !cam) return;
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      drag.moved = true;
      drag.x = e.clientX;
      drag.y = e.clientY;
      const panning = drag.button === 2 || drag.button === 1 || drag.shift;
      this.callbacks.onCamera(panning ? pan(cam, dx, dy) : orbit(cam, dx, dy));
    });
    el.addEventListener('pointerup', (e) => {
      const drag = this.drag;
      this.drag = null;
      if (drag && !drag.moved && drag.button === 0) this.pick(e);
    });
    el.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const cam = this.state?.cam;
        if (cam) this.callbacks.onCamera(zoom(cam, e.deltaY));
      },
      { passive: false },
    );
  }

  private pick(e: PointerEvent): void {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const pointer = new THREE.Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(pointer, this.camera);
    const targets = this.parts.filter((p) => p.mesh.visible).map((p) => p.mesh);
    const byMesh = new Map(this.parts.map((p) => [p.mesh as THREE.Object3D, p]));
    for (const hit of raycaster.intersectObjects(targets, false)) {
      const entry = byMesh.get(hit.object);
      const node = entry && hit.instanceId !== undefined ? entry.nodes[hit.instanceId] : undefined;
      if (node === undefined || this.frozenNodes[node] || this.hiddenNodes[node]) continue;
      this.callbacks.onPick(node, e.ctrlKey || e.metaKey);
      return;
    }
    this.callbacks.onPick(null, false);
  }

  dispose(): void {
    cancelAnimationFrame(this.frame);
    this.load?.cancel();
    this.resizeObserver.disconnect();
    this.clearModels();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}

/**
 * The navmesh as three objects: the walkable polygons, tinted per graph and drawn over the floor;
 * their walls; and the action links, coloured by kind.
 */
function navmeshObjects(nav: NavmeshDTO): THREE.Object3D[] {
  const colors = new Float32Array(nav.triangles.length);
  const color = new THREE.Color();
  nav.triangleGraphs.forEach((graph, t) => {
    color.setHSL((graph * 0.618034) % 1, 0.65, 0.5);
    for (let k = 0; k < 3; k++) colors.set([color.r, color.g, color.b], t * 9 + k * 3);
  });
  const floor = new THREE.BufferGeometry();
  floor.setAttribute('position', new THREE.Float32BufferAttribute(nav.triangles, 3));
  floor.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  const polygons = new THREE.Mesh(
    floor,
    new THREE.MeshBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.4,
      side: THREE.DoubleSide,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
    }),
  );

  const wallGeometry = new THREE.BufferGeometry();
  wallGeometry.setAttribute('position', new THREE.Float32BufferAttribute(nav.walls, 3));
  const walls = new THREE.LineSegments(wallGeometry, new THREE.LineBasicMaterial({ color: 0xd8d8d8, transparent: true, opacity: 0.6 }));

  const positions: number[] = [];
  const linkColors: number[] = [];
  for (const link of nav.links) {
    const to = link.kind === 'door' ? [link.from[0]!, link.from[1]! + DOOR_POST, link.from[2]!] : link.to;
    positions.push(...link.from, ...to);
    color.setHex(LINK_COLORS[link.kind]);
    linkColors.push(color.r, color.g, color.b, color.r, color.g, color.b);
  }
  const linkGeometry = new THREE.BufferGeometry();
  linkGeometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  linkGeometry.setAttribute('color', new THREE.Float32BufferAttribute(linkColors, 3));
  const links = new THREE.LineSegments(linkGeometry, new THREE.LineBasicMaterial({ vertexColors: true, depthTest: false }));
  links.renderOrder = 1;
  return [polygons, walls, links];
}
