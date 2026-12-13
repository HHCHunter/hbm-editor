import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { PeImage, findPrimaryVtables, resolveClassRegistry, resolveSchemas } from '@hbm/formats';
import { nodeCodec, openFileSource, resolveGameDir } from '@hbm/formats/node';
import { SceneArchive, buildSceneGraph } from '@hbm/scene';
import { EVENT, MSG, Simulation } from '../src';
import { buildSimSeed } from '../src/seed/buildSeed';
import { readGoldenTrace } from './goldenTrace';

// Checks prop animation against a golden trace that has one on camera (version 3 captures such as
// m02_matposanim_box03_600f.bin and m02_vertanim_kitchenflames_600f.bin). The engine only runs
// these routines while their geom has a render entry, and the editor has no view of which geoms
// the game draws, so the trace's own 0x806/0x805 messages are replayed into the simulation on the
// frames the engine sent them. Then, frame by frame:
//   - ZMatPosAnim owners' stored matrix and position against the trace's geom records;
//   - ZVertAnim frame numbers against the trace's routine_frame dumps (m_fFrameNr, +0x34).
//
//   pnpm --filter @hbm/sim exec tsx scripts/propCheck.ts --trace <file.bin> --scene M02/M02_main

const { values } = parseArgs({ options: { trace: { type: 'string' }, scene: { type: 'string' }, game: { type: 'string' } } });
const gameDir = resolveGameDir(values.game ?? process.env.HBM_GAME_DIR);
if (!gameDir || !values.trace || !values.scene) {
  console.error('Usage: propCheck --trace <file.bin> --scene M02/M02_main [--game <install>]');
  process.exit(2);
}

const trace = readGoldenTrace(new Uint8Array(await readFile(values.trace)));
const exe = new PeImage(new Uint8Array(await readFile(path.join(gameDir, 'HitmanBloodMoney.exe'))));
const registry = resolveClassRegistry(exe);
const schemas = resolveSchemas(exe);
const vtableClass = findPrimaryVtables(exe).byVtable;
const source = await openFileSource(path.join(gameDir, 'Scenes', `${values.scene}.ZIP`));
const archive = await SceneArchive.open({ source, sceneFileName: `Scenes\\${values.scene.replace(/\//g, '\\')}.ZIP`, codec: nodeCodec });
const [gms, buf, prp, prm] = await Promise.all([archive.gms(), archive.buf(), archive.prp(), archive.prm()]);
const graph = buildSceneGraph({ gms, buf, prp, prm, registry });
const seed = buildSimSeed({ scene: values.scene, graph, gms, buf, prp, prm, registry, schemas });
await source.close();

const nodeOf = new Map<number, number>();
for (const g of gms.geoms) {
  const ref = trace.remap[g.geomNr - 1];
  if (ref) nodeOf.set(ref, g.index);
}

// Loaded with the scene clock at 0, as the engine runs Init.
const sim = new Simulation(seed, { everythingInView: false });

const PROP_CLASSES = new Set(['ZMatPosAnim', 'ZVertAnim']);
const owners = (cls: string) => new Set(sim.nodes.filter((n) => n.routines.some((r) => r.className === cls)).map((n) => n.index));
const matPosOwners = owners('ZMatPosAnim');

// The trace's pose per node, kept current from the snapshot and its change records.
const poseOf = new Map<number, { mat: number[]; pos: number[] }>();
for (const [ref, g] of trace.snapshot) {
  const node = nodeOf.get(ref);
  if (node !== undefined) poseOf.set(node, { mat: g.mat, pos: g.pos });
}
const framesByFrame = new Map<number, { node: number; frameNr: number }[]>();
for (const dump of trace.routineFrames) {
  if (vtableClass.get(dump.vtable) !== 'ZVertAnim') continue;
  const node = nodeOf.get(dump.ownerRef);
  if (node === undefined || dump.bytes.length < 0x38) continue;
  const frameNr = new DataView(dump.bytes.buffer, dump.bytes.byteOffset).getFloat32(0x34, true);
  const list = framesByFrame.get(dump.frame) ?? [];
  list.push({ node, frameNr });
  framesByFrame.set(dump.frame, list);
}

interface Stats {
  frames: number;
  worst: number;
  worstAt: string;
  over: number;
}
const matPos = new Map<number, Stats>();
const vertAnim = new Map<number, Stats>();
const bump = (map: Map<number, Stats>, node: number, err: number, at: string, tolerance: number) => {
  const s = map.get(node) ?? { frames: 0, worst: 0, worstAt: '', over: 0 };
  s.frames++;
  if (err > tolerance) s.over++;
  if (err > s.worst) {
    s.worst = err;
    s.worstAt = at;
  }
  map.set(node, s);
};
let replayed = 0;

for (const f of trace.frames) {
  if (f.skipped) continue;
  sim.clock.paused = f.paused;
  sim.step(f.gameDelta, f.sceneTicks);

  for (const g of f.geoms) {
    const node = nodeOf.get(g.ref);
    if (node !== undefined) poseOf.set(node, { mat: g.mat, pos: g.pos });
  }
  // The frame's routines ran before the geom diff was taken: compare now.
  for (const node of matPosOwners) {
    const want = poseOf.get(node);
    const n = sim.nodes[node]!;
    if (!want || !n.routines.some((r) => r.className === 'ZMatPosAnim' && r.eventLists & EVENT.FRAME)) continue;
    const err = Math.max(...want.mat.map((v, i) => Math.abs(v - n.mat[i]!)), ...want.pos.map((v, i) => Math.abs(v - n.pos[i]!)));
    bump(matPos, node, err, `frame ${f.frame}`, 1e-3);
  }
  for (const { node, frameNr } of framesByFrame.get(f.frame) ?? []) {
    const got = sim.nodes[node]!.vertAnimFrame;
    bump(vertAnim, node, got === null ? Infinity : Math.abs(got - frameNr), `frame ${f.frame}: ${got} vs ${frameNr}`, 1e-5);
  }

  // Render entries gained and lost this frame take effect from the next one.
  for (const e of f.events) {
    if (e.kind !== EVENT.COMMAND || (e.command !== MSG.GAINED_RENDER_ENTRY && e.command !== MSG.LOST_RENDER_ENTRY)) continue;
    if (!PROP_CLASSES.has(vtableClass.get(e.vtable) ?? '')) continue;
    const node = nodeOf.get(e.ownerRef);
    if (node === undefined) continue;
    const target = sim.nodes[node]!;
    for (const r of target.routines) if (PROP_CLASSES.has(r.className ?? '')) r.call(EVENT.COMMAND, null, e.command);
    replayed++;
  }
}

const report = (label: string, map: Map<number, Stats>) => {
  console.log(`${label}: ${map.size} routines compared`);
  for (const [node, s] of [...map].sort((a, b) => b[1].worst - a[1].worst).slice(0, 8)) {
    console.log(`    ${sim.nodes[node]!.name}: ${s.frames} frames, ${s.over} off, worst ${s.worst.toExponential(2)} (${s.worstAt})`);
  }
};
console.log(`${values.scene}: ${trace.frames.length} frames; ${replayed} render-entry messages replayed`);
report('ZMatPosAnim pose (stored matrix and position, largest component difference)', matPos);
report('ZVertAnim frame number', vertAnim);
