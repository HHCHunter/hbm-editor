import type { AnimationClipDTO } from '@hbm/protocol';
import { Pose, STATE_GROUPS, blendOutPoseWeights } from '@hbm/sim';
import { getClipStream, getSkeleton } from '../api/endpoints';
import { useEditor } from '../state/store';

// Play one clip on one object in the viewport: the animation runtime's pose pipeline (clip streams
// → bone records → model space → skinning transforms), for checking clips before characters run
// them. One clip at a time, so a clip that drives only part of the body (an upper-body clip, say)
// leaves the rest in the pose ZHumanState::Reset gives; the game would have another clip there.

type Listener = (node: number, skins: Float32Array | null) => void;

/** The engine's playback rate: frames advance by speed × 25 a second. */
const FRAMES_PER_SECOND = 25;

interface Preview {
  sceneId: string;
  node: number;
  clip: AnimationClipDTO;
  /** The clip's bone-rotation, human-state and facial-pose streams, each starting at byte 0. */
  quats: Uint8Array | null;
  state: Uint8Array | null;
  poses: Uint8Array | null;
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
  if (!(clip.mask & 0x26)) return "This clip carries no bones the editor can play";
  return null;
}

/**
 * The driver's order: the human state fits the body, the clip's own rotations overwrite bones, then
 * the facial poses edit the FA_* bones on top.
 */
function poseAt(p: Preview, seconds: number): void {
  p.pose.reset();
  blendOutPoseWeights(p.pose.poseWeights, seconds);
  if (p.state) p.pose.applyState(p.state, { ...p.clip, stateData: 0 }, p.frame);
  if (p.quats) p.pose.applyQuats(p.quats, { ...p.clip, quatData: 0 }, p.frame);
  if (p.poses) p.pose.applyPose(p.poses, { ...p.clip, poseData: 0 }, p.frame);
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
  poseAt(p, seconds);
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
    const [skeleton, quats, state, poses] = await Promise.all([
      getSkeleton(scene.id, root),
      clip.mask & 0x2 ? getClipStream(scene.id, clip.index, 'quats') : null,
      clip.mask & 0x4 ? getClipStream(scene.id, clip.index, 'state') : null,
      clip.mask & 0x20 ? getClipStream(scene.id, clip.index, 'pose') : null,
    ]);
    if (useEditor.getState().scene?.id !== scene.id) return;
    const pose = new Pose(
      skeleton.bones,
      animBoneNames,
      skeleton.idToIndex ? Uint8Array.from(skeleton.idToIndex) : null,
      skeleton.angelPose ? Float32Array.from(skeleton.angelPose) : null,
      skeleton.poses
        ? {
            count: skeleton.poses.count,
            keys: skeleton.poses.keys.map((flat) =>
              Array.from({ length: flat.length / 8 }, (_, k) => ({
                axis: flat.slice(k * 8, k * 8 + 3) as [number, number, number],
                angle: flat[k * 8 + 3]!,
                trans: flat.slice(k * 8 + 4, k * 8 + 7) as [number, number, number],
                bone: flat[k * 8 + 7]!,
              })),
            ),
            idToPos: Int16Array.from(skeleton.poses.idToPos),
          }
        : null,
    );
    preview = { sceneId: scene.id, node, clip, quats, state, poses, pose, skins: new Float32Array(skeleton.bones.length * 12), frame: 0 };
    setState({ node, clip: clip.index });
    const groups = STATE_GROUPS.filter((g) => clip.states & g.bit);
    const partial = groups.length && groups.length < STATE_GROUPS.length;
    const parts = [
      state && pose.rig ? (partial ? groups.map((g) => g.name).join(', ') : 'body') : null,
      quats ? `${clip.boneIds.filter((id) => id !== 0x38 && pose.idToPos[id] !== -1).length} bones` : null,
    ];
    const rest = partial ? '; the rest of the body stays in its default pose' : '';
    useEditor.getState().status(`Playing ${clip.name} on ${scene.graph.nodes[node]!.name}: ${parts.filter(Boolean).join(' and ') || 'nothing this rig has'}${rest}`);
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
