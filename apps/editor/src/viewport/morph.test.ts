import { describe, expect, it } from 'vitest';
import { blendFrames, skinVertices } from './morph';

describe('skinVertices', () => {
  // Bone 0 stays put; bone 1 moves everything 10 up the Y axis.
  const skins = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 10, 0]);

  it('blends each vertex between its palette bones by weight', () => {
    const out = new Float32Array(3);
    const weights = new Float32Array([0.5, 0.5, 0, 0]);
    const slots = new Uint8Array([1, 0, 0, 0]); // slot 1 → bone 0, slot 0 → bone 1
    skinVertices(new Float32Array([1, 2, 3]), weights, slots, [1, 0], skins, out, false);
    expect(Array.from(out)).toEqual([1, 7, 3]);
  });

  it('moves a part without weights with its one bone, and turns normals without moving them', () => {
    const out = new Float32Array(3);
    skinVertices(new Float32Array([1, 2, 3]), null, null, [1], skins, out, false);
    expect(Array.from(out)).toEqual([1, 12, 3]);
    skinVertices(new Float32Array([0, 1, 0]), null, null, [1], skins, out, true);
    expect(Array.from(out)).toEqual([0, 1, 0]);
  });
});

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
