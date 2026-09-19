import { describe, expect, it } from 'vitest';
import { composeTransforms } from '@hbm/formats';
import { Pose, matrixToQuat, quatToMatrix, type RigBone } from '../src';

const round = (xs: ArrayLike<number>) => Array.from(xs, (x) => Math.round(x * 1e4) / 1e4 + 0);

/** Ground, a pelvis a metre up, and a tail turned a quarter about Y, 20 units behind it. */
function rig(): RigBone[] {
  const identity = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const quarterY = [0, 0, 1, 0, 1, 0, -1, 0, 0];
  const ground = [...identity, 0, 0, 0];
  const pelvis = [...identity, 0, 100, 0];
  const tailLocal = [...quarterY, 0, 0, -20];
  return [
    { name: 'GROUND', parent: -1, global: ground, local: ground },
    { name: 'shark_root', parent: 0, global: pelvis, local: pelvis },
    { name: 'shark_tail', parent: 1, global: composeTransforms(pelvis, tailLocal), local: tailLocal },
  ];
}

describe('Pose', () => {
  it('converts rotations to quaternions and back', () => {
    const m = [0, 0, 1, 0, 1, 0, -1, 0, 0];
    expect(round(quatToMatrix(matrixToQuat(m)))).toEqual(m);
  });

  it('rebuilds the bind pose and gives identity skinning at rest', () => {
    const bones = rig();
    const pose = new Pose(bones, ['PELVIS', 'SHARK_ROOT', 'shark_tail']);
    pose.modelSpace();
    expect(round(pose.model.subarray(24, 36))).toEqual(round(bones[2]!.global));
    const skin = new Float64Array(12);
    pose.skin(2, skin);
    expect(round(skin)).toEqual([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
  });

  it('matches clip bone ids to bones by name, and moves children with their parents', () => {
    const pose = new Pose(rig(), ['PELVIS', 'SHARK_ROOT', 'shark_tail']);
    expect([pose.idToPos[0], pose.idToPos[1], pose.idToPos[2]]).toEqual([-1, 12, 24]);

    // Turn the root a quarter about Y: the tail, 20 behind it, swings to the side.
    pose.records.set(matrixToQuat([0, 0, 1, 0, 1, 0, -1, 0, 0]), 12);
    pose.modelSpace();
    expect(round(pose.model.subarray(33, 36))).toEqual([-20, 100, 0]);
  });
});
