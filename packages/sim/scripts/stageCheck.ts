import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { nodeCodec, openFileSource, resolveGameDir } from '@hbm/formats/node';
import { SceneArchive } from '@hbm/scene';
import { RECORD, quatToMatrix } from '../src/animation/pose';
import { depackState, resetHumanState } from '../src/animation/humanState';
import { STATE_FLOATS, stateFit, type StateFitRig } from '../src/animation/stateFit';
import { readGoldenTrace, type TraceAnimStage } from './goldenTrace';

// Checks the character animation stages against a golden trace recorded with HBM_TRACE_ANIM_STAGES
// (version 4, for example m02_skin_hitman_stages_620f.bin). Each frame the trace holds the rig, the
// human state going into StateFit, the local bones it produced, and the model-space bones. So each
// stage is checked on the engine's own inputs:
//   StateFit:        state (stage 1) → local bones, against stage 2
//   ModelSpaceBones: local bones (stage 2) → model space, against stage 3
//   LookAt and Bank: what they changed, stage 1 against stage 4 (AnimateState's output)
//
//   pnpm --filter @hbm/sim exec tsx scripts/stageCheck.ts --trace <file.bin> [--frames 200]

const { values } = parseArgs({
  options: { trace: { type: 'string' }, frames: { type: 'string' }, verbose: { type: 'boolean' }, scene: { type: 'string' }, game: { type: 'string' } },
});
if (!values.trace) {
  console.error('Usage: stageCheck --trace <file.bin> [--frames N]');
  process.exit(2);
}
const trace = readGoldenTrace(new Uint8Array(await readFile(values.trace)));
const view = (s: TraceAnimStage) => new DataView(s.bytes.buffer, s.bytes.byteOffset, s.bytes.byteLength);

interface Rig {
  nb: number;
  indexToId: Uint16Array;
  parent: Uint8Array;
  fit: StateFitRig;
}

/**
 * A rig record (stage 0). The producer re-emits one whenever a model's rig changes -- an LOD change
 * frees a 99-bone Model and allocates a 29-bone one at the same address -- so the rig has to be
 * tracked per model as the records go by, not read once (golden-traces.md, record 21).
 */
function readRig(record: TraceAnimStage): Rig {
  const nb = record.count;
  const d = view(record);
  const present = d.getUint32(8, true);
  if ((present & 7) !== 7) console.log(`note: a rig record is missing tables (present bits ${present.toString(2)})`);
  let at = 12;
  const indexToId = Uint16Array.from({ length: nb }, (_, i) => d.getUint16(at + i * 2, true));
  at += nb * 2;
  const parent = Uint8Array.from({ length: nb }, (_, i) => record.bytes[at + i]!);
  at += nb;
  const angelPose = Float32Array.from({ length: nb * 7 }, (_, i) => d.getFloat32(at + i * 4, true));
  const idToIndex = new Uint8Array(256).fill(0xff);
  indexToId.forEach((id, index) => {
    if (id < 256) idToIndex[id] = index;
  });
  return {
    nb,
    indexToId,
    parent,
    fit: { boneCount: nb, idToIndex, angelPose, armScale: d.getFloat32(0, true), hipScale: d.getFloat32(4, true) },
  };
}

/** The bytes a stage body must have for a rig, so a stale rig is dropped rather than misread. */
const stageBytes = (stage: number, rig: Rig) => (stage === 1 || stage === 4 ? 0x1a0 : rig.nb * 0x30);

/** Stage bodies by frame and model, each with the rig that was current when they were written. */
const groups = new Map<string, { frame: number; rig: Rig; stages: Map<number, TraceAnimStage> }>();
const rigOf = new Map<number, Rig>();
const rigsSeen = new Map<number, Set<number>>();
let dropped = 0;
for (const s of trace.animStages) {
  if (s.stage === 0) {
    rigOf.set(s.model, readRig(s));
    const seen = rigsSeen.get(s.model) ?? new Set();
    seen.add(s.count);
    rigsSeen.set(s.model, seen);
    continue;
  }
  const rig = rigOf.get(s.model);
  if (!rig) continue;
  if (s.count !== stageBytes(s.stage, rig)) {
    dropped++;
    continue;
  }
  const key = `${s.frame}:${s.model}`;
  const group = groups.get(key) ?? { frame: s.frame, rig, stages: new Map() };
  group.stages.set(s.stage, s);
  groups.set(key, group);
}
const rigSummary = [...rigsSeen].map(([model, counts]) => `0x${model.toString(16)}: ${[...counts].join('/')} bones`).join(', ');
console.log(`rigs: ${rigSummary}`);
if (dropped) console.log(`dropped ${dropped} stage records whose size didn't match their model's current rig`);

interface Worst {
  value: number;
  where: string;
}
const worstQuat: Worst = { value: 0, where: '' };
const worstPos: Worst = { value: 0, where: '' };
const worstModel: Worst = { value: 0, where: '' };
const bump = (w: Worst, value: number, where: string) => {
  if (value > w.value) {
    w.value = value;
    w.where = where;
  }
};
let fitFrames = 0;
let modelFrames = 0;
let reported = 0;
/** Bones whose model-space transform differs, by EBoneID: these are what AnimateQuats rewrote. */
const modelOff = new Map<number, number>();
const limit = Number(values.frames ?? 1e9);
for (const { frame, rig, stages } of [...groups.values()].sort((a, b) => a.frame - b.frame)) {
  if (fitFrames >= limit) break;
  const { nb, indexToId, parent } = rig;
  const boneName = (i: number) => `bone ${i} (id ${indexToId[i]})`;
  const inState = stages.get(1);
  const outBones = stages.get(2);
  const modelSpace = stages.get(3);

  if (inState && outBones) {
    const state = Float32Array.from({ length: 104 }, (_, i) => view(inState).getFloat32(i * 4, true));
    const want = Float32Array.from({ length: nb * RECORD }, (_, i) => view(outBones).getFloat32(i * 4, true));
    // Bones StateFit doesn't write keep what the driver left there, so start from the engine's own
    // output and compare the ones it computes.
    const bones = Float32Array.from(want);
    stateFit(rig.fit, bones, state);
    if (values.verbose) {
      for (let i = 0; i < nb; i++) {
        const off = i * RECORD;
        const bad = [0, 1, 2, 3].some((k) => Math.abs(bones[off + k]! - want[off + k]!) > 1e-3);
        if (!bad || reported++ > 6) continue;
        const got = Array.from(bones.subarray(off, off + 4)).map((x) => x.toFixed(4));
        const exp = Array.from(want.subarray(off, off + 4)).map((x) => x.toFixed(4));
        console.log(`  frame ${frame} ${boneName(i)}: got ${got.join(',')} want ${exp.join(',')}`);
        console.log(`    state floats: ${Array.from(state.subarray(40, 64)).map((x) => x.toFixed(3)).join(' ')}`);
      }
    }
    for (let i = 0; i < nb; i++) {
      for (let k = 0; k < 4; k++) bump(worstQuat, Math.abs(bones[i * RECORD + k]! - want[i * RECORD + k]!), `frame ${frame} ${boneName(i)} q${k}`);
      for (let k = 9; k < 12; k++) {
        bump(worstPos, Math.abs(bones[i * RECORD + k]! - want[i * RECORD + k]!), `frame ${frame} ${boneName(i)} p${k - 9}`);
      }
    }
    fitFrames++;
  }

  if (outBones && modelSpace) {
    const local = Float32Array.from({ length: nb * RECORD }, (_, i) => view(outBones).getFloat32(i * 4, true));
    const want = Float32Array.from({ length: nb * RECORD }, (_, i) => view(modelSpace).getFloat32(i * 4, true));
    // ModelSpaceBones: bone 0 identity, the pelvis as it is, the rest composed down the tree.
    const got = new Float32Array(nb * RECORD);
    got.set([0, 0, 1, 0, 1, 0, 1, 0, 0], 0);
    for (let i = 1; i < nb; i++) {
      const q = local.subarray(i * RECORD, i * RECORD + 4);
      const mat = quatToMatrix(q);
      const stored = [mat[2]!, mat[5]!, mat[8]!, mat[1]!, mat[4]!, mat[7]!, mat[0]!, mat[3]!, mat[6]!];
      const pos = [local[i * RECORD + 9]!, local[i * RECORD + 10]!, local[i * RECORD + 11]!];
      const p = parent[i]!;
      if (i === 1 || p === 0xff || p >= nb) {
        got.set(stored, i * RECORD);
        got.set(pos, i * RECORD + 9);
        continue;
      }
      const pm = got.subarray(p * RECORD, p * RECORD + 9);
      const out = new Array<number>(9);
      for (const row of [0, 3, 6]) {
        for (let c = 0; c < 3; c++) {
          out[row + c] = Math.fround(stored[row]! * pm[6 + c]! + stored[row + 1]! * pm[3 + c]! + stored[row + 2]! * pm[c]!);
        }
      }
      got.set(out, i * RECORD);
      for (let c = 0; c < 3; c++) {
        got[i * RECORD + 9 + c] = Math.fround(pos[0]! * pm[6 + c]! + pos[1]! * pm[3 + c]! + pos[2]! * pm[c]! + got[p * RECORD + 9 + c]!);
      }
    }
    for (let i = 1; i < nb; i++) {
      let worst = 0;
      for (let k = 0; k < 9; k++) worst = Math.max(worst, Math.abs(got[i * RECORD + k]! - want[i * RECORD + k]!));
      for (let k = 9; k < 12; k++) worst = Math.max(worst, Math.abs(got[i * RECORD + k]! - want[i * RECORD + k]!) / 100);
      bump(worstModel, worst, `frame ${frame} ${boneName(i)}`);
      if (worst > 1e-3) modelOff.set(indexToId[i]!, (modelOff.get(indexToId[i]!) ?? 0) + 1);
    }
    modelFrames++;
  }
}

// LookAt and Bank edit the state between AnimateState (stage 4) and StateFit (stage 1), and only on
// rigs of more than 70 bones. In the M02 captures only q2 and q3 (neck and head) move.
{
  const moved = new Map<string, number>();
  let differing = 0;
  let checked = 0;
  for (const group of groups.values()) {
    const before = group.stages.get(4);
    const after = group.stages.get(1);
    if (!before || !after) continue;
    checked++;
    let any = false;
    for (let i = 0; i < STATE_FLOATS; i++) {
      if (Math.abs(view(before).getFloat32(i * 4, true) - view(after).getFloat32(i * 4, true)) <= 1e-6) continue;
      const channel = i < 40 ? `q${i >> 2}` : `f${i - 40}`;
      moved.set(channel, (moved.get(channel) ?? 0) + 1);
      any = true;
    }
    if (any) differing++;
  }
  if (checked) {
    console.log(`LookAt/Bank: ${differing} of ${checked} model-frames changed the state; channels: ${[...moved].map(([c, n]) => `${c}×${n}`).join(' ') || 'none'}`);
  }
}

// With the scene, also decode the clip the trace says was playing and compare that with the state
// AnimateState produced (stage 4), which LookAt and Bank haven't touched yet; they agree once the
// cross-fade from the previous clip has ended. Without stage 4, stage 1 stands in.
if (values.scene) {
  const gameDir = resolveGameDir(values.game ?? process.env.HBM_GAME_DIR);
  const source = await openFileSource(path.join(gameDir!, 'Scenes', `${values.scene}.ZIP`));
  const archive = await SceneArchive.open({
    source,
    sceneFileName: `Scenes\\${values.scene.replace(/\//g, '\\')}.ZIP`,
    codec: nodeCodec,
  });
  const anm = (await archive.anm())!;
  const anmBytes = await archive.memberBytes('anm');
  await source.close();

  let compared = 0;
  let close = 0;
  // One state across the whole trace, as the engine keeps m_State: a clip writes only the channels
  // its groups claim, so the rest carry over from the previous frame or from Reset's standing pose.
  const state = resetHumanState();
  const worstState: Worst = { value: 0, where: '' };
  const worstSteady: Worst = { value: 0, where: '' };
  const byName = new Map<string, number>();
  for (const model of trace.animModels) {
    // The trace holds every drawn character, so only the models the stages were recorded for.
    const group = groups.get(`${model.frame}:${model.model}`);
    const want = group?.stages.get(4) ?? group?.stages.get(1);
    if (!group || !want || model.slots.length === 0) continue;
    // The one playing slot: a play mode other than "stop".
    const slot = model.slots.find((s) => (s.mode & 7) !== 0 && s.headerIndex >= 0);
    if (!slot) continue;
    const clip = anm.clips[slot.headerIndex];
    if (!clip) continue;
    byName.set(clip.name, (byName.get(clip.name) ?? 0) + 1);
    if (!depackState(anmBytes, clip, slot.frame, state, group.rig.nb)) continue;
    const engine = Float32Array.from({ length: STATE_FLOATS }, (_, i) => view(want).getFloat32(i * 4, true));
    let frameWorst = 0;
    for (let i = 0; i < STATE_FLOATS; i++) frameWorst = Math.max(frameWorst, Math.abs(state[i]! - engine[i]!) / Math.max(1, Math.abs(engine[i]!)));
    bump(worstState, frameWorst, `frame ${model.frame} ${clip.name} at ${slot.frame.toFixed(2)}`);
    // 90..259 is the trace's clean window: one clip, its cross-fade from the previous one over.
    if (model.frame >= 90 && model.frame <= 259) bump(worstSteady, frameWorst, `frame ${model.frame} at ${slot.frame.toFixed(2)}`);
    if (frameWorst < 1e-3) close++;
    compared++;
  }
  console.log(`\nDePackState against the engine's AnimateState output: ${compared} frames, ${close} within 1e-3`);
  console.log(`  worst relative difference ${worstState.value.toExponential(2)} (${worstState.where}); the engine cross-fades between clips, which this doesn't`);
  console.log(`  over the single-clip window (frames 90..259): ${worstSteady.value.toExponential(2)} (${worstSteady.where})`);
  console.log(`  clips seen: ${[...byName].map(([n, c]) => `${n.replace(/^anim:/, '')}×${c}`).join(', ')}`);
}

console.log(`StateFit: ${fitFrames} frames; worst quaternion difference ${worstQuat.value.toExponential(2)} (${worstQuat.where})`);
console.log(`          worst position difference ${worstPos.value.toExponential(2)} (${worstPos.where})`);
console.log(`ModelSpaceBones: ${modelFrames} frames; worst difference ${worstModel.value.toExponential(2)} (positions per 100 units) (${worstModel.where})`);
// Stage 3 is taken after AnimateQuats and BlendQuats, which this check doesn't run, so bones the
// clip's quaternion stream drives are expected to differ.
console.log(`  bones differing by more than 1e-3, by id: ${[...modelOff].sort((a, b) => a[0] - b[0]).map(([id, n]) => `${id}×${n}`).join(' ') || 'none'}`);
