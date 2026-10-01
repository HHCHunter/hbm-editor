import { describe, expect, it } from 'vitest';
import { Blink, EngineRandom, NO_POSE_ID } from '../src';

const f = Math.fround;

describe('NPC blink', () => {
  // Pose id 3 sits at weight slot 2.
  const idToPos = Int16Array.from([-1, -1, -1, 2]);

  it('waits 0.7 + 4·FRand() seconds, then closes, holds and opens over 0.3 s at a peak of 0.4', () => {
    const blink = new Blink();
    const random = new EngineRandom(0);
    const weights = new Float32Array(3);
    blink.update(weights, idToPos, 3, 0.05, random, false);
    // seed 0 → 1, Rand 0: the first gap is exactly 0.7.
    expect(blink.countdown).toBe(f(0.7));
    expect(weights[2]).toBe(0);

    const seen: number[] = [];
    for (let i = 0; i < 16; i++) {
      blink.update(weights, idToPos, 3, 0.05, random, false);
      seen.push(weights[2]!);
    }
    expect(Math.max(...seen)).toBe(f(0.4));
    expect(seen.filter((w) => w > 0).length).toBeGreaterThanOrEqual(4);
    expect(seen.at(-1)).toBe(0);
  });

  it('stands still under a face clip, and when the pose is missing or at slot 0', () => {
    const random = new EngineRandom(0);
    const weights = new Float32Array(3);
    const blink = new Blink();
    blink.countdown = 0.25;
    blink.update(weights, idToPos, 3, 0.05, random, true);
    expect(blink.countdown).toBe(0.25);
    blink.update(weights, idToPos, NO_POSE_ID, 0.05, random, false);
    blink.update(weights, Int16Array.from([0]), 0, 0.05, random, false);
    expect(blink.countdown).toBe(0.25);
    expect(random.seed).toBe(0);
  });
});
