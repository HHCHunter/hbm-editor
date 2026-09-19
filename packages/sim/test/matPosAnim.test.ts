import { describe, expect, it } from 'vitest';
import type { MatPosKeys } from '@hbm/formats';
import { RunMatPosAnim } from '../src';
import { RAW_IDENTITY, quatToRaw, rowsMul, rowsTMul, slerp, vmmul, vmtmul } from '../src/rawMath';

const round = (xs: number[]) => xs.map((x) => Math.round(x * 1000) / 1000 + 0);

/** Five samples over frames 0..4: positions keyed at 0 and 4, rotations at 0 and 4 (a quarter turn about Y). */
function keys(): MatPosKeys {
  const s = Math.SQRT1_2;
  return {
    samples: 5,
    first: 0,
    last: 4,
    step: 1,
    positionKeyOfSample: [0, 0, 0, 0, 1],
    positionSampleOfKey: [0, 4],
    positions: [0, 0, 0, 40, 0, 0],
    rotationKeyOfSample: [0, 0, 0, 0, 1],
    rotationSampleOfKey: [0, 4],
    rotations: [0, 0, 0, 1, 0, s, 0, s],
  };
}

/** Pose at `seconds` after the start, at 1 frame per second. */
function poseAt(anim: RunMatPosAnim, seconds: number) {
  const mat: number[] = [];
  const pos: number[] = [];
  const result = anim.run(seconds * 1024, mat, pos);
  return { result, mat: round(mat), pos: round(pos) };
}

describe('engine matrix helpers', () => {
  it('treat the stored identity as identity and a quaternion turn as its rotation', () => {
    expect(quatToRaw([0, 0, 0, 1])).toEqual(RAW_IDENTITY);
    const v = [1, 2, 3];
    vmmul(v, RAW_IDENTITY);
    expect(v).toEqual([1, 2, 3]);

    // A quarter turn about Y takes +X to −Z (R·v); its transpose undoes it.
    const turn = quatToRaw([0, Math.SQRT1_2, 0, Math.SQRT1_2]);
    const x = [1, 0, 0];
    vmmul(x, turn);
    expect(round(x)).toEqual([0, 0, -1]);
    vmtmul(x, turn);
    expect(round(x)).toEqual([1, 0, 0]);

    const m = [...turn];
    rowsTMul(m, turn);
    rowsMul(m, turn);
    expect(round(m)).toEqual(round(turn));
  });

  it('blend quaternions along the shorter arc', () => {
    const half = slerp([0, 0, 0, 1], [0, Math.SQRT1_2, 0, Math.SQRT1_2], 0.5);
    expect(round(half)).toEqual(round([0, Math.sin(Math.PI / 8), 0, Math.cos(Math.PI / 8)]));
    // The same rotation written negated still blends the short way.
    expect(round(slerp([0, 0, 0, 1], [0, -Math.SQRT1_2, 0, -Math.SQRT1_2], 0.5))).toEqual(round(half));
  });
});

describe('RunMatPosAnim', () => {
  it('interpolates between keys and holds the end of a one-shot animation', () => {
    const anim = new RunMatPosAnim();
    anim.create(keys(), 0, false, 1);
    expect(poseAt(anim, 0)).toEqual({ result: 0, mat: RAW_IDENTITY, pos: [0, 0, 0] });
    const mid = poseAt(anim, 2);
    expect(mid.result).toBe(2);
    expect(mid.pos).toEqual([20, 0, 0]);
    expect(poseAt(anim, 9)).toMatchObject({ result: -1, pos: [40, 0, 0] });
  });

  it('wraps a looping animation back to its start frame', () => {
    const anim = new RunMatPosAnim();
    anim.create(keys(), 0, true, 1);
    expect(poseAt(anim, 5)).toMatchObject({ result: 1, pos: [10, 0, 0] });
  });

  it('plays backwards when the start frame is after the end', () => {
    const anim = new RunMatPosAnim();
    anim.create(keys(), 0, false, 1);
    anim.setFrameStart(4);
    anim.setFrameEnd(0);
    // setFrameEnd(0) is a real frame, so the animation runs 4 → 0.
    expect(poseAt(anim, 1)).toMatchObject({ result: 3, pos: [30, 0, 0] });
  });
});
