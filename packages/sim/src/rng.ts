// The two random sources the ambient controllers use.

/**
 * The engine's stream (ZSysInterface vt[61..63], 0x00052130/0x00052160/0x000521B0):
 * seed = seed·0x10DCD + 1, Rand = (seed >> 8) & 0x7FFF, RandFloat = Rand / 32767.
 */
export class EngineRandom {
  seed: number;
  constructor(seed = 0) {
    this.seed = seed >>> 0;
  }
  rand(): number {
    this.seed = (Math.imul(this.seed, 0x10dcd) + 1) >>> 0;
    return (this.seed >>> 8) & 0x7fff;
  }
  randFloat(): number {
    return Math.fround(this.rand() / 32767);
  }
}

/** The MSVC C runtime's rand(), which ZLightFlicker calls directly (0x00752220). */
export class CrtRandom {
  private holdrand: number;
  constructor(seed = 1) {
    this.holdrand = seed >>> 0;
  }
  rand(): number {
    this.holdrand = (Math.imul(this.holdrand, 214013) + 2531011) >>> 0;
    return (this.holdrand >>> 16) & 0x7fff;
  }
}
