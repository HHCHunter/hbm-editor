import { describe, expect, it } from 'vitest';
import type { PoseTable } from '@hbm/formats';
import { POSE_BLEND_OUT_RATE, blendOutPoseWeights, depackPose, poseRotationAndTranslation } from '../src';
import { RECORD } from '../src/animation/pose';

const round = (xs: ArrayLike<number>, places = 5) => Array.from(xs, (x) => Math.round(x * 10 ** places) / 10 ** places + 0);

/** One pose driving one bone: a turn about Z and a shift along X. */
function table(bone = 2, angle = Math.PI / 8): PoseTable {
  return {
    count: 2,
    keys: [[{ axis: [0, 0, 1], angle, trans: [10, 0, 0], bone }], []],
    idToPos: Int16Array.from([-1, 0, 1]),
  };
}

/** Identity bone records. */
const records = (n = 4) => {
  const r = new Float32Array(n * RECORD);
  for (let i = 0; i < n; i++) r[i * RECORD + 3] = 1;
  return r;
};

describe('BlendOutPoseWeights', () => {
  it('pulls every weight toward zero by dt times the rate, and clamps there', () => {
    const w = Float32Array.from([1, 0.1, 0]);
    blendOutPoseWeights(w, 0.04, 5); // one 25 fps frame at the engine's rate
    expect(round(w)).toEqual([0.8, 0, 0]);
  });

  it('pulls a negative weight up toward zero the same way', () => {
    const w = Float32Array.from([-1, -0.1]);
    blendOutPoseWeights(w, 0.04, 5);
    expect(round(w)).toEqual([-0.8, 0]);
  });

  it('defaults to the rate read out of the retail image', () => {
    expect(POSE_BLEND_OUT_RATE).toBe(5);
    const w = Float32Array.from([1]);
    blendOutPoseWeights(w, 0.2);
    expect(round(w)).toEqual([0]);
  });
});

describe('PoseRotationAndTranslation', () => {
  it('rotates by four times the weight and the angle, and shifts by twice the weight', () => {
    const bones = records();
    const poses = table();
    // A weight of 1/4 turns the bone by 4 · 1/4 · angle = angle.
    poseRotationAndTranslation(poses, Float32Array.from([0.25, 0]), bones, 4);
    const half = Math.PI / 16;
    expect(round(bones.subarray(2 * RECORD, 2 * RECORD + 4))).toEqual(round([0, 0, Math.sin(half), Math.cos(half)]));
    expect(round(bones.subarray(2 * RECORD + 9, 2 * RECORD + 12))).toEqual([5, 0, 0]);
  });

  it('leaves everything alone at weight zero', () => {
    const bones = records();
    poseRotationAndTranslation(table(), new Float32Array(2), bones, 4);
    expect(round(bones)).toEqual(round(records()));
  });

  it('composes poses in table order and skips a bone the rig lacks', () => {
    const bones = records();
    // Two poses on the same bone, each a quarter of the turn: together they make the whole turn.
    const poses: PoseTable = {
      count: 2,
      keys: [table(2).keys[0]!, table(2).keys[0]!],
      idToPos: Int16Array.from([-1, 0, 1]),
    };
    poseRotationAndTranslation(poses, Float32Array.from([0.25, 0.25]), bones, 4);
    const half = Math.PI / 8;
    expect(round(bones.subarray(2 * RECORD, 2 * RECORD + 4))).toEqual(round([0, 0, Math.sin(half), Math.cos(half)]));
    expect(round(bones.subarray(2 * RECORD + 9, 2 * RECORD + 12))).toEqual([10, 0, 0]);

    // A key naming a bone past the end of the rig is dropped, not written out of bounds.
    const short = records(2);
    poseRotationAndTranslation(table(2), Float32Array.from([1, 0]), short, 2);
    expect(round(short)).toEqual(round(records(2)));
  });
});

describe('DePackPose', () => {
  it('refuses a clip with no pose stream', () => {
    const weights = new Float32Array(2);
    const clip = { frames: 10, fps: 25, mask: 0x20, poseData: null };
    expect(depackPose(new Uint8Array(0), clip, 0, table(), weights)).toBe(false);
    expect(depackPose(new Uint8Array(0), { ...clip, mask: 0x4, poseData: 0 }, 0, table(), weights)).toBe(false);
    // Outside the clip, as the engine's assert requires.
    expect(depackPose(new Uint8Array(0), { ...clip, poseData: 0 }, 10, table(), weights)).toBe(false);
  });
});
