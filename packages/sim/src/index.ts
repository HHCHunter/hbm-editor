// Mission simulation: the engine's frame loop, event lists and routines, ported from the
// recompilation, running on a scene's loaded state. Pure TypeScript, like @hbm/formats.

export { SceneClock, TICKS_PER_SECOND, addSeconds, ftol, subtractSeconds, ticksToSeconds } from './clock';
export { CrtRandom, EngineRandom } from './rng';
export { EVENT, EventList, MSG, Routine, STATUS, type SimContext } from './routine';
export { CONTROL, SimNode, emptyChanges, type FrameChanges } from './world';
export { Simulation, type SimulationOptions } from './simulation';
export { TRANSFORM_FLOATS, notDrawn, updateWorldTransforms, vertAnimKey, worldTransforms } from './placement';
export { CONTROLLERS, createRoutine, isSimulated } from './controllers/registry';
export { rotateRows } from './controllers/spin';
export { AffectedByLightSwitch, LightFlicker, LightOnOff } from './controllers/lights';
export { LightSwitch } from './controllers/lightSwitch';
export { MatPosAnim, RunMatPosAnim } from './controllers/matPosAnim';
export { Pose, matrixToQuat, quatToMatrix, type AnimSlot, type QuatClip, type RigBone } from './animation/pose';
export { POSE_BLEND_OUT_RATE, blendOutPoseWeights, depackPose, poseRotationAndTranslation, type PoseClip } from './animation/facialPose';
export { BLINK_POSE_NAME, Blink, NO_POSE_ID } from './animation/blink';
export { STATE_GROUP_CHANNELS, blendHumanState, stateBlending, type StateBlending } from './animation/stateBlend';
export { ALL_STATE_GROUPS, STATE_GROUPS, STATE_ID_TO_POS, depackState, resetHumanState, type StateClip } from './animation/humanState';
export { STATE_FLOATS, stateFit, type HumanState, type StateFitRig } from './animation/stateFit';
export type { SeedNode, SeedRoutine, SeedValue, SeedVertAnim, SimSeed } from './seed/types';
