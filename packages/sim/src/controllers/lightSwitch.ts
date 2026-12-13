import { Routine } from '../routine';
import type { SimNode } from '../world';
import { AffectedByLightSwitch } from './lights';

const f32 = Math.fround;

/** ZMSG_REGISTER_SUBSCRIBER: fixed id, data points at the subscriber's ref. */
const MSG_SUBSCRIBE = 0x85c;

/** The first ZROOM from the geom up, itself included (ZBaseGeom::GetOwnerRoom 0x00032890, static geoms). */
function ownerRoom(node: SimNode): SimNode | null {
  for (let n: SimNode | null = node; n; n = n.parent) if (n.isA('ZROOM')) return n;
  return null;
}

/** A group's subtree in ZGROUP::RecurGetNext order, the group first. */
function* subtree(node: SimNode): Generator<SimNode> {
  yield node;
  for (const c of node.children) yield* subtree(c);
}

function lampRoutine(node: SimNode): AffectedByLightSwitch | null {
  const r = node.findRoutine('AffectedByLightSwitch');
  return r instanceof AffectedByLightSwitch ? r : null;
}

function addOnce(list: SimNode[], node: SimNode): void {
  if (!list.includes(node)) list.push(node);
}

/**
 * ZLightSwitch (lightswitch.cpp). A switch drives the lamps of its rooms and lists; the switches in
 * one group are friends, and the first to initialise becomes the parent that owns every list.
 *
 * Sources: ctor 0x001D0F50, AddOnGeoms/AddOffGeoms 0x001D14D0/0x001D1590, Init 0x001D1700, Init2
 * 0x001D1980, RemoveBrokenLights 0x001D0ED0, SendMessageToFriendSwitches 0x001D12B0, Toggle
 * 0x001D1B70, PostInit 0x001D2150 and FrameUpdate 0x001D2320 byte-matched; PopulateOnOffLists
 * 0x001D10E0 parked; Command 0x001D28B0 decoded from the exe.
 * Room light states, the switch sound, the ToggleLight action and the level controller's
 * notification aren't simulated.
 * Fields: m_AffectedRooms +0x34, m_bInitiallyOn +0x50, m_OnGeoms +0x54, m_OffGeoms +0x70.
 */
export class LightSwitch extends Routine {
  private affectedRooms: SimNode[] = [];
  private initiallyOn = false;
  private onGeoms: SimNode[] = [];
  private offGeoms: SimNode[] = [];
  private friends: SimNode[] = [];
  private parentSwitch: SimNode | null = null;
  /** m_List: the lamps (geoms with an AffectedByLightSwitch routine) still to be switched. */
  private lamps: SimNode[] = [];
  state = true;
  private allBroken = false;
  private mainPower = true;
  private readonly subscribers: number[] = [];
  private delay = f32(0.1);

  private switchOf(node: SimNode | null): LightSwitch | null {
    const r = node?.findRoutine('LightSwitch');
    return r instanceof LightSwitch ? r : null;
  }

  override init(): void {
    this.affectedRooms = this.refs(0x34);
    this.initiallyOn = this.bool(0x50);
    this.onGeoms = this.refs(0x54);
    this.offGeoms = this.refs(0x70);
    const room = ownerRoom(this.node);
    if (!this.parentSwitch) {
      // A room under the database root; the root itself (outside) isn't a scene node here.
      if (room) {
        addOnce(this.affectedRooms, room);
        const group = this.node.parent;
        for (const g of group ? subtree(group) : []) {
          if (g.isA('ZGROUP') || g.name.toLowerCase() === this.node.name.toLowerCase()) continue;
          if (this.switchOf(g)) addOnce(this.friends, g);
        }
        for (const f of this.friends) {
          const s = this.switchOf(f);
          if (s) s.parentSwitch = this.node;
        }
      }
      if (this.onGeoms.length) this.addGeoms(this.onGeoms, this.onGeoms);
      if (this.offGeoms.length) this.addGeoms(this.offGeoms, this.offGeoms);
    } else {
      const parent = this.switchOf(this.parentSwitch);
      if (!parent) return;
      if (!this.initiallyOn) parent.initiallyOn = false;
      if (this.affectedRooms.length) {
        for (const r of this.affectedRooms) addOnce(parent.affectedRooms, r);
        this.affectedRooms = [];
      }
      if (this.onGeoms.length) {
        parent.addGeoms(this.onGeoms, parent.onGeoms);
        this.onGeoms = [];
      }
      if (this.offGeoms.length) {
        parent.addGeoms(this.offGeoms, parent.offGeoms);
        this.offGeoms = [];
      }
    }
  }

  /** AddOnGeoms / AddOffGeoms: merge into our list and mark each lamp as taken. */
  private addGeoms(from: SimNode[], into: SimNode[]): void {
    for (const g of [...from]) {
      addOnce(into, g);
      const lamp = lampRoutine(g);
      if (lamp) lamp.claimed = true;
    }
  }

  override init2(): void {
    if (this.parentSwitch) return;
    this.gatherRoomLamps();
    // Lamps named in the On/Off lists move to m_List; plain geoms stay.
    for (const tab of [this.onGeoms, this.offGeoms]) {
      for (const g of [...tab]) {
        if (!lampRoutine(g)) continue;
        addOnce(this.lamps, g);
        tab.splice(tab.indexOf(g), 1);
      }
    }
    this.state = this.initiallyOn;
  }

  /**
   * PopulateOnOffLists 0x001D10E0: every lamp in an affected room that no switch has taken joins
   * m_List. It also enters the switch and its friends in each room's switch table (ZROOM +0xB8),
   * which isn't simulated.
   */
  private gatherRoomLamps(): void {
    this.lamps = [];
    for (const room of this.affectedRooms) {
      if (!room.isA('ZROOM')) continue;
      for (const g of subtree(room)) {
        const lamp = lampRoutine(g);
        if (!lamp || lamp.claimed) continue;
        addOnce(this.lamps, g);
        lamp.claimed = true;
      }
    }
  }

  /** RemoveBrokenLights 0x001D0ED0. */
  private removeBrokenLights(): void {
    this.lamps = this.lamps.filter((g) => !g.deleted && lampRoutine(g));
  }

  /**
   * Switch the lamps and geoms to the current state (PostInit, Command, and Toggle(oneOnly, force)
   * 0x001D1B70 with `oneOnly` for the delayed FrameUpdate, which takes each entry off its list as it
   * goes).
   */
  private apply(oneOnly: boolean): void {
    this.removeBrokenLights();
    const on = this.mainPower ? this.state : false;
    for (const g of oneOnly ? this.lamps.splice(0, 1) : this.lamps) lampRoutine(g)?.setState(on);
    for (const [tab, value] of [
      [this.onGeoms, on],
      [this.offGeoms, !on],
    ] as const) {
      for (let i = 0; i < tab.length; ) {
        const g = tab[i]!;
        if (g.deleted) {
          tab.splice(i, 1);
          continue;
        }
        AffectedByLightSwitch.setActive(this, g, value);
        if (oneOnly) {
          tab.splice(i, 1);
          break;
        }
        i++;
      }
    }
  }

  override postInit(): void {
    if (this.parentSwitch) return;
    if (!this.allBroken && this.mainPower) this.apply(false);
    this.sendToFriends(this.state ? 'ToggleOn' : 'ToggleOff', true);
  }

  override frameUpdate(): void {
    if (this.delay > 0) {
      this.delay = f32(this.delay - this.sim.clock.gameDelta);
      return;
    }
    if (!this.lamps.length) this.deactivateFrameUpdate();
    this.delay = f32(0.1);
    if (!this.allBroken && this.mainPower) this.apply(true);
  }

  /** SendMessageToFriendSwitches 0x001D12B0: a child goes through its parent. */
  private sendToFriends(name: string, asFriends: boolean): void {
    const message = asFriends && (name === 'ToggleOn' || name === 'ToggleOff') ? `${name}AsFriends` : name;
    const msg = this.sim.messageId(message);
    if (this.parentSwitch) {
      this.sim.sendCommand(this.parentSwitch, msg, null, null);
      return;
    }
    for (const f of this.friends) if (!f.deleted) this.sim.sendCommand(f, msg, null, null);
  }

  override command(msg: number, data: unknown): number {
    const is = (name: string) => msg === this.sim.messageId(name);
    if (this.parentSwitch) {
      if (is('ActivateDelayed') || is('DeactivateDelayed') || is('MainPowerOn') || is('MainPowerOff')) {
        this.sim.sendCommand(this.parentSwitch, msg, null, null);
      } else if (is('ToggleLight') || is('ToggleOn') || is('ToggleOff')) {
        this.sim.sendCommand(this.parentSwitch, msg, null, null);
      } else if (is('ToggleOnAsFriends')) this.state = true;
      else if (is('ToggleOffAsFriends')) this.state = false;
      return 0;
    }
    if (msg === MSG_SUBSCRIBE) {
      const ref = typeof data === 'number' ? data : 0;
      if (ref && !this.subscribers.includes(ref)) this.subscribers.push(ref);
    } else if (is('ActivateDelayed') || is('DeactivateDelayed')) {
      this.state = is('DeactivateDelayed');
      this.activateFrameUpdate(false);
    } else if (is('ToggleOn') || is('ToggleOff') || is('ToggleLight')) {
      if (is('ToggleLight')) this.state = !this.state;
      else {
        const on = is('ToggleOn');
        if (this.state === on) return 0;
        this.state = on;
      }
      if (!this.allBroken && this.mainPower) this.apply(false);
      this.sendToFriends(this.state ? 'ToggleOn' : 'ToggleOff', true);
    } else if (is('MainPowerOn')) {
      if (this.mainPower) return 0;
      this.mainPower = true;
      if (this.state && !this.allBroken) this.apply(false);
    } else if (is('MainPowerOff')) {
      if (!this.mainPower) return 0;
      this.mainPower = false;
      // Toggle 0x001D1B70 (all, even unpowered), then NotifyLevelControl(true) 0x001D2520, not simulated.
      if (this.state && !this.allBroken) this.apply(false);
    }
    return 0;
  }
}
