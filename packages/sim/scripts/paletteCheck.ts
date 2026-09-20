import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { nodeCodec, openFileSource, resolveGameDir } from '@hbm/formats/node';
import { SceneArchive, meshParts } from '@hbm/scene';

// Compares the skinning palettes we build from the PRM with the ones the engine uploaded, recorded
// as golden-trace record 11 (skin_palette; golden-traces.md). Version 4 appends the sub-mesh's PRM
// descriptor and its copy-bone runs, so each upload names the bone indices one sub-mesh addresses,
// in palette order -- exactly what PrmFile.bonePalette reconstructs. The descriptor handle joins to
// our part's object index.
//
//   pnpm --filter @hbm/sim exec tsx scripts/paletteCheck.ts --trace <file.bin> --scene M02/M02_main --root 16904

const { values } = parseArgs({
  options: { trace: { type: 'string' }, game: { type: 'string' }, scene: { type: 'string' }, root: { type: 'string' }, verbose: { type: 'boolean' } },
});
if (!values.trace || !values.scene || !values.root) {
  console.error('Usage: paletteCheck --trace <file.bin> --scene <scene> --root <meshRoot>');
  process.exit(2);
}

const bytes = new Uint8Array(await readFile(values.trace));
const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
if (String.fromCharCode(...bytes.subarray(0, 8)) !== 'HBMTRACE') throw new Error('not a golden trace');
const version = v.getUint32(8, true);
if (version < 4) throw new Error(`trace version ${version} has no sub-mesh tail on record 11; version 4 is needed`);

/** Bone indices per sub-mesh descriptor, as the engine uploaded them. */
const uploads = new Map<number, number[]>();
let records = 0;
let at = v.getUint32(12, true);
while (at + 8 <= bytes.length) {
  const type = v.getUint16(at, true);
  const len = v.getUint32(at + 4, true);
  const p = at + 8;
  if (p + len > bytes.length) break; // a truncated final record
  if (type === 11) {
    records++;
    let q = p + 28 + v.getUint32(p + 24, true) * 4;
    const meshDesc = v.getUint32(q, true);
    const runCount = v.getUint32(q + 4, true);
    q += 8;
    const bones: number[] = [];
    // A run copies wordCount floats from source + firstWord*4, and the palette holds 12 per bone.
    for (let i = 0; i < runCount; i++) {
      const wordCount = v.getUint32(q + i * 8, true);
      const firstWord = v.getUint32(q + i * 8 + 4, true);
      for (let k = 0; k < wordCount / 12; k++) bones.push(firstWord / 12 + k);
    }
    uploads.set(meshDesc, bones);
  }
  at = p + len;
}
console.log(`${records} palette uploads, ${uploads.size} distinct sub-meshes`);

const gameDir = resolveGameDir(values.game ?? process.env.HBM_GAME_DIR);
const source = await openFileSource(path.join(gameDir!, 'Scenes', `${values.scene}.ZIP`));
const archive = await SceneArchive.open({
  source,
  sceneFileName: `Scenes\\${values.scene.replace(/\//g, '\\')}.ZIP`,
  codec: nodeCodec,
});
const parts = meshParts(await archive.prm(), await archive.mat(), Number(values.root));
await source.close();

let checked = 0;
let wrong = 0;
const missing: number[] = [];
for (const part of parts) {
  if (!part.palette.length) continue;
  const engine = uploads.get(part.object);
  if (!engine) {
    missing.push(part.object);
    continue;
  }
  checked++;
  const ours = part.palette.join(',');
  if (ours !== engine.join(',')) {
    wrong++;
    console.log(`object ${part.object} differs:\n  ours   ${ours}\n  engine ${engine.join(',')}`);
  } else if (values.verbose) {
    console.log(`object ${part.object}: ${part.palette.length} bones match`);
  }
}
console.log(`\nroot ${values.root}: ${checked} sub-mesh palettes compared, ${wrong} differing`);
if (missing.length) console.log(`  ${missing.length} of our skinned parts were never uploaded in this trace (not drawn): ${missing.join(' ')}`);
process.exit(wrong ? 1 : 0);
