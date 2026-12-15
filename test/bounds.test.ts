import { describe, it, should } from '@paulmillr/jsbt/test.js';
import { deepStrictEqual, ok, throws } from 'node:assert';
import { ModuleGraph, toJs, toMod, toWasm } from '../src/codegen.ts';
import { exec } from '../src/js.ts';
import { array, Module } from '../src/module.ts';
import { toRuntime } from '../src/runtime.ts';
import { getRuntimeTypeMod } from './utils.ts';

describe('Memory view bounds', () => {
  it('slice uses exclusive end points and range still uses length', () => {
    const mod = new Module('slices')
      .mem('buf', array('u32', {}, 4))
      .fn('run', ['u32', 'u32'], 'void', (f, start, end) => {
        const buf = f.memory.buf;
        buf.slice().as8().fill(1);
        buf.slice(undefined, 1).as8().fill(2);
        buf.slice(start, end).as8().fill(3);
        buf.slice(end).as8().fill(4);
        buf.range(2, 1).as8().fill(5);
        buf.slice(4, 4).as8().zero();
      });
    for (const out of [exec(toJs(mod)), exec(toWasm(mod)), toRuntime(getRuntimeTypeMod, mod)()]) {
      out.run(1, 3);
      deepStrictEqual(
        out.segments.buf,
        Uint8Array.from([2, 3, 5, 4].flatMap((x) => Array(4).fill(x)))
      );
    }
  });
  it('copies the smaller of two dynamic slices, including overlapping views', () => {
    const mod = new Module('sliceCopy')
      .mem('buf', array('u32', {}, 4))
      .fn('run', ['u32', 'u32'], 'void', (f, start, end) => {
        const bytes = f.memory.buf.as8();
        bytes
          .slice(start, end)
          .copyFrom(bytes.slice(0, f.types.u32.add(start, f.types.u32.const(2))));
      });
    for (const out of [
      exec(toJs(mod, { checkBounds: true })),
      exec(toWasm(mod, { checkBounds: true })),
      toRuntime(getRuntimeTypeMod, mod)(),
    ]) {
      for (const [start, end] of [
        [4, 12],
        [8, 11],
        [14, 14],
      ]) {
        const expected = Uint8Array.from({ length: 16 }, (_, i) => i);
        out.segments.buf.set(expected);
        out.run(start, end);
        expected.copyWithin(start, 0, Math.min(start + 2, end - start));
        deepStrictEqual(out.segments.buf, expected);
      }
    }
  });
  it('rejects invalid static slice endpoints', () => {
    for (const [a, b] of [
      [-1, 2],
      [3, 2],
      [2, 5],
      [0, 1.5],
    ]) {
      const mod = new Module('badSlice')
        .mem('buf', array('u32', {}, 4))
        .fn('run', [], 'void', (f) => {
          f.memory.buf.slice(a, b);
        });
      throws(() => toWasm(mod), /invalid|out-of-bounds/);
    }
  });
  for (const compile of [toWasm, toJs]) {
    const error = compile === toWasm ? WebAssembly.RuntimeError : RangeError;
    it(compile.name + ' checks the actual access and keeps unchecked output unchanged', () => {
      const mod = new Module('bounds')
        .mem('before', array('u32', {}, 4))
        .mem('buf', array('u32', {}, 4))
        .mem('after', array('u32', {}, 4))
        .fn('read', ['u32'], 'u32', (f, i) => f.memory.buf[i].get())
        .fn('store', ['u32', 'u32'], 'void', (f, i, enabled) => {
          const dst = f.memory.buf[i];
          f.ifElse(enabled, [], () => {
            dst.set(f.types.u32.const(42));
          });
        })
        .fn('wide', ['u32'], 'u32', (f, i) => f.memory.buf.as8()[i].read('u32'))
        .fn('row', ['u32', 'u32'], 'u32', (f, i, stride) =>
          f.memory.buf.reshape(i, stride)[i][0].get()
        );
      if (compile === toWasm)
        mod.fn('atomic', ['u32'], 'u32', (f, i) => f.memory.buf[i].atomics.load());
      deepStrictEqual(compile(mod), compile(mod, { checkBounds: false }));
      const out = exec(compile(mod, { checkBounds: true }));
      out.store(3, 1);
      deepStrictEqual(out.read(3), 42);
      deepStrictEqual(out.wide(12), 42);
      if (compile === toWasm) {
        deepStrictEqual(out.atomic(3), 42);
        throws(() => out.atomic(4), error);
      }
      deepStrictEqual(out.row(1, 3), 42);
      throws(() => out.row(2, 0x20000000), error);
      throws(() => out.wide(13), error);
      const before = out.memory.slice();
      for (const i of [4, 0x40000000, 0xffffffff]) {
        out.store(i, 0);
        throws(() => out.read(i), error);
        throws(() => out.store(i, 1), error);
      }
      deepStrictEqual(out.memory, before);
    });
    it(compile.name + ' checks both copy endpoints, ranges and byte lengths before writing', () => {
      const mod = new Module('bulk')
        .mem('a', array('u32', {}, 4))
        .mem('b', array('u32', {}, 4))
        .fn('copy', ['u32', 'u32', 'u32'], 'void', (f, i, j, len) => {
          f.memory.b.as8().slice(i).copyFrom(f.memory.a.as8().slice(j), len);
        })
        .fn('fill', ['u32', 'u32', 'u32'], 'void', (f, i, n, len) => {
          f.memory.a.as8().range(i, n).fill(5, len);
        })
        .fn('slice', ['u32', 'u32'], 'void', (f, i, end) => {
          f.memory.a.slice(i, end).as8().zero();
        });
      const out = exec(compile(mod, { checkBounds: true }));
      out.fill(12, 4, 4);
      out.copy(12, 12, 4);
      out.copy(16, 16, 0);
      out.slice(4, 4);
      deepStrictEqual(out.segments.b.slice(12), new Uint8Array(4).fill(5));
      const before = out.memory.slice();
      for (const args of [
        [12, 13, 4],
        [13, 12, 4],
        [0, 0, 0xffffffff],
        [17, 0, 0],
      ])
        throws(() => out.copy(...args), error);
      for (const args of [
        [13, 4, 1],
        [1, 1, 2],
        [1, 0xffffffff, 0],
        [16, 0, 1],
      ])
        throws(() => out.fill(...args), error);
      for (const args of [
        [3, 2],
        [4, 5],
        [0, 0x40000000],
      ])
        throws(() => out.slice(...args), error);
      deepStrictEqual(out.memory, before);
    });
    it(compile.name + ' checks the last SIMD lane before the first store', () => {
      const mod = new Module('lanes')
        .mem('buf', array('u32', {}, 5))
        .fn('run', ['u32'], 'void', (f, i) => {
          const buf = f.memory.buf.lanes(4);
          buf[i].set(buf[0].get());
        });
      const out = exec(compile(mod, { checkBounds: true, useSIMD: true }));
      out.segments.buf[0] = 42;
      out.run(1);
      deepStrictEqual(out.segments.buf[4], 42);
      const before = out.memory.slice();
      throws(() => out.run(2), error);
      deepStrictEqual(out.memory, before);
    });
  }

  it('toRuntime traps on linear-memory OOB in fill/copyFrom instead of silently clamping', () => {
    const mod = new Module('rtLinear')
      .mem('buf', array('u32', {}, 4))
      .fn('fillOob', ['u32', 'u32'], 'void', (f, start, len) => {
        f.memory.buf.as8().slice(start).fill(0xaa, len);
      })
      .fn('copyOob', ['u32', 'u32', 'u32'], 'void', (f, dst, src, len) => {
        f.memory.buf.as8().slice(dst).copyFrom(f.memory.buf.as8().slice(src), len);
      });
    const out = toRuntime(getRuntimeTypeMod, mod)();
    out.fillOob(12, 4);
    deepStrictEqual(out.segments.buf.slice(12), new Uint8Array(4).fill(0xaa));
    const before = out.memory.slice();
    // Previously Uint8Array.fill/copyWithin silently clamped start+len > 16.
    throws(() => out.fillOob(12, 8), RangeError);
    throws(() => out.fillOob(16, 1), RangeError);
    throws(() => out.copyOob(12, 0, 8), RangeError);
    throws(() => out.copyOob(0, 12, 8), RangeError);
    deepStrictEqual(out.memory, before);
  });

  it('toRuntime honors checkBounds across segments before mutating memory', () => {
    const mod = new Module('rtSegBounds')
      .mem('a', array('u32', {}, 4))
      .mem('b', array('u32', {}, 5))
      .fn('readA', ['u32'], 'u32', (f, i) => f.memory.a[i].get())
      .fn('writeA', ['u32'], 'void', (f, i) => void f.memory.a[i].set(f.types.u32.const(7)))
      .fn('fillA', ['u32', 'u32'], 'void', (f, start, len) => {
        f.memory.a.as8().slice(start).fill(9, len);
      })
      .fn('copyBA', ['u32', 'u32', 'u32'], 'void', (f, dst, src, len) => {
        f.memory.b.as8().slice(dst).copyFrom(f.memory.a.as8().slice(src), len);
      })
      .fn('lanesB', ['u32'], 'void', (f, i) => {
        const buf = f.memory.b.lanes(4);
        buf[i].set(buf[0].get());
      });
    const out = toRuntime(getRuntimeTypeMod, mod, { checkBounds: true })();
    out.writeA(3);
    deepStrictEqual(out.readA(3), 7);
    out.segments.b[0] = 42;
    out.lanesB(1);
    deepStrictEqual(out.segments.b[4], 42);
    const before = out.memory.slice();
    throws(() => out.readA(4), RangeError);
    throws(() => out.writeA(4), RangeError);
    throws(() => out.fillA(12, 8), RangeError);
    throws(() => out.copyBA(0, 12, 8), RangeError);
    throws(() => out.lanesB(2), RangeError);
    deepStrictEqual(out.memory, before);
  });

  it('atomicOp barriers all memory segments like atomic.fence', () => {
    const mod = new Module('atomicBarrier')
      .mem('data', array('u32', {}, 4))
      .mem('flag', array('u32', {}, 1))
      .fn('releaseAndAcquire', [], 'u32', (f) => {
        const { u32 } = f.types;
        f.memory.data[0].set(u32.const(42));
        f.memory.flag[0].atomics.store(u32.const(1));
        const seen = f.memory.flag[0].atomics.load();
        return u32.add(seen, f.memory.data[0].get());
      });
    const { memory } = toMod(mod, { useThreads: true });
    const mg = new ModuleGraph(mod.name, memory, mod, { useThreads: true });
    mg.addFn('releaseAndAcquire', mod.functions.releaseAndAcquire);
    let dataStoreIdx: string | undefined;
    let atomicStoreStrong: string[] | undefined;
    let atomicLoadIdx: string | undefined;
    let dataLoadStrong: string[] | undefined;
    mg.ops.iter((node, idx) => {
      if (node.kind !== 'op') return;
      if (node.op === 'store' && node.opts.name === 'data') dataStoreIdx = idx;
      if (node.op === 'atomic.store' && node.opts.name === 'flag')
        atomicStoreStrong = node.opts.strong;
      if (node.op === 'atomic.load' && node.opts.name === 'flag') atomicLoadIdx = idx;
      if (node.op === 'load' && node.opts.name === 'data') dataLoadStrong = node.opts.strong;
    });
    ok(dataStoreIdx && atomicStoreStrong?.includes(dataStoreIdx));
    ok(atomicLoadIdx && dataLoadStrong?.includes(atomicLoadIdx));
  });

  it('checkBounds traps on doN1 with count 0 across toWasm, toJs, and toRuntime', () => {
    const mod = new Module('doN1Guard')
      .mem('buf', array('u32', {}, 1))
      .fn('run', ['u32'], 'u32', (f, n) => {
        const { u32 } = f.types;
        const [sum] = f.doN1([u32.const(0)], n, (_i, acc) => {
          f.memory.buf[0].set(u32.add(f.memory.buf[0].get(), u32.const(1)));
          return [u32.add(acc, u32.const(1))];
        });
        return sum;
      });
    for (const [out, err] of [
      [exec(toWasm(mod, { checkBounds: true })), WebAssembly.RuntimeError],
      [exec(toJs(mod, { checkBounds: true })), RangeError],
      [toRuntime(getRuntimeTypeMod, mod, { checkBounds: true })(), RangeError],
    ] as const) {
      deepStrictEqual(out.run(1), 1);
      deepStrictEqual(out.run(3), 3);
      const before = out.memory.slice();
      throws(() => out.run(0), err);
      deepStrictEqual(out.memory, before);
    }
  });
});
should.runWhen(import.meta.url);
