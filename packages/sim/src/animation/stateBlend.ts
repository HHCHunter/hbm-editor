import { normalizeQuat, quatBlend } from '@hbm/formats';
import type { HumanState } from './stateFit';

// ZHumanState::Blend 0x0018A410, the clip cross-fade (animation-runtime.md, "ZHumanState::Blend").
// AnimateState ends with m_State->Blend(acc, &s1, m_StateBlending, cur, dt): the model's persistent
// state moves toward the state decoded for this frame, one channel group at a time, over each
// group's remaining fade time.

const f = Math.fround;
/** animation.cpp's file-scope `PI`, a float: the wrap tests compare against it, not the double. */
const PI = f(Math.PI);
const TWO_PI = f(2 * Math.PI);

/** ZStateBlending: a group's `{MagicNr, blend}` pair. Constructed {-1, 0} (0x00189690). */
export interface StateBlending {
  magic: number;
  time: number;
}

export const stateBlending = (): StateBlending[] => Array.from({ length: 9 }, () => ({ magic: -1, time: 0 }));

/**
 * The nine groups' channels (InitStaticData 0x00189FE0): the quaternion slots and the run of floats
 * each one owns. Groups 5 and 6 treat their first three floats as a hand target.
 */
export const STATE_GROUP_CHANNELS: { quats: number[]; firstFloat: number; floats: number }[] = [
  { quats: [0], firstFloat: 0, floats: 3 },
  { quats: [1], firstFloat: 3, floats: 3 },
  { quats: [2, 3], firstFloat: 0, floats: 0 },
  { quats: [4], firstFloat: 6, floats: 5 },
  { quats: [5], firstFloat: 11, floats: 5 },
  { quats: [6, 7], firstFloat: 16, floats: 4 },
  { quats: [8, 9], firstFloat: 20, floats: 4 },
  { quats: [], firstFloat: 24, floats: 20 },
  { quats: [], firstFloat: 44, floats: 20 },
];

/**
 * m_DataInfo (0x009AC798), written by ZHumanState::SetCompressionRatio 0x00189DB0: every float
 * starts eAngle, then floats 0-8, 11-13, 16-18 and 20-22 become type 2. Only the eAngle ones wrap.
 */
const ANGLE_FLOAT = (() => {
  const angle = new Uint8Array(64).fill(1);
  for (const k of [...Array.from({ length: 9 }, (_, i) => i), 11, 12, 13, 16, 17, 18, 20, 21, 22]) angle[k] = 0;
  return angle;
})();

/** vlen of the first three floats of a group, the hand target's length. */
const length3 = (s: ArrayLike<number>, at: number) => Math.sqrt(s[at]! * s[at]! + s[at + 1]! * s[at + 1]! + s[at + 2]! * s[at + 2]!);

/**
 * `Blend(mask, src, blending, current, dt)`: move `dst` toward `src` for every group in `mask`,
 * updating `blending`'s bookkeeping. A group whose bit is clear is not touched at all.
 *
 * `a` is not the position within the fade but the fraction of what is left that this frame closes,
 * `25·dt / T`. Two copy conditions the retail capture never takes are still implemented, and
 * `g_AnimNoBlend` (VA 0x009AC99C, bss that nothing writes) is left out.
 */
export function blendHumanState(
  mask: number,
  dst: HumanState,
  src: ArrayLike<number>,
  blending: StateBlending[],
  current: readonly StateBlending[],
  dt: number,
): void {
  const float = (i: number) => 40 + i;
  for (let g = 0; g < 9; g++) {
    if (!(mask & (1 << g))) continue;
    const b = blending[g]!;
    const cur = current[g]!;
    // 1. Bookkeeping. The time is only reseeded when the magic changes, which is what lets a
    // cross-fade last across frames.
    if (b.magic !== cur.magic) b.time = b.magic !== -1 ? cur.time : 0;
    const T = b.time;
    b.magic = cur.magic;
    b.time = Math.max(0, f(T - f(25 * dt)));

    const { quats, firstFloat, floats } = STATE_GROUP_CHANNELS[g]!;
    // 2. Copy rather than blend. The second test reads the decremented time (the fade left), the
    // fourth the length the slot asked for.
    if (!(b.time > 0) || cur.magic === -1 || !(cur.time > 0)) {
      for (let k = 0; k < floats; k++) dst[float(firstFloat + k)] = src[float(firstFloat + k)]!;
      for (const q of quats) {
        const out = [src[q * 4]!, src[q * 4 + 1]!, src[q * 4 + 2]!, src[q * 4 + 3]!];
        normalizeQuat(out);
        for (let c = 0; c < 4; c++) dst[q * 4 + c] = out[c]!;
      }
      continue;
    }

    // 3. Blend by the fraction of the remaining fade this frame closes.
    const a = f((T - b.time) / T);
    const w = f(1 - a);
    let first = 0;
    if ((g === 5 || g === 6) && floats >= 3) {
      // The hand target keeps a blended length: |dst| is measured before the lerp.
      const at = float(firstFloat);
      const want = f(f(length3(dst, at) * w) + f(length3(src, at) * a));
      for (let k = 0; k < 3; k++) dst[at + k] = f(f(a * src[at + k]!) + f(w * dst[at + k]!));
      const now = length3(dst, at);
      if (now !== 0) {
        const scale = f(want / now);
        for (let k = 0; k < 3; k++) dst[at + k] = f(dst[at + k]! * scale);
      }
      first = 3;
    }
    for (let k = first; k < floats; k++) {
      const i = firstFloat + k;
      let d = dst[float(i)]!;
      let s = src[float(i)]!;
      if (ANGLE_FLOAT[i] && Math.abs(s - d) > PI) {
        if (d < 0) d = f(d + TWO_PI);
        else s = f(s + TWO_PI);
        let r = f(f(d * w) + f(s * a));
        if (r > PI) r = f(r - TWO_PI);
        dst[float(i)] = r;
      } else {
        dst[float(i)] = f(f(a * s) + f(w * d));
      }
    }
    for (const q of quats) {
      const out = quatBlend(dst.subarray(q * 4, q * 4 + 4), [src[q * 4]!, src[q * 4 + 1]!, src[q * 4 + 2]!, src[q * 4 + 3]!], a);
      normalizeQuat(out);
      for (let c = 0; c < 4; c++) dst[q * 4 + c] = out[c]!;
    }
  }
}
