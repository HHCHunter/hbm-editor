import type { AnimationClipDTO, SkeletonDTO } from '@hbm/protocol';
import { BLINK_POSE_NAME, Blink, EngineRandom, NO_POSE_ID, Pose, STATE_GROUPS, type AnimSlot } from '@hbm/sim';
import { getClipStream, getSkeleton } from '../api/endpoints';
import { useEditor } from '../state/store';

// Play one clip on one object in the viewport: the animation runtime's pose pipeline (clip streams
// → bone records → model space → skinning transforms), for checking clips before characters run
// them.
//
// A clip that drives only part of the body needs another clip under it. The engine always has one,
// in a second ActiveAnimation slot; ZHumanState::Reset, which is what an unclaimed group would
// otherwise fall back to, is a calibration pose, not a standing one — its foot IK targets are the
// model origin, so both legs collapse onto one point. So a partial clip is played over a base clip
// from the same collection, in an earlier slot: a clip writes only the channels of the groups it
// claims, so the later slot wins where both do.
//
// Choosing another clip for the same object keeps its pose, so the engine's cross-fades run: the
// new slot gets a new MagicNr, and ZHumanState::Blend and BlendQuats fade toward it over the clip's
// own blend time.

type Listener = (node: number, skins: Float32Array | null) => void;

/** The engine's playback rate: frames advance by speed × 25 a second. */
const FRAMES_PER_SECOND = 25;

/** A clip in an ActiveAnimation slot: its streams, each starting at byte 0, and where it has got to. */
interface Slot {
  clip: AnimationClipDTO;
  quats: Uint8Array | null;
  state: Uint8Array | null;
  poses: Uint8Array | null;
  frame: number;
  /** MagicNr in loop mode: a sequence number shifted up 16, new each time a clip starts. */
  magic: number;
}

interface Preview {
  sceneId: string;
  node: number;
  clip: AnimationClipDTO;
  /** The clip under a partial one, advancing at the same rate. */
  base: Slot | null;
  main: Slot;
  pose: Pose;
  /** An NPC's blink timer, with the pose id of B_Blink and the random stream that spaces blinks. */
  blink: { timer: Blink; id: number; random: EngineRandom } | null;
  skins: Float32Array;
}

/** Every group: what a clip has to claim to stand on its own. */
const ALL_GROUPS = 0x1ff;

/** "anim:Hero/Hero_UB#UB_Punch_Gun" → "Hero". */
const collectionOf = (name: string) => {
  const colon = name.indexOf(':');
  const slash = name.indexOf('/');
  return colon < 0 || slash < colon ? '' : name.slice(colon + 1, slash);
};

/** Names an idle is likely to have, best first. */
const IDLE_NAMES = [/#Stand_Do_Nothing$/i, /#Stand_Relaxed$/i, /#Stand[^#]*$/i, /#Idle[^#]*$/i];

/**
 * The clip to play under `clip`, or null when it drives the whole body and needs none: a full-body
 * clip from the same collection, preferring one that looks like an idle.
 */
export function chooseBaseClip(clip: AnimationClipDTO, clips: readonly AnimationClipDTO[]): AnimationClipDTO | null {
  if (!(clip.mask & 0x4) || (clip.states & ALL_GROUPS) === ALL_GROUPS) return null;
  const collection = collectionOf(clip.name);
  const whole = clips.filter(
    (c) => c.index !== clip.index && c.mask & 0x4 && (c.states & ALL_GROUPS) === ALL_GROUPS && collectionOf(c.name) === collection,
  );
  for (const pattern of IDLE_NAMES) {
    const hit = whole.find((c) => pattern.test(c.name));
    if (hit) return hit;
  }
  return whole[0] ?? null;
}

let preview: Preview | null = null;
let sequence = 0;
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

const animSlot = (s: Slot): AnimSlot => ({
  frame: s.frame,
  blend: s.clip.blendFrames,
  magic: s.magic,
  states: s.clip.states,
  hasPoseOffset: s.clip.hasPoseOffset,
  state: s.state && { anm: s.state, clip: { ...s.clip, stateData: 0 } },
  quats: s.quats && { anm: s.quats, clip: { ...s.clip, quatData: 0 } },
  poses: s.poses && { anm: s.poses, clip: { ...s.clip, poseData: 0 } },
});

/** One frame of the driver, with an NPC's blink as its pose effect. */
function poseAt(p: Preview, seconds: number): void {
  const slots = p.base ? [animSlot(p.base), animSlot(p.main)] : [animSlot(p.main)];
  p.pose.animate(slots, seconds, (faceAnimated) => {
    if (p.blink && p.pose.poses) p.blink.timer.update(p.pose.poseWeights, p.pose.poses.idToPos, p.blink.id, seconds, p.blink.random, faceAnimated);
  });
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
  for (const s of p.base ? [p.base, p.main] : [p.main]) s.frame = (s.frame + seconds * FRAMES_PER_SECOND) % Math.max(1, s.clip.frames - 1);
  poseAt(p, seconds);
};

/** The animation runtime's model for a skeleton the server sent. */
function newPose(skeleton: SkeletonDTO, animBoneNames: readonly string[]): Pose {
  return new Pose(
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
}

export async function startClipPreview(
  clip: AnimationClipDTO,
  node: number,
  animBoneNames: readonly string[],
  clips: readonly AnimationClipDTO[] = [],
  poseNames: readonly string[] = [],
): Promise<void> {
  const scene = useEditor.getState().scene;
  const problem = previewProblem(clip, node);
  if (!scene || problem) {
    useEditor.getState().status(problem ?? 'Open a scene first');
    return;
  }
  // The same object keeps its pose, blink and base clip, so the new clip fades in.
  const kept = preview?.sceneId === scene.id && preview.node === node ? preview : null;
  if (!kept) stopClipPreview();
  const root = scene.graph.nodes[node]!.meshRoot;
  const baseClip = chooseBaseClip(clip, clips);
  try {
    const [skeleton, quats, state, poses, baseState] = await Promise.all([
      kept ? null : getSkeleton(scene.id, root),
      clip.mask & 0x2 ? getClipStream(scene.id, clip.index, 'quats') : null,
      clip.mask & 0x4 ? getClipStream(scene.id, clip.index, 'state') : null,
      clip.mask & 0x20 ? getClipStream(scene.id, clip.index, 'pose') : null,
      baseClip && kept?.base?.clip.index !== baseClip.index ? getClipStream(scene.id, baseClip.index, 'state') : null,
    ]);
    if (useEditor.getState().scene?.id !== scene.id || (kept && preview !== kept)) return;
    const main: Slot = { clip, quats, state, poses, frame: 0, magic: ++sequence << 16 };
    const base: Slot | null = !baseClip
      ? null
      : kept?.base?.clip.index === baseClip.index
        ? kept.base
        : baseState
          ? { clip: baseClip, quats: null, state: baseState, poses: null, frame: 0, magic: ++sequence << 16 }
          : null;
    const pose = kept ? kept.pose : skeleton && newPose(skeleton, animBoneNames);
    if (!pose) return;
    if (kept) Object.assign(kept, { clip, main, base });
    else {
      // Only ZHM3Actor, the NPC class, blinks; nothing derives from it.
      const blinkId = poseNames.indexOf(BLINK_POSE_NAME);
      const blink =
        scene.graph.nodes[node]!.className === 'ZHM3Actor' && pose.poses
          ? { timer: new Blink(), id: blinkId < 0 ? NO_POSE_ID : blinkId, random: new EngineRandom() }
          : null;
      preview = { sceneId: scene.id, node, clip, base, main, pose, blink, skins: new Float32Array(pose.bones.length * 12) };
    }
    setState({ node, clip: clip.index });
    const groups = STATE_GROUPS.filter((g) => clip.states & g.bit);
    const partial = groups.length && groups.length < STATE_GROUPS.length;
    const parts = [
      state && pose.rig ? (partial ? groups.map((g) => g.name).join(', ') : 'body') : null,
      quats ? `${clip.boneIds.filter((id) => id !== 0x38 && pose.idToPos[id] !== -1).length} bones` : null,
    ];
    const rest = !partial
      ? ''
      : base
        ? `, over ${base.clip.name.replace(/^.*#/, '')} for the rest`
        : '; nothing found to play under it, so the rest holds its last pose';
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
