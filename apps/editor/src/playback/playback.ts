import { Simulation, notDrawn, updateWorldTransforms, vertAnimKey, worldTransforms, type SimSeed } from '@hbm/sim';
import { getSimSeed } from '../api/endpoints';
import { useEditor, type PlaybackStatus } from '../state/store';

// Mission playback, for now only the ambient world the simulation ports: press Play and the scene
// runs from its loaded state; Reset goes back to it. The transport is temporary until playback
// gets its own design.

/** What the viewport draws while playing: the simulation's transforms and what the game hides. */
export interface PlaybackView {
  /** 12 floats per node, as LoadedScene.transforms. */
  world: Float32Array;
  /** 1 for nodes the game isn't drawing. */
  notDrawn: Uint8Array;
  /** The vertex-animation key each node shows (see vertAnimKey), NaN for none. */
  vertAnimKeys: Float32Array;
}

type Listener = (view: PlaybackView | null, changed: readonly number[] | null) => void;

/** Longest frame the simulation takes in one step, so a stalled tab doesn't jump ahead. */
const MAX_FRAME_SECONDS = 0.1;
/** One step's worth of time for Step. */
const STEP_SECONDS = 1 / 30;

interface Session {
  sceneId: string;
  sim: Simulation;
  view: PlaybackView;
}

let session: Session | null = null;
let seedFor: { sceneId: string; seed: Promise<SimSeed> } | null = null;
let raf = 0;
let lastTime = 0;
const listeners = new Set<Listener>();

function setStatus(playback: PlaybackStatus, message?: string): void {
  useEditor.getState().update((s) => {
    s.playback = playback;
    if (message) s.statusMsg = message;
  });
}

/** Follow the simulation: called with the view when playback starts and each frame something changes, null on reset. */
export function subscribePlayback(listener: Listener): () => void {
  listeners.add(listener);
  if (session) listener(session.view, null);
  return () => listeners.delete(listener);
}

function emit(view: PlaybackView | null, changed: readonly number[] | null): void {
  for (const listener of listeners) listener(view, changed);
}

function seed(sceneId: string): Promise<SimSeed> {
  if (seedFor?.sceneId !== sceneId) {
    const pending = getSimSeed(sceneId);
    seedFor = { sceneId, seed: pending };
    pending.catch(() => {
      if (seedFor?.seed === pending) seedFor = null;
    });
  }
  return seedFor.seed;
}

/** Start a session on the open scene, or return the running one. */
async function ensureSession(): Promise<Session | null> {
  const scene = useEditor.getState().scene;
  if (!scene) return null;
  if (session?.sceneId === scene.id) return session;
  setStatus('loading', 'Preparing playback…');
  let loaded: SimSeed;
  try {
    loaded = await seed(scene.id);
  } catch (err) {
    setStatus('stopped', `Playback couldn't start: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  // The user may have opened another scene or reset while the seed loaded.
  if (useEditor.getState().scene?.id !== scene.id || useEditor.getState().playback !== 'loading') return null;
  const sim = new Simulation(loaded);
  const vertAnimKeys = new Float32Array(sim.nodes.length).fill(NaN);
  for (const node of sim.nodes) vertAnimKeys[node.index] = vertAnimKey(node) ?? NaN;
  session = { sceneId: scene.id, sim, view: { world: worldTransforms(sim.nodes), notDrawn: notDrawn(sim.nodes), vertAnimKeys } };
  emit(session.view, null);
  return session;
}

/** Advance one engine frame and tell the viewport which nodes changed. */
function advance(s: Session, seconds: number): void {
  const changes = s.sim.step(seconds);
  const changed = new Set(updateWorldTransforms(s.sim.nodes, s.view.world, changes.moved));
  if (changes.control.size || changes.deleted.size) {
    const before = s.view.notDrawn.slice();
    notDrawn(s.sim.nodes, s.view.notDrawn);
    for (let i = 0; i < before.length; i++) if (before[i] !== s.view.notDrawn[i]) changed.add(i);
  }
  for (const i of changes.vertAnim) {
    s.view.vertAnimKeys[i] = vertAnimKey(s.sim.nodes[i]!) ?? NaN;
    changed.add(i);
  }
  if (changed.size) emit(s.view, [...changed]);
}

const tick = (now: number) => {
  raf = requestAnimationFrame(tick);
  const s = session;
  if (!s) return;
  const seconds = Math.min((now - lastTime) / 1000, MAX_FRAME_SECONDS);
  lastTime = now;
  if (seconds > 0) advance(s, seconds);
};

export async function play(): Promise<void> {
  const state = useEditor.getState().playback;
  if (state === 'playing' || state === 'loading') return;
  if (state === 'stopped') setStatus('loading');
  const s = await ensureSession();
  if (!s) return;
  setStatus('playing', 'Playing');
  lastTime = performance.now();
  cancelAnimationFrame(raf);
  raf = requestAnimationFrame(tick);
}

export function pause(): void {
  if (useEditor.getState().playback !== 'playing') return;
  cancelAnimationFrame(raf);
  setStatus('paused', `Paused at ${frameText()}`);
}

/** One frame forward, pausing first. */
export async function step(): Promise<void> {
  pause();
  if (useEditor.getState().playback === 'stopped') setStatus('loading');
  const s = await ensureSession();
  if (!s) return;
  advance(s, STEP_SECONDS);
  setStatus('paused', `Stepped to ${frameText()}`);
}

/** Back to the scene as it loads: the simulation is dropped and the viewport shows the editor's view. */
export function reset(message = 'Playback reset'): void {
  cancelAnimationFrame(raf);
  const had = session || useEditor.getState().playback !== 'stopped';
  session = null;
  emit(null, null);
  if (had) setStatus('stopped', message);
}

function frameText(): string {
  const sim = session?.sim;
  return sim ? `frame ${sim.frame} (${(sim.clock.ticks / 1024).toFixed(2)} s)` : 'the start';
}

// A different scene ends playback of the old one.
useEditor.subscribe((state, prev) => {
  if (state.scene !== prev.scene && (session || state.playback !== 'stopped')) reset('Playback stopped');
});
