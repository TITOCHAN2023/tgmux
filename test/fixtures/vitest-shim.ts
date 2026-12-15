/**
 * The few vitest APIs botmux's ported unit tests use (describe / it / expect), on node:test and
 * node:assert, so those tests stay as written in botmux (test/adapters-*.test.ts).
 */
import assert from 'node:assert/strict';
import { afterEach as nodeAfterEach, beforeEach as nodeBeforeEach, describe as nodeDescribe, it as nodeIt } from 'node:test';

export const describe = nodeDescribe;
export const beforeEach = nodeBeforeEach;
export const afterEach = nodeAfterEach;

type TestFn = (...args: any[]) => unknown;

/** vitest `it.each(rows)(name, fn)`: `%s`/`%i`/`%j` and `$key` placeholders in the name. */
function each(rows: readonly unknown[]) {
  return (name: string, fn: TestFn) => {
    rows.forEach((row, i) => {
      const args = Array.isArray(row) ? row : [row];
      let k = 0;
      let title = name.replace(/%[sdijo#%]/g, (m) => (m === '%%' ? '%' : m === '%#' ? String(i) : String(typeof args[k] === 'object' ? JSON.stringify(args[k++]) : args[k++])));
      if (row && typeof row === 'object' && !Array.isArray(row)) title = title.replace(/\$([A-Za-z_]\w*)/g, (_, key) => String((row as any)[key]));
      nodeIt(title, () => fn(...args) as any);
    });
  };
}

export const it = Object.assign((name: string, fn?: TestFn) => nodeIt(name, fn as any), { each, skip: nodeIt.skip, only: nodeIt.only, todo: nodeIt.todo });
export const test = it;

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

/** vitest toMatchObject: every key of `expected` matches recursively (arrays element-wise). */
function matchesObject(a: unknown, e: unknown): boolean {
  if (Array.isArray(e)) return Array.isArray(a) && a.length === e.length && e.every((x, i) => matchesObject(a[i], x));
  if (e && typeof e === 'object' && !(e instanceof RegExp)) {
    if (!a || typeof a !== 'object') return false;
    return Object.entries(e).every(([k, v]) => matchesObject((a as any)[k], v));
  }
  return looseEqual(a, e);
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
    toMatchObject: (b: unknown) => check(matchesObject(actual, b), `expected ${JSON.stringify(actual)} to match object ${JSON.stringify(b)}`),
    toHaveLength: (n: number) => check((actual as any)?.length === n, `expected length ${n}, got ${(actual as any)?.length}`),
  };
}

export function expect(actual: unknown) {
  return { ...matchers(actual, false), not: matchers(actual, true) };
}
