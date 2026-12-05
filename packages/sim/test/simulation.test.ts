import { describe, expect, it } from 'vitest';
import {
  CONTROL,
  EVENT,
  EventList,
  LightSwitch,
  Routine,
  SceneClock,
  SimNode,
  Simulation,
  addSeconds,
  ftol,
  notDrawn,
  updateWorldTransforms,
  worldTransforms,
  type SeedNode,
  type SeedRoutine,
  type SimContext,
  type SimSeed,
} from '../src';

const BASES: Record<string, string[]> = {
  ZROOM: ['ZROOM', 'ZGROUP', 'ZGEOM'],
  ZGROUP: ['ZGROUP', 'ZGEOM'],
  ZSTDOBJ: ['ZSTDOBJ', 'ZGEOM'],
};

function node(index: number, parent: number, name: string, className: string, routines: SeedRoutine[] = []): SeedNode {
  return {
    index,
    parent,
    name,
    className,
    bases: BASES[className] ?? [className],
    control: 0,
    mat: [0, 0, 1, 0, 1, 0, 1, 0, 0],
    pos: [0, 0, 0],
    prim: 0,
    vertAnim: null,
    routines,
  };
}

function routine(name: string, className: string, parts: Partial<SeedRoutine> = {}): SeedRoutine {
  return { name, className, routCases: EVENT.COMMAND, priority: 0, fields: {}, enums: {}, refs: {}, ...parts };
}

function seed(nodes: SeedNode[]): SimSeed {
  return { scene: 'test', nodes };
}

const inactive = (sim: Simulation, i: number) => (sim.nodes[i]!.control & CONTROL.INACTIVE) !== 0;

describe('clock', () => {
  it('adds seconds the way TIMETYPE does', () => {
    expect(addSeconds(0, 0.5)).toBe(512);
    expect(addSeconds(100, 0.001)).toBe(101);
    expect(ftol(-1.5)).toBe(-1);
  });

  it('stands still while paused and resumes where it stopped', () => {
    const clock = new SceneClock();
    for (let i = 0; i < 8; i++) clock.advance(1 / 16);
    expect(clock.ticks).toBe(512);
    clock.paused = true;
    for (let i = 0; i < 8; i++) clock.advance(1 / 16);
    expect(clock.ticks).toBe(512);
    clock.paused = false;
    for (let i = 0; i < 4; i++) clock.advance(1 / 16);
    expect(clock.ticks).toBe(768);
  });

  it('smooths the frame time and caps it at 0.1 s', () => {
    const clock = new SceneClock();
    // StepTime seeds the smoothed value with dt and then still blends it.
    const first = 0.3 * 0.05 + 0.7 * 0.05;
    clock.advance(0.05);
    expect(clock.gameDelta).toBe(Math.fround(first));
    clock.advance(0.15);
    expect(clock.gameDelta).toBe(Math.fround(0.3 * 0.15 + 0.7 * first));
    clock.advance(1);
    expect(clock.gameDelta).toBe(Math.fround(0.1));
  });

  it('keeps the scene and game deltas across a reset, as ClearTime does', () => {
    const clock = new SceneClock();
    clock.advance(0.05);
    clock.advance(0.05);
    const { delta, gameDelta } = clock;
    clock.reset();
    expect(clock.ticks).toBe(0);
    expect(clock.delta).toBe(delta);
    expect(clock.gameDelta).toBe(gameDelta);
  });
});

describe('event list', () => {
  class Recorder extends Routine {
    static order: string[] = [];
    override frameUpdate(): void {
      Recorder.order.push(this.name);
      if (this.name === 'self-stopping') this.deactivateFrameUpdate();
    }
  }

  it('runs higher priority lists first, newest first within a list, and survives self-removal', () => {
    const events = new EventList();
    const sim = { events } as unknown as SimContext;
    const owner = new SimNode(node(0, -1, 'owner', 'ZSTDOBJ'));
    const make = (name: string, priority: number) => {
      const r = new Recorder(sim, owner, routine(name, 'Recorder', { routCases: EVENT.FRAME, priority }));
      r.status = 5;
      r.changeEventActivity();
      return r;
    };
    make('low-old', 0);
    make('low-new', 0);
    make('self-stopping', 4);
    make('high', 8);
    const clock = new SceneClock();
    Recorder.order = [];
    events.frameUpdate(clock);
    expect(Recorder.order).toEqual(['high', 'self-stopping', 'low-new', 'low-old']);
    Recorder.order = [];
    events.frameUpdate(clock);
    expect(Recorder.order).toEqual(['high', 'low-new', 'low-old']);
  });
});

describe('CTimeOutDelete', () => {
  it('makes its owner inactive once the timeout passes', () => {
    const sim = new Simulation(
      seed([
        node(0, -1, 'Clip', 'ZGROUP', [
          routine('TimeOutDelete', 'CTimeOutDelete', { fields: { 0x30: 0.5, 0x36: true }, enums: { 0x38: 0 } }),
        ]),
        node(1, 0, 'Shell', 'ZSTDOBJ'),
      ]),
    );
    for (let i = 0; i < 4; i++) sim.step(0.1);
    expect(inactive(sim, 0)).toBe(false);
    for (let i = 0; i < 2; i++) sim.step(0.1);
    expect(inactive(sim, 0)).toBe(true);
    expect(inactive(sim, 1)).toBe(true);
  });
});

describe('ZSpin', () => {
  it('turns on screen at its speed in degrees, keeping the matrix a rotation about the axis', () => {
    // 6° per 1/60 s about Y is a full turn a second.
    const sim = new Simulation(
      seed([node(0, -1, 'Fan', 'ZSTDOBJ', [routine('Spin', 'ZSpin', { routCases: EVENT.COMMAND | EVENT.FRAME, fields: { 0x34: [0, 6, 0] } })])]),
      { everythingInView: false },
    );
    const fan = sim.nodes[0]!;
    sim.sendCommand(fan, 0x806, null, null);
    for (let i = 0; i < 64; i++) sim.step(1 / 256);
    // A quarter second: a quarter turn. Decoded, R = (J·A)ᵀ; row 0 of R is (cos θ, 0, sin θ).
    const m = fan.mat;
    const r = [m[6]!, m[3]!, m[0]!, m[7]!, m[4]!, m[1]!, m[8]!, m[5]!, m[2]!];
    expect(Math.abs(r[4]! - 1)).toBeLessThan(1e-5);
    expect(Math.abs(r[0]!)).toBeLessThan(1e-3);
    for (let row = 0; row < 3; row++) expect(Math.hypot(m[row * 3]!, m[row * 3 + 1]!, m[row * 3 + 2]!)).toBeCloseTo(1, 5);
  });
});

describe('placement', () => {
  it('composes world transforms from the stored matrices and hides subtrees the game does', () => {
    // The child is turned a quarter about Y (its +Z onto -X, stored rows reversed and transposed).
    const s = seed([node(0, -1, 'Parent', 'ZGROUP'), node(1, 0, 'Child', 'ZSTDOBJ'), node(2, 1, 'Leaf', 'ZSTDOBJ')]);
    s.nodes[0]!.pos = [5, 0, 0];
    s.nodes[1]!.mat = [-1, 0, 0, 0, 1, 0, 0, 0, 1];
    s.nodes[1]!.pos = [10, 0, 0];
    s.nodes[2]!.pos = [0, 0, 1];
    const sim = new Simulation(s);
    const world = worldTransforms(sim.nodes);
    const at = (i: number) => Array.from(world.subarray(i * 12 + 9, i * 12 + 12)).map((v) => Math.round(v * 1000) / 1000 + 0);
    expect(at(1)).toEqual([15, 0, 0]);
    expect(at(2)).toEqual([14, 0, 0]);

    sim.setPos(sim.nodes[0]!, [0, 0, 0]);
    expect(updateWorldTransforms(sim.nodes, world, [0])).toEqual([0, 1, 2]);
    expect(at(2)).toEqual([9, 0, 0]);

    sim.hide(sim.nodes[1]!, true);
    expect(Array.from(notDrawn(sim.nodes))).toEqual([0, 1, 1]);
  });
});

describe('light switches', () => {
  // A room with two switches in it and one lamp: the lamp's "on" bulb follows the switch, the
  // "off" bulb the opposite.
  function room(initiallyOn: boolean) {
    const lamp = routine('AffectedByLightSwitch', 'ZAffectedByLightSwitch', { refs: { 0x30: [3], 0x4c: [4] } });
    return new Simulation(
      seed([
        node(0, -1, 'Room', 'ZROOM'),
        node(1, 0, 'Switch_A', 'ZSTDOBJ', [routine('LightSwitch', 'ZLightSwitch', { fields: { 0x50: initiallyOn } })]),
        node(2, 0, 'Lamp', 'ZGROUP', [lamp]),
        node(3, 2, 'Bulb_ON', 'ZSTDOBJ'),
        node(4, 2, 'Bulb_OFF', 'ZSTDOBJ'),
        node(5, 0, 'Switch_B', 'ZSTDOBJ', [routine('LightSwitch', 'ZLightSwitch', { fields: { 0x50: true } })]),
      ]),
    );
  }

  it('gathers the room lamps and applies the initial state at load', () => {
    const off = room(false);
    expect([inactive(off, 3), inactive(off, 4)]).toEqual([true, false]);
    const on = room(true);
    expect([inactive(on, 3), inactive(on, 4)]).toEqual([false, true]);
  });

  it('toggles through either switch and keeps the friends in step', () => {
    const sim = room(false);
    sim.send(sim.nodes[5]!, 'ToggleOn');
    expect([inactive(sim, 3), inactive(sim, 4)]).toEqual([false, true]);
    const states = [1, 5].map((i) => {
      const r = sim.nodes[i]!.findRoutine('LightSwitch');
      return r instanceof LightSwitch ? r.state : null;
    });
    expect(states).toEqual([true, true]);
    sim.send(sim.nodes[1]!, 'ToggleLight');
    expect([inactive(sim, 3), inactive(sim, 4)]).toEqual([true, false]);
  });

  it('switches one lamp per tenth of a second when delayed', () => {
    const sim = room(true);
    sim.send(sim.nodes[1]!, 'ActivateDelayed');
    sim.step(0.05);
    expect(inactive(sim, 3)).toBe(false);
    for (let i = 0; i < 3; i++) sim.step(0.05);
    expect(inactive(sim, 3)).toBe(true);
  });
});
