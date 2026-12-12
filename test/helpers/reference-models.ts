/**
 * Independent, side-effect-free re-implementations of both algorithms. The Lua scripts must agree
 * with these on every step of arbitrary request sequences (differential testing).
 */
export interface Decision {
  allowed: boolean;
  remaining: number;
}

/** Lua's tostring() keeps 14 significant digits; the model mirrors that so stored state matches. */
const luaRound = (n: number): number => Number(n.toPrecision(14));

export class TokenBucketModel {
  private tokens: number;
  private ts: number | null = null;

  constructor(
    private readonly capacity: number,
    private readonly windowSeconds: number,
  ) {
    this.tokens = capacity;
  }

  request(nowMs: number): Decision {
    const windowMs = this.windowSeconds * 1000;
    if (this.ts === null) this.ts = nowMs;
    const elapsed = Math.max(0, nowMs - this.ts);
    let tokens = Math.min(this.capacity, this.tokens + (elapsed * this.capacity) / windowMs);
    let allowed = false;
    if (tokens >= 1 - 1e-9) {
      tokens = Math.max(0, tokens - 1);
      allowed = true;
    }
    this.tokens = luaRound(tokens);
    this.ts = nowMs;
    return { allowed, remaining: Math.floor(tokens) };
  }
}

export class SlidingWindowModel {
  private log: number[] = [];

  constructor(
    private readonly limit: number,
    private readonly windowSeconds: number,
  ) {}

  request(nowMs: number): Decision {
    const windowMs = this.windowSeconds * 1000;
    this.log = this.log.filter((t) => t > nowMs - windowMs); // ZREMRANGEBYSCORE 0..now-window is inclusive
    let allowed = false;
    if (this.log.length < this.limit) {
      this.log.push(nowMs);
      allowed = true;
    }
    return { allowed, remaining: this.limit - this.log.length };
  }
}

/** Small deterministic PRNG so failures are reproducible from the seed. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
