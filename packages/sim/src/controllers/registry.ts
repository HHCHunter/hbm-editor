import { Routine, type SimContext } from '../routine';
import type { SeedRoutine } from '../seed/types';
import type { SimNode } from '../world';
import { AffectedByLightSwitch, LightFlicker, LightOnOff } from './lights';
import { LightSwitch } from './lightSwitch';
import { MatPosAnim } from './matPosAnim';
import { Spin } from './spin';
import { TimeOutDelete } from './timeOutDelete';
import { VertAnim } from './vertAnim';

type RoutineClass = new (sim: SimContext, node: SimNode, seed: SeedRoutine) => Routine;

/** Controllers the simulation implements, by PC class. Everything else runs as an inert routine. */
export const CONTROLLERS: Readonly<Record<string, RoutineClass>> = {
  CTimeOutDelete: TimeOutDelete,
  ZSpin: Spin,
  ZVertAnim: VertAnim,
  ZAffectedByLightSwitch: AffectedByLightSwitch,
  ZLightFlicker: LightFlicker,
  ZLightSwitch: LightSwitch,
  ZMatPosAnim: MatPosAnim,
  CLightOnOff: LightOnOff,
};

export function isSimulated(className: string | null): boolean {
  return !!className && className in CONTROLLERS;
}

export function createRoutine(sim: SimContext, node: SimNode, seed: SeedRoutine): Routine {
  const Class = seed.className ? CONTROLLERS[seed.className] : undefined;
  return Class ? new Class(sim, node, seed) : new Routine(sim, node, seed);
}
