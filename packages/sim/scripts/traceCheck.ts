import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { PeImage, findPrimaryVtables, resolveClassRegistry, resolveSchemas } from '@hbm/formats';
import { nodeCodec, openFileSource, resolveGameDir } from '@hbm/formats/node';
import { SceneArchive, buildSceneGraph } from '@hbm/scene';
import { CONTROL, EVENT, Routine, Simulation, isSimulated } from '../src';
import { buildSimSeed } from '../src/seed/buildSeed';
import { readGoldenTrace } from './goldenTrace';

// Runs the simulation against a golden trace of the same scene, recorded from the retail engine by
// the recompilation's probes, and reports where they agree.
//
//   pnpm --filter @hbm/sim trace-check --trace <file.bin> --scene M02/M02_main [--game <install>] [--frames N]

const { values } = parseArgs({
  options: { trace: { type: 'string' }, scene: { type: 'string' }, game: { type: 'string' }, frames: { type: 'string' }, 'in-view': { type: 'boolean' } },
});
const gameDir = resolveGameDir(values.game ?? process.env.HBM_GAME_DIR);
if (!gameDir || !values.trace || !values.scene) {
  console.error('Usage: trace-check --trace <file.bin> --scene M02/M02_main [--game <install>] [--frames N]');
  process.exit(2);
}

const trace = readGoldenTrace(new Uint8Array(await readFile(values.trace)));
const exe = new PeImage(new Uint8Array(await readFile(path.join(gameDir, 'HitmanBloodMoney.exe'))));
const registry = resolveClassRegistry(exe);
const schemas = resolveSchemas(exe);
const source = await openFileSource(path.join(gameDir, 'Scenes', `${values.scene}.ZIP`));
const archive = await SceneArchive.open({ source, sceneFileName: `Scenes\\${values.scene.replace(/\//g, '\\')}.ZIP`, codec: nodeCodec });
const [gms, buf, prp, prm] = await Promise.all([archive.gms(), archive.buf(), archive.prp(), archive.prm()]);
const graph = buildSceneGraph({ gms, buf, prp, prm, registry });
const seed = buildSimSeed({ scene: values.scene, graph, gms, buf, prp, prm, registry, schemas });
await source.close();

// Scene node ↔ pool ref, through the load-time remap.
const refOf = new Map<number, number>();
const nodeOf = new Map<number, number>();
for (const g of gms.geoms) {
  const ref = trace.remap[g.refId - 1];
  if (ref) {
    refOf.set(g.index, ref);
    nodeOf.set(ref, g.index);
  }
}

const firstFrame = trace.frames.find((f) => !f.skipped);
// The engine only gives render entries to geoms in the rooms it draws, which the trace doesn't record.
const sim = new Simulation(seed, { startTicks: firstFrame?.sceneTicks ?? 0, everythingInView: values['in-view'] ?? false });

// ---------------------------------------------------------------- 1. state after loading

const BITS = [
  [CONTROL.INACTIVE, 'inactive'],
  [CONTROL.HIDDEN, 'hidden'],
] as const;
console.log(`${values.scene}: ${sim.nodes.length} nodes, ${trace.snapshot.size} in the snapshot, ${trace.frames.length} frames`);
for (const [bit, label] of BITS) {
  let agree = 0;
  const disagree: string[] = [];
  for (const node of sim.nodes) {
    const snap = trace.snapshot.get(refOf.get(node.index) ?? -1);
    if (!snap) continue;
    if ((node.control & bit) === (snap.control & bit)) agree++;
    else disagree.push(`${node.name} (${node.className}) sim ${node.control & bit ? 'set' : 'clear'}; routines ${node.routines.map((r) => r.name).join(',') || '-'}`);
  }
  console.log(`after load, ${label}: ${agree} agree, ${disagree.length} differ`);
  for (const d of disagree.slice(0, 8)) console.log(`    ${d}`);
}

// ---------------------------------------------------------------- 2. frame by frame

// The trace's control word per node, kept current from its change records; compared with the
// simulation's after every frame on the nodes either side ever switched.
const STATE_BITS = CONTROL.INACTIVE | CONTROL.HIDDEN;
const limit = Number(values.frames ?? trace.frames.length);
const traceState = new Map<number, number>();
for (const node of sim.nodes) {
  const snap = trace.snapshot.get(refOf.get(node.index) ?? -1);
  if (snap) traceState.set(node.index, snap.control & STATE_BITS);
}
const loadedState = new Map(traceState);
const simSwitched = new Set<number>();
const traceSwitched = new Set<number>();
/** Frames each node spent in a different state, and its first such frame. */
const mismatch = new Map<number, { frames: number; first: number }>();
/** Frame updates per simulated class and owner node. */
interface Dispatches {
  sim: number;
  trace: number;
}
const dispatch = new Map<string, Map<number, Dispatches>>();
const countDispatch = (cls: string, owner: number, side: keyof Dispatches) => {
  let byOwner = dispatch.get(cls);
  if (!byOwner) dispatch.set(cls, (byOwner = new Map()));
  const d = byOwner.get(owner) ?? { sim: 0, trace: 0 };
  d[side]++;
  byOwner.set(owner, d);
};
const vtableClass = findPrimaryVtables(exe).byVtable;

const originalDoEvent = Routine.prototype.doEvent;
Routine.prototype.doEvent = function (this: Routine, event: number, command: number, data: unknown) {
  if (event === EVENT.FRAME && isSimulated(this.className)) countDispatch(this.className!, this.node.index, 'sim');
  originalDoEvent.call(this, event, command, data);
};

let stepped = 0;
for (const f of trace.frames.slice(0, limit)) {
  if (f.skipped) continue;
  sim.clock.paused = f.paused;
  const changes = sim.step(f.gameDelta, f.sceneTicks);
  stepped++;
  for (const g of f.geoms) {
    const node = nodeOf.get(g.ref);
    if (node === undefined) continue;
    const bits = g.control & STATE_BITS;
    if (bits !== traceState.get(node)) traceSwitched.add(node);
    traceState.set(node, bits);
  }
  for (const i of changes.control) simSwitched.add(i);
  for (const i of new Set([...simSwitched, ...traceSwitched])) {
    const want = traceState.get(i);
    if (want === undefined || (sim.nodes[i]!.control & STATE_BITS) === want) continue;
    const m = mismatch.get(i) ?? { frames: 0, first: f.frame };
    m.frames++;
    mismatch.set(i, m);
  }
  for (const e of f.events) {
    if (e.kind !== EVENT.FRAME) continue;
    const cls = vtableClass.get(e.vtable);
    const owner = nodeOf.get(e.ownerRef);
    if (cls && isSimulated(cls) && owner !== undefined) countDispatch(cls, owner, 'trace');
  }
}

// Only what simulated routines can reach is the simulation's to get right (their owners and the
// subtrees of the geoms they reference); the rest is switched by classes and scripts it doesn't run.
const reachable = new Set<number>();
const reach = (i: number) => {
  if (i < 0 || reachable.has(i)) return;
  reachable.add(i);
  for (const c of sim.nodes[i]?.children ?? []) reach(c.index);
};
for (const node of sim.seed.nodes) {
  for (const r of node.routines) {
    if (!isSimulated(r.className)) continue;
    reachable.add(node.index);
    for (const refs of Object.values(r.refs)) for (const i of refs) reach(i);
  }
}
const underSimulated = (i: number) => reachable.has(i) || simSwitched.has(i);
const name = (i: number) => {
  const n = sim.nodes[i]!;
  return `${n.name} #${i} (under ${n.parent?.name ?? '-'})`;
};
console.log(`\n${stepped} frames stepped`);
const wrong = [...mismatch].filter(([i]) => simSwitched.has(i)).sort((a, b) => b[1].frames - a[1].frames);
const total = wrong.reduce((s, [, m]) => s + m.frames, 0);
console.log(
  `inactive/hidden on the ${simSwitched.size} nodes the simulation switches: ${simSwitched.size - wrong.length} always agree, ` +
    `${wrong.length} differ for ${total} node-frames (${((100 * total) / Math.max(1, simSwitched.size * stepped)).toFixed(1)}%)`,
);
for (const [i, m] of wrong.slice(0, 10)) {
  const cause = traceSwitched.has(i) ? 'both switch' : 'only the simulation switches';
  console.log(`    ${String(m.frames).padStart(4)} frames from ${m.first}: ${name(i)}; ${cause}, loaded ${loadedState.get(i)?.toString(16)}`);
}
// Switched in the engine but not by the simulation, within simulated routines' reach: either the
// simulated routines miss something or a class it doesn't run acts on the same geoms.
const missed = [...traceSwitched].filter((i) => !simSwitched.has(i) && underSimulated(i));
const byParent = new Map<string, number>();
for (const i of missed) {
  const key = sim.nodes[i]!.parent?.name ?? '-';
  byParent.set(key, (byParent.get(key) ?? 0) + 1);
}
console.log(`switched only in the trace, within reach of simulated routines: ${missed.length} nodes; by parent:`);
for (const [parent, n] of [...byParent].sort((a, b) => b[1] - a[1]).slice(0, 8)) console.log(`    ${String(n).padStart(4)} under ${parent}`);

if ([...dispatch.values()].some((byOwner) => [...byOwner.values()].some((d) => d.trace))) {
  console.log('\nframe updates by simulated class: simulation, trace; routines with different counts');
  for (const [cls, byOwner] of [...dispatch].sort((a, b) => a[0].localeCompare(b[0]))) {
    const all = [...byOwner.values()];
    const differ = [...byOwner].filter(([, d]) => d.sim !== d.trace);
    const sum = (side: keyof Dispatches) => all.reduce((s, d) => s + d[side], 0);
    console.log(`    ${cls.padEnd(24)} ${String(sum('sim')).padStart(8)} ${String(sum('trace')).padStart(8)}   ${differ.length} of ${byOwner.size} differ`);
    for (const [owner, d] of differ.slice(0, 6)) console.log(`        ${name(owner)}: ${d.sim} vs ${d.trace}`);
  }
}
