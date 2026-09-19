import type { AnimationClipDTO } from '@hbm/protocol';
import { Pose } from '@hbm/sim';
import { getClipQuats, getSkeleton } from '../api/endpoints';
import { useEditor } from '../state/store';

// Play one clip on one object in the viewport: the animation runtime's pose pipeline (clip streams
// → bone records → model space → skinning transforms), for checking clips before characters run
// them. Only bone-rotation streams play; human-state channels need StateFit, not ported yet.

type Listener = (node: number, skins: Float32Array | null) => void;

/** The engine's playback rate: frames advance by speed × 25 a second. */
const FRAMES_PER_SECOND = 25;

interface Preview {
  sceneId: string;
  node: number;
  clip: AnimationClipDTO;
  stream: Uint8Array;
  pose: Pose;
  skins: Float32Array;
  frame: number;
}

let preview: Preview | null = null;
let raf = 0;
let last = 0;
const listeners = new Set<Listener>();

export interface PreviewState {
  node: number;
  clip: number;
}

let state: PreviewState | null = null;
const stateListeners = new Set<(s: PreviewState | null) => void>();

function setState(next: PreviewState | null): void {
  state = next;
  for (const l of stateListeners) l(next);
}

export function previewState(): PreviewState | null {
  return state;
}

export function subscribePreviewState(listener: (s: PreviewState | null) => void): () => void {
  stateListeners.add(listener);
  return () => stateListeners.delete(listener);
}

export function subscribeClipPreview(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit(node: number, skins: Float32Array | null): void {
  for (const l of listeners) l(node, skins);
}

/** Why a clip can't play on a node, or null when it can. */
export function previewProblem(clip: AnimationClipDTO | null, node: number | null): string | null {
  const scene = useEditor.getState().scene;
  if (!scene || !clip) return 'Choose a clip';
  if (node === null) return 'Select one object in the viewport';
  const root = scene.graph.nodes[node]?.meshRoot ?? 0;
  if (!root || !(scene.roots[root]?.bones ?? 0)) return 'The selected object has no skeleton';
  if (!(clip.mask & 0x2)) return 'Only bone-rotation clips play for now; this one is human state only';
  return null;
}

function poseAt(p: Preview): void {
  p.pose.reset();
  p.pose.applyQuats(p.stream, { ...p.clip, quatData: 0 }, p.frame);
  p.pose.modelSpace();
  for (let i = 0; i < p.pose.bones.length; i++) p.pose.skin(i, p.skins, i * 12);
  emit(p.node, p.skins);
}

const tick = (now: number) => {
  raf = requestAnimationFrame(tick);
  const p = preview;
  if (!p) return;
  const seconds = Math.min((now - last) / 1000, 0.1);
  last = now;
  // Looping, as play mode 1 does; the last frame is reached with blend 1 and then wraps.
  const end = Math.max(1, p.clip.frames - 1);
  p.frame = (p.frame + seconds * FRAMES_PER_SECOND) % end;
  poseAt(p);
};

export async function startClipPreview(clip: AnimationClipDTO, node: number, animBoneNames: readonly string[]): Promise<void> {
  const scene = useEditor.getState().scene;
  const problem = previewProblem(clip, node);
  if (!scene || problem) {
    useEditor.getState().status(problem ?? 'Open a scene first');
    return;
  }
  stopClipPreview();
  const root = scene.graph.nodes[node]!.meshRoot;
  try {
    const [skeleton, stream] = await Promise.all([getSkeleton(scene.id, root), getClipQuats(scene.id, clip.index)]);
    if (useEditor.getState().scene?.id !== scene.id) return;
    const pose = new Pose(skeleton.bones, animBoneNames);
    const matched = clip.boneIds.filter((id) => id !== 0x38 && pose.idToPos[id] !== undefined && pose.idToPos[id] !== -1).length;
    preview = { sceneId: scene.id, node, clip, stream, pose, skins: new Float32Array(skeleton.bones.length * 12), frame: 0 };
    setState({ node, clip: clip.index });
    useEditor.getState().status(`Playing ${clip.name} on ${scene.graph.nodes[node]!.name}: ${matched} of ${clip.boneIds.length} bones found on its skeleton`);
    last = performance.now();
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(tick);
  } catch (err) {
    useEditor.getState().status(`The clip couldn't play: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function stopClipPreview(): void {
  cancelAnimationFrame(raf);
  if (preview) emit(preview.node, null);
  preview = null;
  if (state) setState(null);
}

// Another scene ends the preview.
useEditor.subscribe((s, prev) => {
  if (s.scene !== prev.scene) stopClipPreview();
});
