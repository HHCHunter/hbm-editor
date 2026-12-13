import {
  getAngle,
  minTransformQuat,
  positionJointQuat,
  qmul,
  qmulInPlace,
  qneg,
  qtran,
  quatFromAngles021,
  vadd,
  vaddScaled,
  vdist2,
  vlen,
  vlen2,
  vlerp,
  vnorm,
  vscale,
  vsub,
  type Quat,
  type Vec3,
} from './quat';
import { RECORD } from './pose';

// Model::StateFit 0x0018E150: the human state (10 quaternions and 64 floats) becomes local bone
// rotations and positions. Checked against the recompilation's draft, which compiles to retail's
// exact bytes once its asserts are spelled `__asm int 3` (docs/attempts/animation_int3_asserts.cpp);
// animation-runtime.md, "Human state and StateFit". Its literals are floats, so they are here too.

const f = Math.fround;
const fromBits = (bits: number) => new Float32Array(new Uint32Array([bits]).buffer)[0]!;

const PI = f(Math.PI);
const TWO_PI = f(2 * Math.PI);
const SPINE_SHARE = f(0.3);
const ONE_THIRD = f(0.33333334);
const TWO_THIRDS = f(0.6666667);
const QUARTER_PI = f(0.78539819);
const HALF_PI = f(1.5707964);
const TWIST_SHARE = f(-0.16);
const RES_SQRT_2 = f(0.70710678);

/** Bone ids, per arm, of the clavicle, hand, upper arm and lower arm (StateFit's static tables). */
const CLAVICLE = [14, 20];
const HAND = [17, 23];
const UPPER_ARM = [15, 21];
const LOWER_ARM = [16, 22];
const TWIST0 = [18, 24];
const TWIST1 = [19, 25];
/** neutraldir[2] at 0x007FEB7C, from retail's bit patterns. */
const NEUTRAL_DIR: Quat[] = [
  [fromBits(0x3f06c9d5), fromBits(0x3f59a456), fromBits(0x3a264332), fromBits(0xba61bce2)],
  [fromBits(0xbf06c9d5), fromBits(0x3f59a456), fromBits(0x3a264332), fromBits(0x3a61bce2)],
];
const GROUND_ID = 56;

/** The Model fields StateFit reads, with the animation rig's tables. */
export interface StateFitRig {
  boneCount: number;
  /** EBoneID → bone index, 0xFF when the rig hasn't got it. */
  idToIndex: Uint8Array;
  /** Per bone: quaternion (x, y, z, w) then the parent-relative position. */
  angelPose: Float32Array;
  armScale: number;
  hipScale: number;
  /** m_Targets[3] and [4]: the hands' IK targets in world space, with their weights. */
  targets?: { pos: Vec3; weight: number }[];
  /** m_Bones in model space, for the IK targets (only bone 56's row is read). */
  modelSpace?: Float64Array;
  /** m_PelvisPlacement and its weight; −2 in a component means unset. */
  pelvisPlacement?: { quat: Quat; pos: Vec3; weight: number };
}

const UNSET = -2;

/** The human state: 10 quaternions (floats 0..39) then 64 floats. */
export type HumanState = Float32Array;

export const STATE_FLOATS = 104;

/** Angel-pose quaternion and position of a bone index. */
const angelQuat = (rig: StateFitRig, i: number): Quat => [
  rig.angelPose[i * 7]!,
  rig.angelPose[i * 7 + 1]!,
  rig.angelPose[i * 7 + 2]!,
  rig.angelPose[i * 7 + 3]!,
];
const angelPos = (rig: StateFitRig, i: number): Vec3 => [rig.angelPose[i * 7 + 4]!, rig.angelPose[i * 7 + 5]!, rig.angelPose[i * 7 + 6]!];

/**
 * Fit the human state onto the rig's bones. `bones` is m_Bones in its local form (12 floats per
 * bone: the quaternion at 0, the position at 9); bones the state doesn't drive keep their values.
 * Returns the chest's model-space transform, the `spine` output argument.
 */
export function stateFit(rig: StateFitRig, bones: Float32Array, state: HumanState): { quat: Quat; pos: Vec3 } | null {
  const id = (n: number) => rig.idToIndex[n]!;
  const quatAt = (i: number): Quat => [bones[i * RECORD]!, bones[i * RECORD + 1]!, bones[i * RECORD + 2]!, bones[i * RECORD + 3]!];
  const posAt = (i: number): Vec3 => [bones[i * RECORD + 9]!, bones[i * RECORD + 10]!, bones[i * RECORD + 11]!];
  const setQuat = (i: number, q: ArrayLike<number>) => bones.set([q[0]!, q[1]!, q[2]!, q[3]!], i * RECORD);
  const setPos = (i: number, p: ArrayLike<number>) => bones.set([p[0]!, p[1]!, p[2]!], i * RECORD + 9);
  const stateQuat = (n: number): Quat => [state[n * 4]!, state[n * 4 + 1]!, state[n * 4 + 2]!, state[n * 4 + 3]!];

  const ground = id(GROUND_ID);
  const pelvis = id(0);
  const spine0 = id(1);
  const spine1 = id(2);
  const spine2 = id(3);
  if (spine2 === 0xff || ground === 0xff || pelvis === 0xff || spine0 === 0xff || spine1 === 0xff) return null;

  // Floats are read in order, as the engine walks the state with a moving pointer.
  let at = 40;
  const float = (k: number) => state[at + k]!;

  setQuat(pelvis, stateQuat(0));
  setPos(pelvis, vscale([float(0), float(1), float(2)], rig.hipScale));
  at += 3;

  const placement = rig.pelvisPlacement;
  if (placement && placement.weight > 0) {
    const flipped = qneg(quatAt(pelvis));
    if (placement.quat[0] !== UNSET) {
      const q = qmul(flipped, placement.quat);
      setQuat(spine2, qpulLocal(stateQuat(1), q, placement.weight));
    } else {
      setQuat(spine2, stateQuat(1));
    }
    if (placement.pos[0] !== UNSET) {
      const p = qtran(flipped, vsub(placement.pos, posAt(pelvis)));
      setPos(spine2, vlerp([float(0), float(1), float(2)], p, placement.weight));
    } else {
      setPos(spine2, [float(0), float(1), float(2)]);
    }
  } else {
    setQuat(spine2, stateQuat(1));
    setPos(spine2, [float(0), float(1), float(2)]);
  }

  // The spine curve: three bones along a tangent of the chest's direction.
  {
    const l0 = vlen(angelPos(rig, spine0));
    const l1 = vlen(angelPos(rig, spine1));
    const l2 = vlen(angelPos(rig, spine2));
    const total = l0 + l1 + l2;
    const t0 = f(l0 / total);
    const t1 = f((l0 + l1) / total);
    const p1 = posAt(spine2);
    const d1 = vscale(qtran(quatAt(spine2), [f(total), 0, 0]), SPINE_SHARE);
    const s0 = vaddScaled(p1, d1, t0 - 1);
    s0[0] = f(s0[0] + (1 - t0) * total * SPINE_SHARE);
    setPos(spine0, vscale(s0, t0));
    const s1 = vaddScaled(p1, d1, t1 - 1);
    s1[0] = f(s1[0] + (1 - t1) * total * SPINE_SHARE);
    setPos(spine1, vscale(s1, t1));
    setPos(spine2, p1);
  }
  // The chest's rotation as an axis and angle, spread a third and two thirds over the lower spine.
  {
    const q = quatAt(spine2);
    const angle = f(Math.acos(q[3]));
    const sin = f(Math.sin(angle));
    const axis: Vec3 = sin !== 0 ? vscale(q, f(1 / sin)) : [q[0], q[1], q[2]];
    const v0 = f(angle * ONE_THIRD);
    const v1 = f(angle * TWO_THIRDS);
    const a0 = vscale(axis, f(Math.sin(v0)));
    const a1 = vscale(axis, f(Math.sin(v1)));
    setQuat(spine0, [a0[0], a0[1], a0[2], f(Math.cos(v0))]);
    setQuat(spine1, [a1[0], a1[1], a1[2], f(Math.cos(v1))]);
  }

  const spinePos = vadd(qtran(quatAt(pelvis), posAt(spine2)), posAt(pelvis));
  const spineQuat = qmul(quatAt(pelvis), quatAt(spine2));
  const result = { quat: spineQuat, pos: spinePos };

  // The spine bones become parent-local.
  setPos(spine2, vsub(posAt(spine2), posAt(spine1)));
  setPos(spine1, vsub(posAt(spine1), posAt(spine0)));
  setPos(spine1, qtran(qneg(quatAt(spine0)), posAt(spine1)));
  setPos(spine2, qtran(qneg(quatAt(spine1)), posAt(spine2)));
  setQuat(spine2, qmulInPlace(quatAt(spine2), qneg(quatAt(spine1))));
  setQuat(spine1, qmulInPlace(quatAt(spine1), qneg(quatAt(spine0))));

  at += 3;
  setQuat(id(4), stateQuat(2));
  setQuat(id(5), stateQuat(3));

  // Legs: the ankle target drives two-bone IK from the hip.
  for (let leg = 0; leg < 2; leg++) {
    const upper = id(leg * 4 + 6);
    const lower = id(leg * 4 + 7);
    const ankle = id(leg * 4 + 8);
    const toe = id(leg * 4 + 9);
    const upperPos = vadd(qtran(quatAt(pelvis), posAt(upper)), posAt(pelvis));
    const target: Vec3 = [float(0), float(2), float(1)];
    let joint0 = vsub(target, upperPos);
    // The engine keeps both in float arrays, so each is rounded at its store.
    const sqrlength = [joint0[2] * joint0[2] + joint0[1] * joint0[1] + joint0[0] * joint0[0], vlen2(posAt(lower)), vlen2(posAt(ankle))].map(f);
    const length = sqrlength.map((x) => f(Math.sqrt(x)));
    const rot: Quat = [0, 0, 1, 0];
    const base = qneg(qmul(quatAt(pelvis), rot));
    joint0 = qtran(base, joint0);
    const [upperQuat, lowerQuat] = positionJointQuat(float(3), joint0, length, sqrlength);
    setQuat(lower, lowerQuat);
    setQuat(upper, qmul(rot, upperQuat));
    setQuat(ankle, stateQuat(leg + 4));
    const v = f(float(4) * -0.5 - QUARTER_PI);
    setQuat(toe, [0, f(Math.sin(v)), 0, f(Math.cos(v))]);
    at += 5;
  }

  // Arms, right first: the hand target drives the arm, and the hand's twist the forearm.
  at += 4;
  for (let arm = 1; arm >= 0; arm--) {
    const clavicle = id(CLAVICLE[arm]!);
    const handBone = id(HAND[arm]!);
    const upperArm = id(UPPER_ARM[arm]!);
    const lowerArm = id(LOWER_ARM[arm]!);
    let hand = vscale([float(0), float(2), float(1)], 100);
    hand = vadd(qtran(spineQuat, hand), spinePos);
    let clavicleQuat = stateQuat(arm * 2 + 7);
    const claviclePos = vadd(qtran(spineQuat, posAt(clavicle)), spinePos);

    const target = rig.targets?.[arm + 3];
    if (target && target.weight > 0 && rig.modelSpace) {
      const groundAt = ground * RECORD;
      const groundPos = [rig.modelSpace[groundAt + 9]!, rig.modelSpace[groundAt + 10]!, rig.modelSpace[groundAt + 11]!];
      const local = vsub(target.pos, groundPos);
      // vmtmul by the ground bone's stored matrix.
      const m = rig.modelSpace.subarray(groundAt, groundAt + 9);
      const t: Vec3 = [0, 1, 2].map((i) => {
        const r = (2 - i) * 3;
        return f(local[0]! * m[r]! + local[1]! * m[r + 1]! + local[2]! * m[r + 2]!);
      }) as Vec3;
      hand = vaddScaled(vscale(hand, f(1 - target.weight)), t, target.weight);
      const hd = qtran(qneg(qmulInPlace(spineQuat, NEUTRAL_DIR[arm]!)), vsub(hand, claviclePos));
      if (arm === 0) {
        if (hd[1] < 0) hd[1] = 0;
      } else if (hd[1] > 0) hd[1] = 0;
      vnorm(hd);
      clavicleQuat = qnorm(qpulLocal(clavicleQuat, minTransformQuat(hd), f(target.weight * 0.5)));
    }
    setQuat(clavicle, qmul(angelQuat(rig, clavicle), clavicleQuat));
    const clavicleWorld = qmul(spineQuat, quatAt(clavicle));
    const upperPos = vadd(qtran(clavicleWorld, angelPos(rig, upperArm)), claviclePos);
    const sqrlength = [vdist2(upperPos, hand), vlen2(angelPos(rig, lowerArm)), vlen2(angelPos(rig, handBone))].map(f);
    const length = sqrlength.map((x) => f(Math.sqrt(x)));
    let joint0 = vsub(hand, upperPos);
    let v = f(float(3) + HALF_PI);
    if (arm === 1) v = -v;
    if (v < -PI) v = f(v + TWO_PI);
    else if (v > PI) v = f(v - TWO_PI);
    joint0 = qtran(qneg(clavicleWorld), joint0);
    const [upperQuat, lowerQuat] = positionJointQuat(v, joint0, length, sqrlength);
    setQuat(upperArm, upperQuat);
    setQuat(lowerArm, lowerQuat);
    setQuat(handBone, stateQuat(arm * 2 + 6));

    // Forearm twist: how far the hand is turned about its own axis, at −0.16.
    {
      const twist0 = id(TWIST0[arm]!);
      const twist1 = id(TWIST1[arm]!);
      const base: Quat = [arm === 1 ? -RES_SQRT_2 : RES_SQRT_2, 0, 0, RES_SQRT_2];
      const handQuat = quatAt(handBone);
      const dir = qtran(handQuat, [1, 0, 0]);
      const base2 = qneg(dir[0] > -1 ? minTransformQuat(dir) : ([0, 0, 0, 1] as Quat));
      const tmp = qmul(qmul(base2, handQuat), qneg(base));
      const dir2 = qtran(tmp, [0, 1, 0]);
      let angle = f(getAngle(dir2[1], dir2[2]));
      if (angle > PI) angle = f(angle - TWO_PI);
      angle = f(angle * TWIST_SHARE);
      if (twist0 < rig.boneCount) {
        const twist: Quat = [f(-Math.sin(angle)), 0, 0, f(Math.cos(angle))];
        setQuat(twist0, twist);
        if (twist1 < rig.boneCount) setQuat(twist1, twist);
        setQuat(twist0, qmul(quatAt(lowerArm), twist));
      }
    }
    at -= 4;
  }
  at += 12;

  // Fingers: five per hand, three bones each from three Euler angles and a curl.
  if (rig.boneCount < id(26)) return result;
  for (let hand = 0; hand < 2; hand++) {
    if (id(hand ? 23 : 17) === 0xff) return result;
    let bone = hand ? 41 : 26;
    for (let finger = 0; finger < 5; finger++) {
      const knuckle = id(bone++);
      const middle = id(bone++);
      const tip = id(bone++);
      setQuat(knuckle, quatFromAngles021([float(0), float(1), float(2)]));
      at += 3;
      const v = f(state[at++]! * 0.5);
      const curl: Quat = [0, f(-Math.sin(v)), 0, f(Math.cos(v))];
      setQuat(middle, curl);
      setQuat(tip, curl);
    }
  }
  return result;
}

/** qnorm 0x00036070 on a quaternion value. */
function qnorm(q: Quat): Quat {
  const len = Math.sqrt(q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]);
  if (len === 0 || Number.isNaN(len)) return q;
  const inv = 1 / len;
  return [f(q[0] * inv), f(q[1] * inv), f(q[2] * inv), f(q[3] * inv)];
}

/** qpul 0x00036A70 on quaternion values (the engine's blend, not a slerp). */
function qpulLocal(a: Quat, b: Quat, t: number): Quat {
  let q0 = [...a] as Quat;
  let q1 = [...b] as Quat;
  let d = q1[0] * q0[0] + q1[1] * q0[1] + q1[2] * q0[2] + q1[3] * q0[3];
  if (d < 0) {
    q1 = q1.map((v) => -v) as Quat;
    d = -d;
  }
  const K = f(Math.SQRT1_2);
  for (let n = 3; d < f(0.9) && n > 0; n--) {
    const e = 1 + d;
    const s = K / Math.sqrt(e);
    const mid = q0.map((v, i) => f((q1[i]! + v) * s)) as Quat;
    if (t < 0.5) q1 = mid;
    else {
      q0 = mid;
      t -= 0.5;
    }
    d = e * s;
    t += t;
  }
  return qnorm(q0.map((v, i) => f(v * (1 - t) + q1[i]! * t)) as Quat);
}
