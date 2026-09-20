import { describe, expect, it } from 'vitest';
import { ALL_STATE_GROUPS, STATE_FLOATS, STATE_GROUPS, resetHumanState, stateFit, type StateFitRig } from '../src';
import { RECORD } from '../src/animation/pose';
import { getAngle, minTransformQuat, positionJointQuat, qmul, qtran, quatFromAngles021, vnorm } from '../src/animation/quat';

const round = (xs: ArrayLike<number>, places = 5) => Array.from(xs, (x) => Math.round(x * 10 ** places) / 10 ** places + 0);

describe('animation maths', () => {
  it('multiplies and applies quaternions the way the engine does', () => {
    // i ⊗ j = k.
    expect(round(qmul([1, 0, 0, 0], [0, 1, 0, 0]))).toEqual([0, 0, 1, 0]);
    // A quarter turn about Z takes +X to +Y.
    const turn = [0, 0, Math.SQRT1_2, Math.SQRT1_2];
    expect(round(qtran(turn, [1, 0, 0]))).toEqual([0, 1, 0]);
  });

  it('gives angles in [0, 2π) and the shortest arc from +X', () => {
    expect(round([getAngle(0, 1)])).toEqual([round([Math.PI / 2])[0]]);
    expect(round([getAngle(-1, 0)])).toEqual([round([Math.PI])[0]]);
    expect(round([getAngle(1, -1)])).toEqual([round([(7 * Math.PI) / 4])[0]]);
    // The arc from +X to +Y is a quarter turn about Z.
    expect(round(minTransformQuat([0, 1, 0]))).toEqual(round([0, 0, Math.SQRT1_2, Math.SQRT1_2]));
  });

  it('builds a knuckle rotation from three Euler angles', () => {
    const q = quatFromAngles021([0, 0, 0]);
    expect(round(q)).toEqual([0, 0, 0, 1]);
    // Only the first angle: a turn about X, negated.
    expect(round(quatFromAngles021([Math.PI / 2, 0, 0]))).toEqual(round([-Math.SQRT1_2, 0, 0, Math.SQRT1_2]));
  });

  it('normalises vectors but leaves a zero vector alone', () => {
    const v: [number, number, number] = [3, 4, 0];
    expect(vnorm(v)).toBeCloseTo(5, 5);
    expect(round(v)).toEqual([0.6, 0.8, 0]);
    const zero: [number, number, number] = [0, 0, 0];
    expect(vnorm(zero)).toBe(0);
  });
});

describe('PositionJointQuat', () => {
  const solve = (targetX: number, upper = 10, lower = 10) => {
    const joint0 = [targetX, 0, 0];
    const sqrlength = [targetX * targetX, upper * upper, lower * lower];
    return positionJointQuat(0, joint0, [Math.abs(targetX), upper, lower], sqrlength);
  };

  it('straightens the chain when the target is out of reach', () => {
    const [, knee] = solve(30);
    expect(round(knee)).toEqual([0, 0, 0, 1]);
  });

  it('folds the chain when no triangle closes', () => {
    // One bone far longer than the other two together.
    const [, knee] = solve(1, 10, 2);
    expect(round(knee)).toEqual([0, 1, 0, 0]);
  });

  it('bends the joint for a reachable target', () => {
    const [upper, knee] = solve(14.142135);
    // A right angle at the knee: 90° about Y.
    expect(round(knee, 3)).toEqual(round([0, Math.SQRT1_2, 0, Math.SQRT1_2], 3));
    expect(Math.hypot(...upper)).toBeCloseTo(1, 5);
  });
});

describe('the default human state', () => {
  it('is a standing pose, not zeros', () => {
    const s = resetHumanState();
    expect(s.length).toBe(STATE_FLOATS);
    const r = Math.fround(1 / Math.fround(Math.sqrt(2)));
    // The pelvis, ankles and hands: the slots Reset moves off identity.
    expect(round(s.subarray(0, 4))).toEqual(round([r, r, 0, 0]));
    expect(round(s.subarray(16, 20))).toEqual(round([r, -r, 0, 0]));
    expect(round(s.subarray(20, 24))).toEqual(round([r, -r, 0, 0]));
    expect(round(s.subarray(24, 28))).toEqual([0, 1, 0, 0]);
    expect(round(s.subarray(32, 36))).toEqual([0, 1, 0, 0]);
    // Every other slot is the identity quaternion.
    for (const i of [1, 2, 3, 7, 9]) expect(round(s.subarray(i * 4, i * 4 + 4))).toEqual([0, 0, 0, 1]);
    // The floats: pelvis height, chest offset and the two hand targets.
    expect(round(s.subarray(40, 46))).toEqual([0, 1, 0, 30, 0, 0]);
    expect(round([s[40 + 16]!, s[40 + 18]!, s[40 + 20]!, s[40 + 22]!])).toEqual([-0.2, 0.3, -0.2, -0.3]);
  });

  it('names one group per bit of the states mask', () => {
    expect(STATE_GROUPS.reduce((m, g) => m | g.bit, 0)).toBe(ALL_STATE_GROUPS);
    expect(STATE_GROUPS.map((g) => g.name)).toContain('left fingers');
  });
});

describe('StateFit', () => {
  /** A rig with one bone per EBoneID 0..56, each a unit length along +X from its parent. */
  function rig(): { rig: StateFitRig; bones: Float32Array } {
    const count = 58;
    const idToIndex = new Uint8Array(256).fill(0xff);
    for (let id = 0; id <= 56; id++) idToIndex[id] = id + 1;
    const angelPose = new Float32Array(count * 7);
    for (let i = 0; i < count; i++) angelPose.set([0, 0, 0, 1, 1, 0, 0], i * 7);
    const bones = new Float32Array(count * RECORD);
    for (let i = 0; i < count; i++) bones.set([0, 0, 0, 1], i * RECORD);
    for (let i = 0; i < count; i++) bones.set([1, 0, 0], i * RECORD + 9);
    return { rig: { boneCount: count, idToIndex, angelPose, armScale: 4, hipScale: 2 }, bones };
  }

  it('places the pelvis from the first three floats and the hip scale', () => {
    const { rig: r, bones } = rig();
    const state = new Float32Array(STATE_FLOATS);
    state.set([0, 0, 0, 1], 0); // the pelvis quaternion
    state.set([1, 2, 3], 40); // f0..f2
    for (let i = 4; i < 40; i += 4) state[i + 3] = 1; // the other slots stay identity
    state.set([1, 1, 1], 40 + 16); // hand targets away from the shoulders
    state.set([1, 1, 1], 40 + 20);
    const spine = stateFit(r, bones, state);
    expect(spine).not.toBeNull();
    const pelvis = r.idToIndex[0]!;
    expect(round(bones.subarray(pelvis * RECORD + 9, pelvis * RECORD + 12))).toEqual([2, 4, 6]);
    expect(Array.from(bones).every(Number.isFinite)).toBe(true);
  });

  it('turns the toe by half the toe float plus a quarter turn', () => {
    const { rig: r, bones } = rig();
    const state = new Float32Array(STATE_FLOATS);
    for (let i = 0; i < 40; i += 4) state[i + 3] = 1;
    state.set([1, 1, 1], 40 + 16);
    state.set([1, 1, 1], 40 + 20);
    state[40 + 10] = 0; // the left toe float
    stateFit(r, bones, state);
    const toe = r.idToIndex[9]!;
    const v = -Math.PI / 4;
    expect(round(bones.subarray(toe * RECORD, toe * RECORD + 4))).toEqual(round([0, Math.sin(v), 0, Math.cos(v)]));
  });

  it('fits the default state without collapsing any bone', () => {
    // A clip that drives only part of the body leaves the other groups at these values. With a
    // zeroed state they would be (0, 0, 0, 0) quaternions, which collapse their bones.
    const { rig: r, bones } = rig();
    expect(stateFit(r, bones, resetHumanState())).not.toBeNull();
    for (let i = 0; i < r.boneCount; i++) {
      const q = bones.subarray(i * RECORD, i * RECORD + 4);
      expect(Array.from(q).every(Number.isFinite)).toBe(true);
      expect(Math.hypot(...q)).toBeGreaterThan(0.5);
    }
  });

  it('refuses a rig without a chest', () => {
    const { rig: r, bones } = rig();
    r.idToIndex[3] = 0xff;
    expect(stateFit(r, bones, new Float32Array(STATE_FLOATS))).toBeNull();
  });
});
