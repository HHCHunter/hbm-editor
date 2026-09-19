import { describe, expect, it } from 'vitest';
import { blendFrames } from './morph';

describe('blendFrames', () => {
  // Two values per frame, three frames.
  const frames = new Float32Array([0, 0, 10, 20, 30, 60]);
  const at = (key: number) => {
    const out = new Float32Array(2);
    blendFrames(frames, 2, 3, key, out);
    return Array.from(out);
  };

  it('shows whole frames and blends between neighbours', () => {
    expect(at(0)).toEqual([0, 0]);
    expect(at(1)).toEqual([10, 20]);
    expect(at(0.5)).toEqual([5, 10]);
    expect(at(1.25)).toEqual([15, 30]);
  });

  it('holds the last frame and never reads past the ends', () => {
    expect(at(2)).toEqual([30, 60]);
    expect(at(7)).toEqual([30, 60]);
    expect(at(-1)).toEqual([0, 0]);
  });
});
