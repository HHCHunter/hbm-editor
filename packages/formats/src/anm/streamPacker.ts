import { FormatError } from '../binary/FormatError';
import { quatBlend } from '../math/quatBlend';

// StreamPacker::DePackVector 0x00188C10: the codec every quaternion and human-state stream in an
// .ANM goes through, byte-matched in the recompilation's src/engine/animation/streampacker.cpp
// (docs/evidence/streampacker-decoders-20261218.md); animation-runtime.md, "The codec", describes
// the layout. Stored values round to single precision; the quaternion residual before fsqrt and
// the angle-wrap temporaries stay at the x87's 53-bit precision, as retail keeps them on the stack.
// DePackBlock 0x001880E0, the cached-block path, isn't ported: the manager's cache is 0 on PC.

const f = Math.fround;

export const CHANNEL = { ANGLE: 0, FLOAT: 1, GENERIC_FLOAT: 2, QUAT: 3, BONE: 4 } as const;

interface ChannelInfo {
  low: number;
  range: number;
  floats: number;
  quats: number;
}

/**
 * aInfo (0x007FEAF0, a static local of DePackVector): per channel type, the value range and how many
 * floats and quaternions it holds. Types 4–8 are bone channels (a quaternion and a position) at
 * growing position ranges. eGenericFloat channels rewrite entry 2 as they decode and the table
 * persists between calls, so one table is shared the same way here.
 */
const INFO: ChannelInfo[] = [
  { low: f(-Math.PI), range: f(2 * Math.PI), floats: 1, quats: 0 },
  { low: -1, range: 2, floats: 1, quats: 0 },
  { low: 0, range: 0, floats: 1, quats: 0 },
  { low: 0, range: 1, floats: 0, quats: 1 },
  ...[10, 100, 1000, 10000, 100000].map((r) => ({ low: -r, range: 2 * r, floats: 3, quats: 1 })),
];

/** afLookup (0x00782F00): 1 / (2^n − 1), with 0 bits treated as 1. */
const BIT_SCALE = Array.from({ length: 16 }, (_, n) => f(n < 2 ? 1 : 1 / (2 ** n - 1)));

const QUAT_SCALE = f(1.42);
const QUAT_BIAS = f(0.71);

/**
 * Decode a stream at `t` (in samples) into `out`: each channel id `cid` writes at
 * `out[id2pos[cid]]` (a quaternion (x, y, z, w), then for bone channels a position at +9 that's
 * also copied to +4), or is decoded and dropped when `id2pos[cid]` is −1. Channels with id ≥
 * `bailAt` end the stream.
 */
export function depackVector(
  data: Uint8Array,
  at: number,
  samples: number,
  t: number,
  id2pos: ArrayLike<number>,
  out: Float32Array | number[],
  bailAt = 0xffff,
): void {
  const byte = (bit: number) => at + (bit >>> 3);
  const get16 = (bit: number, mask: number) => {
    const p = byte(bit);
    return ((data[p]! | (data[p + 1]! << 8)) >>> (bit & 7)) & mask;
  };
  const get24 = (bit: number, mask: number) => {
    const p = byte(bit);
    return ((data[p]! | (data[p + 1]! << 8) | (data[p + 2]! << 16)) >>> (bit & 7)) & mask;
  };
  const u16 = (p: number) => data[p]! | (data[p + 1]! << 8);

  const slots = (samples + 7) >> 3;
  let frame = Math.floor(t);
  if (frame > samples - 1) throw new FormatError(`sample ${t} is past the stream's ${samples}`, at);
  if (frame === samples - 1) frame--;
  const slot = frame >> 3;
  const blend = f(t - frame);
  const foff = frame & 7;
  const wrap = slot === slots - 1 ? samples - slot * 8 : 8;

  let bit = 0;
  const channels = data[at]!;
  bit += 8;
  const ids = byte(bit);
  bit += channels * 16;
  const lps = byte(bit);
  bit += channels * 8;
  if (bit & 15) bit += 16 - (bit & 15);
  const baseAt = byte(bit) + 2;
  const headersSize = u16(baseAt);
  const keyframeSize = u16(baseAt + 2);
  bit += 48;
  let headers = bit;
  bit += headersSize * 16;
  const offsets = byte(bit);
  const offset1 = u16(offsets + slot * 2) * 2;
  let offset2 = u16(offsets + (slot + 1) * 2) * 2;
  bit += (slots + 1) * 16;
  if (slot === slots - 1) offset2 = offset1;
  let key1 = bit + offset1 * 8;
  let key2 = bit + offset2 * 8;
  let deltas = bit + offset1 * 8 + keyframeSize * 8;

  const scratch = new Float32Array(12);
  const vs = new Uint16Array(8);
  const q: [number[], number[]] = [
    [0, 0, 0, 1],
    [0, 0, 0, 1],
  ];
  const signExtend = (v: number, bits: number) => (bits ? (v << (32 - bits)) >> (32 - bits) : 0);

  for (let nr = 0; nr < channels; nr++) {
    const id = u16(ids + nr * 2);
    if (id >= bailAt) break;
    const lp = data[lps + nr]!;
    const type = lp & 15;
    const bits = lp >> 4;
    let quatBits = bits;
    const info = INFO[type];
    if (!info) throw new FormatError(`channel type ${type} isn't known`, at);
    const pos = id < id2pos.length ? id2pos[id]! : -1;
    const target = pos !== -1 ? out : scratch;
    let dest = pos !== -1 ? pos : 0;
    if (type === CHANNEL.GENERIC_FLOAT) {
      const low = (get24(headers, 0xffff) << 16) >> 16;
      headers += 16;
      const high = (get24(headers, 0xffff) << 16) >> 16;
      headers += 16;
      info.low = low;
      info.range = high - low;
    } else if (type >= CHANNEL.BONE) {
      quatBits = 12;
    }

    if (info.quats) {
      let v = get16(headers, 15);
      headers += 4;
      const constant = v & 1;
      v >>= 1;
      vs[0] = v;
      vs[4] = v;
      if (!constant) {
        let kv1 = get16(key1, 7);
        key1 += 3;
        let kv2 = get16(key2, 7);
        key2 += 3;
        const start = deltas;
        if (foff > 0) {
          deltas = foff * 3 + start - 3;
          kv1 = get16(deltas, 7);
          deltas += 3;
        }
        if (foff < 7) {
          kv2 = get16(deltas, 7);
          deltas += 3;
        }
        vs[0] = kv1;
        vs[4] = kv2;
        deltas = wrap * 3 + start - 3;
      }
      for (let c = 0; c < 3; c++) {
        let v = get24(headers, (1 << (quatBits + 1)) - 1);
        headers += quatBits + 1;
        const constant = v & 1;
        v >>= 1;
        vs[c + 1] = v;
        vs[c + 5] = v;
        if (!constant) {
          const min = v;
          const band = get16(headers, 15) + 1;
          headers += 4;
          let v1 = get24(key1, (1 << band) - 1) + min;
          key1 += band;
          let v2 = get24(key2, (1 << band) - 1) + min;
          key2 += band;
          const local = get16(deltas, 15);
          deltas += 4;
          let skip = (wrap - foff - 1) * local;
          const deltasStart = deltas;
          let fr = 0;
          for (; fr < foff; fr++) {
            v1 += signExtend(get24(deltas, (1 << local) - 1), local);
            deltas += local;
          }
          if (fr < 7) {
            v2 = v1 + signExtend(get24(deltas, (1 << local) - 1), local);
            deltas += local;
            skip -= local;
          }
          deltas += skip;
          if ((wrap - 1) * local + deltasStart !== deltas) throw new FormatError('quaternion deltas out of step', at);
          vs[c + 1] = v1;
          vs[c + 5] = v2;
        }
      }
      for (let c = 0; c < 2; c++) {
        const v0 = vs[c * 4]!;
        const sign = v0 & 1 ? 1 : -1;
        const axis = v0 >> 1;
        const a0 = axis < 1 ? 1 : 0;
        const a1 = axis < 2 ? 2 : 1;
        const a2 = axis < 3 ? 3 : 2;
        const scale = f(QUAT_SCALE / (1 << quatBits));
        const qc = q[c]!;
        qc[a0] = f(vs[c * 4 + 1]! * scale - QUAT_BIAS);
        qc[a1] = f(vs[c * 4 + 2]! * scale - QUAT_BIAS);
        qc[a2] = f(vs[c * 4 + 3]! * scale - QUAT_BIAS);
        const rest = 1 - (qc[a2]! * qc[a2]! + (qc[a0]! * qc[a0]! + qc[a1]! * qc[a1]!));
        // float_as_int(residual) > 0 rounds only the copy it tests; fsqrt takes the x87 value.
        if (f(rest) > 0) qc[axis] = f(f(Math.sqrt(rest)) * sign);
        else qc.splice(0, 4, 0, 0, 0, 1);
      }
      const blended = quatBlend(q[0], q[1], blend);
      for (let i = 0; i < 4; i++) target[dest + i] = blended[i]!;
      dest += 9;
    }

    if (info.floats) {
      if (bits >= 16) throw new FormatError(`a ${bits}-bit float channel`, at);
      const scale = f(BIT_SCALE[bits]! * info.range);
      for (let n = info.floats; n > 0; n--) {
        let v = get24(headers, (1 << (bits + 1)) - 1);
        headers += bits + 1;
        const constant = v & 1;
        v >>= 1;
        if (constant) {
          target[dest++] = f(v * scale + info.low);
          continue;
        }
        const band = get16(headers, 15) + 1;
        headers += 4;
        let v1 = get24(key1, (1 << band) - 1) + v;
        key1 += band;
        let v2 = get24(key2, (1 << band) - 1) + v;
        key2 += band;
        const local = get16(deltas, 15);
        deltas += 4;
        const deltasStart = deltas;
        let c = 0;
        for (; c < foff; c++) {
          v1 += signExtend(get24(deltas, (1 << local) - 1), local);
          deltas += local;
        }
        if (c < 7) {
          v2 = v1 + signExtend(get24(deltas, (1 << local) - 1), local);
          deltas += local;
          c++;
        }
        deltas += (wrap - c - 1) * local;
        if ((wrap - 1) * local + deltasStart !== deltas) throw new FormatError('float deltas out of step', at);
        const half = f(info.range * 0.5);
        if (type === CHANNEL.ANGLE && Math.abs((v1 - v2) * scale) > half) {
          // s1, s2 and a are float locals in the C++, but retail never stores them.
          let s1 = v1 * scale;
          let s2 = v2 * scale;
          if (s1 < half) s1 += info.range;
          else s2 += info.range;
          let a = (1 - blend) * s1 + s2 * blend;
          if (a > info.range) a -= info.range;
          target[dest++] = f(a + info.low);
        } else {
          target[dest++] = f(((1 - blend) * v1 + v2 * blend) * scale + info.low);
        }
      }
    }
    if (info.quats && info.floats) {
      target[dest - 8] = target[dest - 3]!;
      target[dest - 7] = target[dest - 2]!;
      target[dest - 6] = target[dest - 1]!;
    }
  }
}
