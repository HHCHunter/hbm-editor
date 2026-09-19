import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { PeImage, findPrimaryVtables } from '@hbm/formats';
import { resolveGameDir } from '@hbm/formats/node';
import { readGoldenTrace } from './goldenTrace';

// Summarises a golden trace's routine dispatches by class: how many routines received each event
// kind, how often, and which commands. For working out what the engine does before porting it.
//
//   pnpm --filter @hbm/sim exec tsx scripts/traceEvents.ts --trace <file.bin> [--class ZVertAnim]

const { values } = parseArgs({ options: { trace: { type: 'string' }, game: { type: 'string' }, class: { type: 'string' } } });
const gameDir = resolveGameDir(values.game ?? process.env.HBM_GAME_DIR);
if (!gameDir || !values.trace) {
  console.error('Usage: traceEvents --trace <file.bin> [--class Name]');
  process.exit(2);
}
const trace = readGoldenTrace(new Uint8Array(await readFile(values.trace)));
const vtables = findPrimaryVtables(new PeImage(new Uint8Array(await readFile(path.join(gameDir, 'HitmanBloodMoney.exe'))))).byVtable;

interface Stats { routines: Set<number>; kinds: Map<number, number>; commands: Map<number, number>; firstFrame: number; }
const byClass = new Map<string, Stats>();
for (const f of trace.frames) {
  for (const e of f.events) {
    const cls = vtables.get(e.vtable) ?? `vt 0x${e.vtable.toString(16)}`;
    let s = byClass.get(cls);
    if (!s) byClass.set(cls, (s = { routines: new Set(), kinds: new Map(), commands: new Map(), firstFrame: f.frame }));
    s.routines.add(e.routine);
    s.kinds.set(e.kind, (s.kinds.get(e.kind) ?? 0) + 1);
    if (e.kind === 0x20) s.commands.set(e.command, (s.commands.get(e.command) ?? 0) + 1);
  }
}
const live = new Map<string, number>();
for (const vt of trace.routineVtables.values()) {
  const cls = vtables.get(vt) ?? `vt 0x${vt.toString(16)}`;
  live.set(cls, (live.get(cls) ?? 0) + 1);
}
const hex = (n: number) => `0x${n.toString(16)}`;
for (const [cls, s] of [...byClass].sort((a, b) => a[0].localeCompare(b[0]))) {
  if (values.class && cls !== values.class) continue;
  const kinds = [...s.kinds].map(([k, n]) => `${hex(k)}×${n}`).join(' ');
  const cmds = [...s.commands].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([c, n]) => `${hex(c)}×${n}`).join(' ');
  console.log(`${cls.padEnd(30)} live ${String(live.get(cls) ?? '?').padStart(4)} dispatched ${String(s.routines.size).padStart(4)}  ${kinds}${cmds ? `  commands ${cmds}` : ''}`);
}
const silent = [...live].filter(([cls]) => !byClass.has(cls)).map(([cls, n]) => `${cls}(${n})`);
console.log(`\nlive but never dispatched: ${silent.join(', ')}`);

// With --class, each routine's dispatches: owner, count per kind, first and last frame.
if (values.class) {
  const names = new Map<number, string>();
  for (const g of trace.snapshot.values()) names.set(g.ref, g.name);
  const perRoutine = new Map<number, { owner: number; kinds: Map<number, number>; first: number; last: number }>();
  for (const f of trace.frames) {
    for (const e of f.events) {
      if (vtables.get(e.vtable) !== values.class) continue;
      let s = perRoutine.get(e.routine);
      if (!s) perRoutine.set(e.routine, (s = { owner: e.ownerRef, kinds: new Map(), first: f.frame, last: f.frame }));
      s.kinds.set(e.kind, (s.kinds.get(e.kind) ?? 0) + 1);
      s.last = f.frame;
    }
  }
  console.log(`\n${values.class} routines:`);
  for (const s of [...perRoutine.values()].sort((a, b) => a.owner - b.owner)) {
    const kinds = [...s.kinds].map(([k, n]) => `${hex(k)}×${n}`).join(' ');
    console.log(`    owner ${s.owner} ${names.get(s.owner) ?? '?'}: ${kinds}, frames ${s.first}..${s.last}`);
  }
}
