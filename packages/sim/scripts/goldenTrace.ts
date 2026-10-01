// Reader for the recompilation's golden scene traces (docs/engine/golden-traces.md, versions 2 to 5):
// recordings of the retail engine running a scene, used here as the reference the simulation must
// reproduce. Only the records the checks use are decoded.

export interface TraceGeom {
  frame: number;
  /** 0 changed, 1 snapshot, 2 spawned. */
  context: number;
  ref: number;
  slot: number;
  parentRef: number;
  control: number;
  mat: number[];
  pos: number[];
  /** Snapshot: the GMS reference id. */
  gmsRef: number;
  name: string;
}

export interface TraceFrame {
  frame: number;
  paused: boolean;
  skipped: boolean;
  timeMultiplier: number;
  /** Scene clock (+0x48) in ticks. */
  sceneTicks: number;
  /** Scene delta (+0x50) and game delta (+0x3C), seconds. */
  sceneDelta: number;
  gameDelta: number;
  geoms: TraceGeom[];
  events: TraceEvent[];
}

export interface TraceEvent {
  routine: number;
  vtable: number;
  ownerRef: number;
  kind: number;
  command: number;
  data: number;
}

/** A routine object's bytes after Init (type 17) or after a frame update (type 20); version 3. */
export interface TraceRoutineDump {
  frame: number;
  routine: number;
  vtable: number;
  ownerRef: number;
  bytes: Uint8Array;
}

/** A model's animation slots after the driver ran (type 19, version 3). */
export interface TraceAnimModel {
  frame: number;
  model: number;
  geomRef: number;
  paletteSource: number;
  slots: { frame: number; blend: number; mode: number; headerIndex: number; clip: string }[];
}

/** One stage of the animation driver for one model (type 21, version 4; stage 5 needs version 5). */
export interface TraceAnimStage {
  frame: number;
  model: number;
  /** 0 rig, 1 StateFit in, 2 StateFit out, 3 model space, 4 AnimateState out, 5 ZHumanState::Blend (v5). */
  stage: number;
  count: number;
  bytes: Uint8Array;
}

export interface GoldenTrace {
  /** remap[gmsRefId - 1] = pool ref. */
  remap: number[];
  snapshot: Map<number, TraceGeom>;
  frames: TraceFrame[];
  /** Routine vtable VA by routine pointer, from event_state records. */
  routineVtables: Map<number, number>;
  routineInits: TraceRoutineDump[];
  routineFrames: TraceRoutineDump[];
  animStages: TraceAnimStage[];
  animModels: TraceAnimModel[];
}

export function readGoldenTrace(bytes: Uint8Array): GoldenTrace {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = String.fromCharCode(...bytes.subarray(0, 8));
  if (magic !== 'HBMTRACE') throw new Error('not a golden trace');
  const version = v.getUint32(8, true);
  if (version < 2 || version > 5) throw new Error(`trace version ${version} isn't supported`);

  const trace: GoldenTrace = {
    remap: [],
    snapshot: new Map(),
    frames: [],
    routineVtables: new Map(),
    routineInits: [],
    routineFrames: [],
    animStages: [],
    animModels: [],
  };
  let frame: TraceFrame | null = null;
  let at = v.getUint32(12, true);
  while (at + 8 <= bytes.length) {
    const type = v.getUint16(at, true);
    const len = v.getUint32(at + 4, true);
    const p = at + 8;
    if (p + len > bytes.length) break; // a truncated final record
    switch (type) {
      case 1: {
        const timer = p + 20 - 0x10; // the timer block starts at object +0x10
        frame = {
          frame: v.getUint32(p, true),
          paused: v.getUint8(p + 13) !== 0,
          skipped: v.getUint8(p + 14) !== 0,
          timeMultiplier: v.getFloat32(p + 16, true),
          sceneTicks: v.getInt32(timer + 0x48, true),
          sceneDelta: v.getFloat32(timer + 0x50, true),
          gameDelta: v.getFloat32(timer + 0x3c, true),
          geoms: [],
          events: [],
        };
        trace.frames.push(frame);
        break;
      }
      case 3: {
        const nameLength = v.getUint16(p + 88, true);
        const geom: TraceGeom = {
          frame: v.getUint32(p, true),
          context: v.getUint32(p + 4, true),
          ref: v.getUint32(p + 8, true),
          slot: v.getUint32(p + 12, true),
          parentRef: v.getUint32(p + 20, true),
          control: v.getUint32(p + 24, true),
          mat: Array.from({ length: 9 }, (_, i) => v.getFloat32(p + 28 + i * 4, true)),
          pos: [0, 1, 2].map((i) => v.getFloat32(p + 64 + i * 4, true)),
          gmsRef: v.getUint32(p + 84, true),
          name: String.fromCharCode(...bytes.subarray(p + 90, p + 90 + nameLength)),
        };
        if (geom.context === 1) trace.snapshot.set(geom.ref, geom);
        else frame?.geoms.push(geom);
        break;
      }
      case 8: {
        const n = v.getUint32(p + 4, true);
        trace.remap = Array.from({ length: n }, (_, i) => v.getUint32(p + 8 + i * 4, true));
        break;
      }
      case 15:
        frame?.events.push({
          routine: v.getUint32(p + 4, true),
          vtable: v.getUint32(p + 8, true),
          ownerRef: v.getUint32(p + 12, true),
          kind: v.getUint32(p + 16, true),
          command: v.getUint32(p + 20, true),
          data: v.getUint32(p + 24, true),
        });
        break;
      case 16:
        trace.routineVtables.set(v.getUint32(p + 4, true), v.getUint32(p + 8, true));
        break;
      case 19: {
        const slots: TraceAnimModel['slots'] = [];
        let at = p + 32;
        for (let i = v.getUint32(p + 28, true); i > 0 && at + 0x30 <= p + len; i--) {
          const nameLength = v.getUint16(at + 0x30, true);
          slots.push({
            frame: v.getFloat32(at + 4, true),
            blend: v.getFloat32(at + 0x10, true),
            mode: v.getUint32(at + 0x18, true),
            headerIndex: v.getInt32(at + 0x2c, true),
            clip: String.fromCharCode(...bytes.subarray(at + 0x32, at + 0x32 + nameLength)),
          });
          at += 0x32 + nameLength;
        }
        trace.animModels.push({
          frame: v.getUint32(p, true),
          model: v.getUint32(p + 12, true),
          geomRef: v.getUint32(p + 16, true),
          paletteSource: v.getUint32(p + 24, true),
          slots,
        });
        break;
      }
      case 21:
        trace.animStages.push({
          frame: v.getUint32(p, true),
          model: v.getUint32(p + 4, true),
          stage: v.getUint32(p + 8, true),
          count: v.getUint32(p + 12, true),
          bytes: bytes.subarray(p + 16, p + len),
        });
        break;
      case 17:
      case 20: {
        // routine_init carries the Init VA before the length.
        const n = type === 17 ? p + 20 : p + 16;
        const length = v.getUint32(n, true);
        const dump = {
          frame: v.getUint32(p, true),
          routine: v.getUint32(p + 4, true),
          vtable: v.getUint32(p + 8, true),
          ownerRef: v.getUint32(p + 12, true),
          bytes: bytes.subarray(n + 4, n + 4 + length),
        };
        (type === 17 ? trace.routineInits : trace.routineFrames).push(dump);
        break;
      }
    }
    at = p + len;
  }
  return trace;
}
