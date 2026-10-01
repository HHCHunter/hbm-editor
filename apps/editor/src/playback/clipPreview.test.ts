import { describe, expect, it } from 'vitest';
import type { AnimationClipDTO } from '@hbm/protocol';
import { chooseBaseClip } from './clipPreview';

const clip = (index: number, name: string, states: number, mask = 0x4): AnimationClipDTO => ({
  index,
  name,
  states,
  frames: 20,
  fps: 25,
  mask,
  blendFrames: 0,
  hasPoseOffset: false,
  boneIds: [],
});

const WHOLE = 0x1ff;

describe('choosing a clip to play under a partial one', () => {
  const clips = [
    clip(0, 'anim:Hero/Hero#Run_Forward', WHOLE),
    clip(1, 'anim:Hero/Hero#Stand_Do_Nothing', WHOLE),
    clip(2, 'anim:Hero/Hero_UB#UB_Punch_Gun', 0x1e6),
    clip(3, 'anim:Male_Reg/Male_Reg#Stand_Relaxed', WHOLE),
    clip(4, 'anim:Male_Reg/Smoking#UB_Smoking', 0x1e6),
  ];

  it('needs nothing under a whole-body clip', () => {
    expect(chooseBaseClip(clips[1]!, clips)).toBeNull();
  });

  it('needs nothing under a clip with no human state', () => {
    expect(chooseBaseClip(clip(9, 'anim:Hero/Hero#Bones_Only', 0, 0x2), clips)).toBeNull();
  });

  it('prefers an idle from the clip\u2019s own collection', () => {
    expect(chooseBaseClip(clips[2]!, clips)?.name).toBe('anim:Hero/Hero#Stand_Do_Nothing');
    expect(chooseBaseClip(clips[4]!, clips)?.name).toBe('anim:Male_Reg/Male_Reg#Stand_Relaxed');
  });

  it('falls back to any whole-body clip in the collection', () => {
    const noIdle = [clips[0]!, clips[2]!];
    expect(chooseBaseClip(clips[2]!, noIdle)?.name).toBe('anim:Hero/Hero#Run_Forward');
  });

  it('never reaches into another collection', () => {
    expect(chooseBaseClip(clips[2]!, [clips[2]!, clips[3]!])).toBeNull();
  });
});
