import { describe, expect, it } from 'vitest';
import { STATE_FLOATS, STATE_GROUP_CHANNELS, blendHumanState, stateBlending } from '../src';

const round = (xs: ArrayLike<number>, places = 5) => Array.from(xs, (x) => Math.round(x * 10 ** places) / 10 ** places + 0);

/** A state with identity quaternions and every float set to `fill`. */
function state(fill = 0): Float32Array {
  const s = new Float32Array(STATE_FLOATS);
  for (let i = 0; i < 10; i++) s[i * 4 + 3] = 1;
  s.fill(fill, 40);
  return s;
}

const cur = (magic: number, time: number) => Array.from({ length: 9 }, () => ({ magic, time }));

describe('the channel groups', () => {
  it('cover all ten quaternions and all 64 floats exactly once', () => {
    const quats = STATE_GROUP_CHANNELS.flatMap((g) => g.quats);
    expect(quats.sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const floats = STATE_GROUP_CHANNELS.flatMap((g) => Array.from({ length: g.floats }, (_, k) => g.firstFloat + k));
    expect(floats.sort((a, b) => a - b)).toEqual(Array.from({ length: 64 }, (_, i) => i));
  });
});

describe('ZHumanState::Blend', () => {
  it('leaves a group out of the mask completely alone', () => {
    const dst = state(1);
    const blending = stateBlending();
    blendHumanState(0, dst, state(9), blending, cur(7, 10), 0.04);
    expect(round(dst)).toEqual(round(state(1)));
    expect(blending[0]).toEqual({ magic: -1, time: 0 });
  });

  it('copies when no fade time remains', () => {
    const dst = state(1);
    // A fresh group: magic changes from -1, so the time reseeds to 0, and 0 is not > 0.
    blendHumanState(0x1ff, dst, state(9), stateBlending(), cur(7, 10), 0.04);
    expect(round(dst.subarray(40))).toEqual(round(state(9).subarray(40)));
  });

  it('keeps counting a fade down across frames once the magic is stable', () => {
    const blending = stateBlending();
    // First call: the magic changes from -1, so the fade seeds to 0 and this frame copies.
    blendHumanState(0x1, state(), state(1), blending, cur(7, 10), 0.04);
    expect(blending[0]!.magic).toBe(7);
    // Now the magic matches, so the time is not reseeded: it counts down by 25*dt each call.
    blending[0]!.time = 10;
    blendHumanState(0x1, state(), state(1), blending, cur(7, 10), 0.04);
    expect(round([blending[0]!.time])).toEqual([9]);
    blendHumanState(0x1, state(), state(1), blending, cur(7, 10), 0.04);
    expect(round([blending[0]!.time])).toEqual([8]);
  });

  it('closes the fraction of the remaining fade that this frame covers', () => {
    const dst = state(0);
    const blending = stateBlending();
    blending[0] = { magic: 7, time: 2 };
    // T = 2, one 25 fps frame decrements it to 1, so a = (2 - 1) / 2 = 1/2.
    blendHumanState(0x1, dst, state(1), blending, blending.map(() => ({ magic: 7, time: 2 })), 0.04);
    expect(round([dst[40]!])).toEqual([0.5]);
    expect(round([blending[0]!.time])).toEqual([1]);
  });

  it('gives the hand target a blended length rather than a blended vector', () => {
    const dst = state(0);
    // Group 5's hand target is f16..f18; make dst and src the same length on different axes.
    dst[40 + 16] = 10;
    const src = state(0);
    src[40 + 17] = 10;
    const blending = stateBlending();
    blending[5] = { magic: 7, time: 2 };
    blendHumanState(0x20, dst, src, blending, blending.map(() => ({ magic: 7, time: 2 })), 0.04);
    // Halfway between two perpendicular vectors of length 10, rescaled back to length 10.
    expect(Math.hypot(dst[40 + 16]!, dst[40 + 17]!, dst[40 + 18]!)).toBeCloseTo(10, 4);
    expect(round([dst[40 + 16]!, dst[40 + 17]!])).toEqual([round([10 / Math.SQRT2])[0], round([10 / Math.SQRT2])[0]]);
  });

  it('wraps an angle float the short way round', () => {
    const dst = state(0);
    const src = state(0);
    // f9 is the left leg turn, an eAngle float: from just under +pi to just over -pi.
    dst[40 + 9] = 3.1;
    src[40 + 9] = -3.1;
    const blending = stateBlending();
    blending[3] = { magic: 7, time: 2 };
    blendHumanState(0x8, dst, src, blending, blending.map(() => ({ magic: 7, time: 2 })), 0.04);
    // Halfway across the wrap, not through zero.
    expect(Math.abs(dst[40 + 9]!)).toBeGreaterThan(3.1);
  });

  it('does not wrap a gap of exactly the float pi, which the engine compares against', () => {
    const dst = state(0);
    const src = state(0);
    const halfPi = Math.fround(Math.PI / 2);
    dst[40 + 9] = halfPi;
    src[40 + 9] = -halfPi; // the gap is Math.fround(Math.PI), a little more than Math.PI
    const blending = stateBlending();
    blending[3] = { magic: 7, time: 2 };
    blendHumanState(0x8, dst, src, blending, blending.map(() => ({ magic: 7, time: 2 })), 0.04);
    expect(Math.abs(dst[40 + 9]!)).toBeLessThan(halfPi);
  });
});
