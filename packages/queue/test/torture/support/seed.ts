// Everything random in the torture tests comes from one seed, printed by every file and
// settable with TORTURE_SEED to replay the same choices.
import { randomInt } from 'node:crypto';

export const SEED = Number(process.env.TORTURE_SEED ?? randomInt(1, 2 ** 31));

/** mulberry32, with its own stream per label so that tests do not depend on their order. */
export function rng(label: string, seed = SEED) {
  let state = seed >>> 0;
  for (const character of label) state = (Math.imul(state, 31) + character.charCodeAt(0)) >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return Object.assign(next, {
    between: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
  });
}
