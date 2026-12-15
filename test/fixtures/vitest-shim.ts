/**
 * The few vitest APIs botmux's ported unit tests use (describe / it / expect), on node:test and
 * node:assert, so those tests stay as written in botmux (test/adapters-*.test.ts).
 */
import assert from 'node:assert/strict';
import { describe as nodeDescribe, it as nodeIt } from 'node:test';

export const describe = nodeDescribe;
export const it = nodeIt;
export const test = nodeIt;

function dropUndefined(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(dropUndefined);
  if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) if (x !== undefined) out[k] = dropUndefined(x);
    return out;
  }
  return v;
}

function looseEqual(a: unknown, b: unknown): boolean {
  try {
    assert.deepStrictEqual(dropUndefined(a), dropUndefined(b));
    return true;
  } catch {
    return false;
  }
}

function matchers(actual: unknown, negate: boolean) {
  const check = (ok: boolean, msg: string) => assert.ok(negate ? !ok : ok, (negate ? 'not ' : '') + msg);
  const deepOk = (b: unknown) => {
    try {
      assert.deepStrictEqual(actual, b);
      return true;
    } catch {
      return false;
    }
  };
  return {
    toBe: (b: unknown) => check(Object.is(actual, b), `expected ${String(actual)} to be ${String(b)}`),
    // vitest toEqual: recursive equality that ignores undefined properties.
    toEqual: (b: unknown) => check(looseEqual(actual, b), `expected ${JSON.stringify(actual)} to equal ${JSON.stringify(b)}`),
    toStrictEqual: (b: unknown) => check(deepOk(b), `expected ${JSON.stringify(actual)} to strictly equal ${JSON.stringify(b)}`),
    toBeNull: () => check(actual === null, `expected ${JSON.stringify(actual)} to be null`),
    toBeUndefined: () => check(actual === undefined, `expected ${JSON.stringify(actual)} to be undefined`),
    toBeDefined: () => check(actual !== undefined, 'expected a defined value'),
    toBeTruthy: () => check(!!actual, `expected ${JSON.stringify(actual)} to be truthy`),
    toBeFalsy: () => check(!actual, `expected ${JSON.stringify(actual)} to be falsy`),
    toMatch: (re: RegExp | string) => check(typeof actual === 'string' && (typeof re === 'string' ? actual.includes(re) : re.test(actual)), `expected ${JSON.stringify(actual)} to match ${String(re)}`),
    toContain: (x: unknown) => check((typeof actual === 'string' || Array.isArray(actual)) && (actual as any).includes(x), `expected ${JSON.stringify(actual)} to contain ${JSON.stringify(x)}`),
    toHaveLength: (n: number) => check((actual as any)?.length === n, `expected length ${n}, got ${(actual as any)?.length}`),
  };
}

export function expect(actual: unknown) {
  return { ...matchers(actual, false), not: matchers(actual, true) };
}
