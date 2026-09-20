import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { nodeCodec, openFileSource, resolveGameDir } from '@hbm/formats/node';
import { readSkeleton } from '@hbm/formats';
import { SceneArchive } from '@hbm/scene';
import { RECORD } from '../src/animation/pose';
import { blendOutPoseWeights, depackPose, poseRotationAndTranslation } from '../src/animation/facialPose';
import { readGoldenTrace, type TraceAnimStage } from './goldenTrace';

// Checks the facial-pose path against a version-4 golden trace. The FA_* bones are the only ones
// PoseRotationAndTranslation writes, and stage 2 (statefit_out) is recorded before it runs while
// stage 3 (model_space) is recorded after -- but stage 3 is in model space, so the comparison that
// isolates the pose edit is: take the engine's stage-2 locals, apply our pose, compose down the
// tree ourselves, and compare with stage 3. Without the pose the FA_* bones are simply wrong,
// which is what this measures.
//
//   pnpm --filter @hbm/sim exec tsx scripts/poseCheck.ts --trace <file.bin> --scene M02/M02_main --root 16904

const { values } = parseArgs({
  options: {
    trace: { type: 'string' },
    scene: { type: 'string' },
    root: { type: 'string' },
    game: { type: 'string' },
    frames: { type: 'string' },
    /** Zero the weights before each decode, standing in for an infinitely fast BlendOutPoseWeights. */
    reset: { type: 'boolean' },
    /** BlendOutPoseWeights' rate (the float at VA 0x007635A8), applied per frame at 25 fps. */
    decay: { type: 'string' },
  },
});
if (!values.trace || !values.scene || !values.root) {
  console.error('Usage: poseCheck --trace <file.bin> --scene <scene> --root <meshRoot>');
  process.exit(2);
}

const trace = readGoldenTrace(new Uint8Array(await readFile(values.trace)));
const view = (s: TraceAnimStage) => new DataView(s.bytes.buffer, s.bytes.byteOffset, s.bytes.byteLength);

const gameDir = resolveGameDir(values.game ?? process.env.HBM_GAME_DIR);
const source = await openFileSource(path.join(gameDir!, 'Scenes', `${values.scene}.ZIP`));
const archive = await SceneArchive.open({ source, sceneFileName: `Scenes\\${values.scene.replace(/\//g, '\\')}.ZIP`, codec: nodeCodec });
const anm = (await archive.anm())!;
const anmBytes = await archive.memberBytes('anm');
const skeleton = readSkeleton(await archive.prm(), Number(values.root))!;
await source.close();

if (!skeleton.poses) {
  console.error(`root ${values.root} has no pose tables`);
  process.exit(1);
}
const poses = skeleton.poses;
const keyCount = poses.keys.reduce((n, k) => n + k.length, 0);
const bonesTouched = new Set(poses.keys.flat().map((k) => k.bone));
console.log(`${poses.count} poses, ${keyCount} keys, over ${bonesTouched.size} bone indices`);
console.log(`  pose ids mapped to a weight slot: ${[...poses.idToPos].filter((p) => p >= 0).length} of ${poses.idToPos.length}`);
console.log(`  bones they touch: ${[...bonesTouched].sort((a, b) => a - b).map((i) => skeleton.bones[i]?.name ?? `#${i}`).join(' ')}`);

/** Rigs per model, re-read on every stage-0 record (golden-traces.md, record 21). */
interface Rig {
  nb: number;
  indexToId: Uint16Array;
  parent: Uint8Array;
}
const rigOf = new Map<number, Rig>();
const groups = new Map<string, { frame: number; model: number; rig: Rig; stages: Map<number, TraceAnimStage> }>();
for (const s of trace.animStages) {
  if (s.stage === 0) {
    const d = view(s);
    const nb = s.count;
    rigOf.set(s.model, {
      nb,
      indexToId: Uint16Array.from({ length: nb }, (_, i) => d.getUint16(12 + i * 2, true)),
      parent: Uint8Array.from({ length: nb }, (_, i) => s.bytes[12 + nb * 2 + i]!),
    });
    continue;
  }
  const rig = rigOf.get(s.model);
  if (!rig || s.count !== (s.stage === 1 || s.stage === 4 ? 0x1a0 : rig.nb * 0x30)) continue;
  const key = `${s.frame}:${s.model}`;
  const group = groups.get(key) ?? { frame: s.frame, model: s.model, rig, stages: new Map() };
  group.stages.set(s.stage, s);
  groups.set(key, group);
}

/** The clip each model was playing, from the anim_model records. */
const clipAt = new Map<string, { headerIndex: number; frame: number }>();
for (const m of trace.animModels) {
  const slot = m.slots.find((s) => (s.mode & 7) !== 0 && s.headerIndex >= 0);
  if (slot) clipAt.set(`${m.frame}:${m.model}`, { headerIndex: slot.headerIndex, frame: slot.frame });
}

/** Model space from local records, as ModelSpaceBones builds it, in engine storage. */
function modelSpace(local: Float32Array, rig: Rig): Float32Array {
  const out = new Float32Array(rig.nb * RECORD);
  out.set([0, 0, 1, 0, 1, 0, 1, 0, 0], 0);
  for (let i = 1; i < rig.nb; i++) {
    const [x, y, z, w] = [local[i * RECORD]!, local[i * RECORD + 1]!, local[i * RECORD + 2]!, local[i * RECORD + 3]!];
    const m = [
      1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y),
      2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x),
      2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y),
    ];
    const stored = [m[2]!, m[5]!, m[8]!, m[1]!, m[4]!, m[7]!, m[0]!, m[3]!, m[6]!];
    const pos = [local[i * RECORD + 9]!, local[i * RECORD + 10]!, local[i * RECORD + 11]!];
    const p = rig.parent[i]!;
    if (i === 1 || p === 0xff || p >= rig.nb) {
      out.set(stored, i * RECORD);
      out.set(pos, i * RECORD + 9);
      continue;
    }
    const pm = out.subarray(p * RECORD, p * RECORD + 9);
    for (const row of [0, 3, 6]) {
      for (let c = 0; c < 3; c++) out[i * RECORD + row + c] = Math.fround(stored[row]! * pm[6 + c]! + stored[row + 1]! * pm[3 + c]! + stored[row + 2]! * pm[c]!);
    }
    for (let c = 0; c < 3; c++) {
      out[i * RECORD + 9 + c] = Math.fround(pos[0]! * pm[6 + c]! + pos[1]! * pm[3 + c]! + pos[2]! * pm[c]! + out[p * RECORD + 9 + c]!);
    }
  }
  return out;
}

const weights = new Float32Array(poses.count);
let compared = 0;
let noStream = 0;
const worst = { with: 0, without: 0, whereWith: '', bone: -1 };
let checks = 0;
let close = 0;
const perBone = new Map<number, number>();
const offFrames = new Set<number>();
const limit = Number(values.frames ?? 1e9);
for (const { frame, model, rig, stages } of [...groups.values()].sort((a, b) => a.frame - b.frame)) {
  if (compared >= limit) break;
  const outBones = stages.get(2);
  const want = stages.get(3);
  if (!outBones || !want || rig.nb !== skeleton.bones.length) continue;
  const playing = clipAt.get(`${frame}:${model}`);
  if (!playing) continue;
  const clip = anm.clips[playing.headerIndex];
  if (!clip) continue;

  const local = Float32Array.from({ length: rig.nb * RECORD }, (_, i) => view(outBones).getFloat32(i * 4, true));
  const target = Float32Array.from({ length: rig.nb * RECORD }, (_, i) => view(want).getFloat32(i * 4, true));
  const before = modelSpace(local, rig);
  // BlendOutPoseWeights runs before the decode; the trace's frames are 25 fps driver frames.
  if (values.reset) weights.fill(0);
  else blendOutPoseWeights(weights, 1 / 25, values.decay ? Number(values.decay) : undefined);
  if (!depackPose(anmBytes, clip, playing.frame, poses, weights)) {
    noStream++;
    continue;
  }
  poseRotationAndTranslation(poses, weights, local, rig.nb);
  const after = modelSpace(local, rig);

  // Only the bones the pose tables touch; everything else is already checked by stageCheck.
  for (const i of bonesTouched) {
    if (i < 1 || i >= rig.nb) continue;
    const err = (m: Float32Array) => {
      let e = 0;
      for (let k = 0; k < 9; k++) e = Math.max(e, Math.abs(m[i * RECORD + k]! - target[i * RECORD + k]!));
      for (let k = 9; k < 12; k++) e = Math.max(e, Math.abs(m[i * RECORD + k]! - target[i * RECORD + k]!) / 100);
      return e;
    };
    const withPose = err(after);
    worst.without = Math.max(worst.without, err(before));
    checks++;
    if (withPose < 1e-3) close++;
    perBone.set(i, Math.max(perBone.get(i) ?? 0, withPose));
    if (withPose > 1e-3) offFrames.add(frame);
    if (withPose > worst.with) {
      worst.with = withPose;
      worst.whereWith = `frame ${frame} bone ${i} (${skeleton.bones[i]?.name}) id ${rig.indexToId[i]}`;
    }
  }
  compared++;
}
console.log(`\n${compared} frames compared${noStream ? `, ${noStream} skipped (the clip carries no pose stream)` : ''}`);
console.log(`worst FA_* model-space error without the pose: ${worst.without.toExponential(2)} (positions per 100 units)`);
console.log(`worst FA_* model-space error with the pose:    ${worst.with.toExponential(2)} (${worst.whereWith})`);
console.log(`bone/frame comparisons within 1e-3: ${close} of ${checks} (${((close / checks) * 100).toFixed(1)}%), over ${offFrames.size} frames with any miss`);
console.log('worst per bone:');
for (const [i, e] of [...perBone].sort((a, b) => b[1] - a[1]).slice(0, 8)) console.log(`  ${skeleton.bones[i]?.name?.padEnd(22)} ${e.toExponential(2)}`);
