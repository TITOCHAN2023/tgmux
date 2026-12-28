/**
 * The few vitest APIs botmux's ported unit tests use (describe / it / expect), on node:test and
 * node:assert, so those tests stay as written in botmux (test/adapters-*.test.ts).
 */
import assert from 'node:assert/strict';
import { mock as nodeMock, after as nodeAfter, afterEach as nodeAfterEach, before as nodeBefore, beforeEach as nodeBeforeEach, describe as nodeDescribe, it as nodeIt } from 'node:test';

export const describe = Object.assign((name: string, fn: () => void) => nodeDescribe(name, fn), {
  sequential: (name: string, fn: () => void) => nodeDescribe(name, fn),
  skip: nodeDescribe.skip,
  only: nodeDescribe.only,
  skipIf: (cond: unknown) => (name: string, fn: () => void) => (cond ? nodeDescribe.skip(name, fn) : nodeDescribe(name, fn)),
  runIf: (cond: unknown) => (name: string, fn: () => void) => (cond ? nodeDescribe(name, fn) : nodeDescribe.skip(name, fn)),
});
export const beforeEach = nodeBeforeEach;
export const afterEach = nodeAfterEach;
export const beforeAll = nodeBefore;
export const afterAll = nodeAfter;

type TestFn = (...args: any[]) => unknown;

/** vitest `it.each(rows)(name, fn)`: `%s`/`%i`/`%j` and `$key` placeholders in the name. */
function each(rows: readonly unknown[]) {
  return (name: string, fn: TestFn) => {
    rows.forEach((row, i) => {
      const args = Array.isArray(row) ? row : [row];
      let k = 0;
      let title = name.replace(/%[sdijo#%]/g, (m) => (m === '%%' ? '%' : m === '%#' ? String(i) : String(typeof args[k] === 'object' ? JSON.stringify(args[k++]) : args[k++])));
      if (row && typeof row === 'object' && !Array.isArray(row)) title = title.replace(/\$([A-Za-z_]\w*)/g, (_, key) => String((row as any)[key]));
      nodeIt(title, sqliteAware(() => fn(...args)) as any);
    });
  };
}

/** Cases that need `node:sqlite` (Node 22+) are skipped on older Node instead of failing. */
function sqliteAware(fn?: TestFn) {
  if (!fn) return fn;
  return async (t: any) => {
    try {
      await fn();
    } catch (e: any) {
      if (e?.code === 'ERR_UNKNOWN_BUILTIN_MODULE' && /sqlite/.test(String(e?.message))) return t.skip('node:sqlite needs Node 22+');
      throw e;
    }
  };
}

export const it = Object.assign((name: string, fn?: TestFn) => nodeIt(name, sqliteAware(fn) as any), {
  each,
  skip: nodeIt.skip,
  only: nodeIt.only,
  todo: nodeIt.todo,
  skipIf: (cond: unknown) => (name: string, fn?: TestFn) => (cond ? nodeIt.skip(name) : nodeIt(name, sqliteAware(fn) as any)),
  runIf: (cond: unknown) => (name: string, fn?: TestFn) => (cond ? nodeIt(name, sqliteAware(fn) as any) : nodeIt.skip(name)),
});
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

/** vitest `expect.any(Ctor)`: an asymmetric matcher inside toEqual / toMatchObject. */
/** Base of the asymmetric matchers (expect.any / objectContaining / stringMatching). */
abstract class Asym {
  abstract test(v: unknown): boolean;
}

class AnyOf extends Asym {
  constructor(readonly ctor: any) { super(); }
  test(v: unknown): boolean {
    const c = this.ctor;
    if (c === String) return typeof v === 'string' || v instanceof String;
    if (c === Number) return typeof v === 'number' || v instanceof Number;
    if (c === Boolean) return typeof v === 'boolean';
    if (c === Function) return typeof v === 'function';
    if (c === Object) return v !== null && typeof v === 'object';
    return v instanceof c;
  }
}

function hasAny(v: unknown): boolean {
  if (v instanceof Asym) return true;
  if (Array.isArray(v)) return v.some(hasAny);
  if (v && typeof v === 'object') return Object.values(v).some(hasAny);
  return false;
}

function anyEqual(a: unknown, e: unknown): boolean {
  if (e instanceof Asym) return e.test(a);
  if (Array.isArray(e)) return Array.isArray(a) && a.length === e.length && e.every((x, i) => anyEqual(a[i], x));
  if (e && typeof e === 'object') {
    if (!a || typeof a !== 'object') return false;
    const ka = Object.keys(a).filter((k) => (a as any)[k] !== undefined);
    const ke = Object.keys(e).filter((k) => (e as any)[k] !== undefined);
    return ka.length === ke.length && ke.every((k) => anyEqual((a as any)[k], (e as any)[k]));
  }
  return looseEqualPlain(a, e);
}

function looseEqual(a: unknown, b: unknown): boolean {
  if (hasAny(b)) return anyEqual(a, b);
  return looseEqualPlain(a, b);
}

function looseEqualPlain(a: unknown, b: unknown): boolean {
  try {
    assert.deepStrictEqual(dropUndefined(a), dropUndefined(b));
    return true;
  } catch {
    return false;
  }
}

/** vitest toMatchObject: every key of `expected` matches recursively (arrays element-wise). */
function matchesObject(a: unknown, e: unknown): boolean {
  if (e instanceof Asym) return e.test(a);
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
    toBeGreaterThan: (n: number) => check((actual as number) > n, `expected ${String(actual)} > ${n}`),
    toBeGreaterThanOrEqual: (n: number) => check((actual as number) >= n, `expected ${String(actual)} >= ${n}`),
    toHaveProperty: (k: string, v?: unknown) => check(actual != null && Object.prototype.hasOwnProperty.call(actual, k) && (v === undefined || looseEqual((actual as any)[k], v)), `expected property ${k}`),
    toBeLessThanOrEqual: (n: number) => check((actual as number) <= n, `expected ${String(actual)} <= ${n}`),
    toBeLessThan: (n: number) => check((actual as number) < n, `expected ${String(actual)} < ${n}`),
    toContainEqual: (x: unknown) => check(Array.isArray(actual) && actual.some((a) => looseEqual(a, x)), `expected ${JSON.stringify(actual)} to contain ${JSON.stringify(x)}`),
    toThrow: (m?: string | RegExp) => {
      let threw = false;
      let msg = '';
      try {
        (actual as () => unknown)();
      } catch (e: any) {
        threw = true;
        msg = String(e?.message ?? e);
      }
      const ok = threw && (m === undefined || (typeof m === 'string' ? msg.includes(m) : m.test(msg)));
      check(ok, `expected function to throw${m ? ` ${String(m)}` : ''}`);
    },
    toHaveBeenCalled: () => check(callsOf(actual).length > 0, 'expected the mock to have been called'),
    toHaveBeenCalledTimes: (n: number) => check(callsOf(actual).length === n, `expected ${n} calls, got ${callsOf(actual).length}`),
    toHaveBeenCalledWith: (...args: unknown[]) => check(callsOf(actual).some((c) => looseEqual(c, args)), `expected a call with ${JSON.stringify(args)}`),
    toHaveBeenCalledOnce: () => check(callsOf(actual).length === 1, `expected 1 call, got ${callsOf(actual).length}`),
    toHaveBeenCalledExactlyOnceWith: (...args: unknown[]) => check(callsOf(actual).length === 1 && looseEqual(callsOf(actual)[0], args), `expected exactly one call, with ${JSON.stringify(args)}`),
    toBeTypeOf: (type: string) => check(typeof actual === type, `expected a ${type}, got ${typeof actual}`),
    toHaveLength: (n: number) => check((actual as any)?.length === n, `expected length ${n}, got ${(actual as any)?.length}`),
  };
}

export function expect(actual: unknown) {
  // vitest `expect(promise).resolves.<matcher>(…)`: the matcher runs on the settled value.
  const resolves = new Proxy({}, { get: (_t, key: string) => async (...args: unknown[]) => (matchers(await (actual as Promise<unknown>), false) as any)[key](...args) });
  const rejects = new Proxy({}, { get: (_t, key: string) => async (...args: unknown[]) => {
    const e = await (actual as Promise<unknown>).then(() => assert.fail('expected the promise to reject'), (x) => x);
    return key === 'toThrow' ? (matchers(() => { throw e; }, false) as any).toThrow(...args) : (matchers(e, false) as any)[key](...args);
  } });
  return { ...matchers(actual, false), not: matchers(actual, true), resolves, rejects };
}

expect.any = (ctor: unknown) => new AnyOf(ctor);
class ObjectContaining extends Asym {
  constructor(readonly expected: object) { super(); }
  test(v: unknown): boolean { return matchesObject(v, this.expected); }
}
class StringMatching extends Asym {
  constructor(readonly pattern: string | RegExp) { super(); }
  test(v: unknown): boolean { return typeof v === 'string' && (typeof this.pattern === 'string' ? v.includes(this.pattern) : this.pattern.test(v)); }
}
class ArrayContaining extends Asym {
  constructor(readonly expected: unknown[]) { super(); }
  test(v: unknown): boolean { return Array.isArray(v) && this.expected.every((e) => v.some((x) => looseEqual(x, e))); }
}
expect.arrayContaining = (a: unknown[]) => new ArrayContaining(a);
expect.objectContaining = (o: object) => new ObjectContaining(o);
expect.stringMatching = (p: string | RegExp) => new StringMatching(p);

// ---- vi: the mock helpers the ported tests use (fn / spyOn / fake Date).
type MockFn = ((...args: unknown[]) => unknown) & {
  mock: { calls: unknown[][]; results: { type: 'return' | 'throw'; value: unknown }[] };
  mockImplementation(f: (...args: any[]) => unknown): MockFn;
  mockReturnValue(v: unknown): MockFn;
  mockResolvedValue(v: unknown): MockFn;
  mockRejectedValue(v: unknown): MockFn;
  getMockImplementation(): ((...args: any[]) => unknown) | undefined;
  mockRestore(): void;
};
function callsOf(f: unknown): unknown[][] {
  const calls = (f as MockFn | undefined)?.mock?.calls;
  assert.ok(Array.isArray(calls), 'expected a vi.fn() / vi.spyOn() mock');
  return calls;
}
function makeMock(impl?: (...args: any[]) => unknown, restore?: () => void): MockFn {
  let current = impl;
  const f = function (this: unknown, ...args: unknown[]) {
    f.mock.calls.push(args);
    try {
      const value = current ? current.apply(this, args) : undefined;
      f.mock.results.push({ type: 'return', value });
      return value;
    } catch (e) {
      f.mock.results.push({ type: 'throw', value: e });
      throw e;
    }
  } as MockFn;
  f.mock = { calls: [], results: [] };
  f.mockImplementation = (g) => { current = g; return f; };
  f.mockReturnValue = (v) => { current = () => v; return f; };
  f.mockResolvedValue = (v) => { current = () => Promise.resolve(v); return f; };
  f.mockRejectedValue = (v) => { current = () => Promise.reject(v); return f; };
  f.getMockImplementation = () => current;
  f.mockRestore = () => restore?.();
  return f;
}
const spies: MockFn[] = [];
export const vi = {
  fn: (impl?: (...args: any[]) => unknown) => makeMock(impl),
  spyOn<T extends object>(obj: T, key: keyof T & string): MockFn {
    const original = (obj as any)[key];
    const spy = makeMock((...args: unknown[]) => original.apply(obj, args), () => { (obj as any)[key] = original; });
    (obj as any)[key] = spy;
    spies.push(spy);
    return spy;
  },
  restoreAllMocks: () => { while (spies.length) spies.pop()!.mockRestore(); },
  useFakeTimers: () => { nodeMock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] } as any); },
  setSystemTime: (t: Date | number) => { nodeMock.timers.setTime(+t); },
  advanceTimersByTime: (ms: number) => { nodeMock.timers.tick(ms); },
  useRealTimers: () => { nodeMock.timers.reset(); },
};
