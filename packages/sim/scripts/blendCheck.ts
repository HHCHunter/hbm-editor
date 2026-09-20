import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { STATE_FLOATS } from '../src/animation/stateFit';
import { blendHumanState, type StateBlending } from '../src/animation/stateBlend';
import { readGoldenTrace, type TraceAnimStage } from './goldenTrace';

// Replays ZHumanState::Blend over a version-5 golden trace. Stage 5 (state_blend) records every
// argument of the call plus the blending array before and after, so the whole cross-fade is
// checkable from one record: no other observer can reach cur[] or m_StateBlending.
//
//   pnpm --filter @hbm/sim exec tsx scripts/blendCheck.ts --trace <file.bin>

const { values } = parseArgs({ options: { trace: { type: 'string' }, verbose: { type: 'boolean' } } });
if (!values.trace) {
  console.error('Usage: blendCheck --trace <file.bin>');
  process.exit(2);
}
const trace = readGoldenTrace(new Uint8Array(await readFile(values.trace)));
const records = trace.animStages.filter((s) => s.stage === 5);
if (!records.length) {
  console.error('this trace has no stage-5 records; it needs version 5');
  process.exit(1);
}

/** m_State after the driver returned, which is this blend's output. */
const outByFrame = new Map<string, TraceAnimStage>();
for (const s of trace.animStages) if (s.stage === 4) outByFrame.set(`${s.frame}:${s.model}`, s);

const view = (s: TraceAnimStage) => new DataView(s.bytes.buffer, s.bytes.byteOffset, s.bytes.byteLength);
const pairs = (d: DataView, at: number): StateBlending[] =>
  Array.from({ length: 9 }, (_, i) => ({ magic: d.getInt32(at + i * 8, true), time: d.getFloat32(at + i * 8 + 4, true) }));
const state = (d: DataView, at: number) => Float32Array.from({ length: STATE_FLOATS }, (_, i) => d.getFloat32(at + i * 4, true));

let replayed = 0;
let fading = 0;
let bookkeeping = 0;
let bookkeepingOff = 0;
const worst = { quat: 0, float: 0, whereQuat: '', whereFloat: '' };
for (const rec of records) {
  const d = view(rec);
  const callIndex = d.getUint32(0, true);
  const mask = d.getInt32(4, true);
  const dt = d.getFloat32(8, true);
  const before = pairs(d, 16);
  const cur = pairs(d, 88);
  const after = pairs(d, 160);
  const dst = state(d, 232);
  const src = state(d, 648);

  // Only the final blend of a driver call has its output recorded as stage 4.
  const out = callIndex === 0 ? outByFrame.get(`${rec.frame}:${rec.model}`) : undefined;
  blendHumanState(mask, dst, src, before, cur, dt);

  // The bookkeeping output is in the same record, so it is checked on every call.
  for (let g = 0; g < 9; g++) {
    bookkeeping++;
    const got = before[g]!;
    const want = after[g]!;
    if (got.magic !== want.magic || Math.abs(got.time - want.time) > 1e-6) {
      bookkeepingOff++;
      if (values.verbose && bookkeepingOff < 8) {
        console.log(`  frame ${rec.frame} group ${g}: got {${got.magic}, ${got.time}} want {${want.magic}, ${want.time}}`);
      }
    }
    if (mask & (1 << g) && want.time > 0) fading++;
  }

  if (!out) continue;
  const want = state(view(out), 0);
  for (let i = 0; i < 40; i++) {
    const e = Math.abs(dst[i]! - want[i]!);
    if (e > worst.quat) {
      worst.quat = e;
      worst.whereQuat = `frame ${rec.frame} q${Math.floor(i / 4)}[${i % 4}]`;
    }
  }
  for (let i = 40; i < STATE_FLOATS; i++) {
    const e = Math.abs(dst[i]! - want[i]!);
    if (e > worst.float) {
      worst.float = e;
      worst.whereFloat = `frame ${rec.frame} f${i - 40}`;
    }
  }
  replayed++;
}
console.log(`${records.length} blend calls, ${replayed} with a recorded output; ${fading} group-instances mid-fade`);
console.log(`bookkeeping: ${bookkeeping - bookkeepingOff} of ${bookkeeping} group-instances exact`);
console.log(`worst quaternion component error ${worst.quat.toExponential(2)} (${worst.whereQuat})`);
console.log(`worst float error            ${worst.float.toExponential(2)} (${worst.whereFloat})`);
