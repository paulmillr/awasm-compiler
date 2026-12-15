import { describe, it } from '@paulmillr/jsbt/test.js';
import { hex } from '@scure/base';
import { deepStrictEqual, throws } from 'node:assert';
import { ModuleGraph, toJs, toMod, toWasm } from '../src/codegen.ts';
import { exec } from '../src/js.ts';
import { Module, array, struct } from '../src/module.ts';

// Target tests for optimizer work that needs exact structural assertions.
describe('Optimizer target tests', () => {
  const baseOpts = { noRuntime: true, optimize: false, wasmBlockType: true };
  const compilers = [
    ['js', toJs],
    ['wasm', toWasm],
  ] as const;
  const binaryCases = [
    [5, 0],
    [5, 1],
    [0, 0],
    [0, 1],
  ];
  const nestedCases = [
    [5, 0, 0],
    [5, 1, 0],
    [5, 1, 1],
  ];
  const graph = (name: string) => new ModuleGraph(name, {}, new Module(name), {});
  const instructions = (...rows: string[]) => rows.flatMap((row) => row.split('|'));
  const formatted = (...rows: string[]) => `${instructions(...rows).join('\n')}\n`;
  const runBoth = (mod: Module, cases: number[][], opts = {}) => {
    const res = [];
    for (const [target, compile] of compilers) {
      const out = exec(compile(mod, { ...baseOpts, ...opts }));
      for (const args of cases) res.push({ target, args, value: out.run(...args) });
    }
    return res;
  };
  const both = (cases: number[][], values: number[]) =>
    compilers.flatMap(([target]) => cases.map((args, i) => ({ target, args, value: values[i] })));
  const blockStateChurn = () =>
    new Module('block_state_churn').fn('same', ['u32'], 'u32', (f, x) => {
      const { u32 } = f.types;
      let y = x;
      [y] = f.block([y], (y) => {
        f.brIf(0, u32.eqz(x), y);
        return [y];
      });
      return y;
    });

  it('block no-op state does not emit JS or Wasm saved-state assignments', () => {
    const mod = blockStateChurn();
    const opts = { optimize: false, noRuntime: true } as any;
    const rawOpts = { ...opts, optBlockState: true };
    const generated = toJs(mod, opts);
    const out = exec(generated);
    deepStrictEqual([out.same(0), out.same(7)], [0, 7]);
    const wasmFn = toMod(mod, rawOpts).wasmMod.functions.find((fn) => fn.name === 'same');
    deepStrictEqual(
      {
        jsAssignments: generated.raw.match(/s\d+ = v\d+;/g) || [],
        wasmLocals: wasmFn?.locals || [],
        wasmLocalSets: (wasmFn?.instructions || []).filter((i) => i.TAG === 'local.set'),
      },
      {
        jsAssignments: [],
        wasmLocals: [],
        wasmLocalSets: [],
      }
    );
  });

  it('block no-op state can keep old saved-state lowering when disabled', () => {
    const mod = blockStateChurn();
    const opts = { optimize: false, noRuntime: true, optBlockState: false } as any;
    const generated = toJs(mod, opts);
    const out = exec(generated);
    deepStrictEqual([out.same(0), out.same(7)], [0, 7]);
    const wasmFn = toMod(mod, opts).wasmMod.functions.find((fn) => fn.name === 'same');
    deepStrictEqual(
      {
        jsAssignments: generated.raw.match(/s\d+ = v\d+;/g) || [],
        wasmLocals: wasmFn?.locals || [],
        wasmLocalSets: (wasmFn?.instructions || []).filter((i) => i.TAG === 'local.set'),
      },
      {
        jsAssignments: ['s0 = v0;'],
        wasmLocals: [{ type: 'i32', count: 1 }],
        wasmLocalSets: [{ TAG: 'local.set', data: 1n }],
      }
    );
  });

  it('public Wasm defaults keep saved block state while JS keeps passthrough', () => {
    const opts = { optimize: false, noRuntime: true } as any;
    const wasmOpts = { ...opts, wasmBlockType: true };
    const wasm = toWasm(blockStateChurn(), wasmOpts).raw;
    const wasmSaved = toWasm(blockStateChurn(), { ...wasmOpts, optBlockState: false }).raw;
    const wasmPassthrough = toWasm(blockStateChurn(), { ...wasmOpts, optBlockState: true }).raw;
    const js = toJs(blockStateChurn(), opts).raw;
    const jsSaved = toJs(blockStateChurn(), { ...opts, optBlockState: false }).raw;
    const jsPassthrough = toJs(blockStateChurn(), { ...opts, optBlockState: true }).raw;
    // Multi-value Wasm keeps saved-state form by default while JS keeps passthrough.
    // Explicit options must continue to override both defaults.
    deepStrictEqual(wasm, wasmSaved);
    throws(() => deepStrictEqual(wasm, wasmPassthrough));
    deepStrictEqual(js, jsPassthrough);
    throws(() => deepStrictEqual(js, jsSaved));
  });

  it('ModuleGraph reuses duplicate pure op nodes on creation by default', () => {
    const mg = graph('reuse_edges');
    const ids: string[] = [];
    mg.subgraph(
      'function',
      'main',
      { inputs: [], outputs: [], memOps: {}, opts: {}, embedFns: {}, embedPos: 0 },
      () => {
        const { u32 } = mg.types;
        const oneA = u32.const(1);
        const oneB = u32.const(1);
        const addA = u32.add(oneA, oneB);
        const addB = u32.add(oneA, oneB);
        const addC = u32.add(oneB, oneA);
        ids.push(oneA.idx, oneB.idx, addA.idx, addB.idx, addC.idx);
      }
    );
    mg.subgraph(
      'function',
      'other',
      { inputs: [], outputs: [], memOps: {}, opts: {}, embedFns: {}, embedPos: 0 },
      () => {
        const { u32 } = mg.types;
        const oneA = u32.const(1);
        const oneB = u32.const(1);
        const addA = u32.add(oneA, oneB);
        const addB = u32.add(oneA, oneB);
        const addC = u32.add(oneB, oneA);
        ids.push(oneA.idx, oneB.idx, addA.idx, addB.idx, addC.idx);
      }
    );
    deepStrictEqual(ids, ['0.0', '0.0', '0.1', '0.1', '0.1', '1.0', '1.0', '1.1', '1.1', '1.1']);
  });

  it('construction CSE keeps reusing nodes after rewrite starts', () => {
    const mg = graph('reuse_phase');
    const ids: string[] = [];
    mg.addFn('before', {
      inputs: [],
      cb() {
        const { u32 } = mg.types;
        const one = u32.const(1);
        ids.push(one.idx, u32.const(1).idx);
        return one;
      },
    });
    mg.rewrite({ optimize: false });
    mg.ops.scope('0', () => {
      const { u32 } = mg.types;
      ids.push(u32.const(1).idx);
    });
    mg.addFn('after', {
      inputs: [],
      cb() {
        const { u32 } = mg.types;
        ids.push(u32.const(1).idx, u32.const(1).idx);
        return u32.const(1);
      },
    });
    deepStrictEqual(ids, ['0.0', '0.0', '0.0', '1.0', '1.0']);
  });

  it('construction CSE keeps scope-local duplicate ops separate', () => {
    const mg = graph('reuse_scope');
    const ids: string[] = [];
    mg.subgraph(
      'function',
      'main',
      { inputs: [], outputs: [], memOps: {}, opts: {}, embedFns: {}, embedPos: 0 },
      () => {
        const { u32 } = mg.types;
        const top = u32.const(1);
        mg.subgraph('block', '', { args: [], outputs: [], opts: {}, shape: undefined }, () => {
          ids.push(top.idx, u32.const(1).idx, u32.const(1).idx);
        });
      }
    );
    deepStrictEqual(ids, ['0.0', '0.1.0', '0.1.0']);
  });

  it('construction CSE applies to direct TreeDAG add sites', () => {
    const mg = graph('reuse_direct_add');
    const ids: string[] = [];
    mg.subgraph(
      'function',
      'main',
      { inputs: [], outputs: [], memOps: {}, opts: {}, embedFns: {}, embedPos: 0 },
      () => {
        const node = {
          kind: 'op' as const,
          type: 'u32' as const,
          op: 'const',
          args: [],
          opts: { value: 1, type: 'u32' },
        };
        ids.push(mg.ops.add(node), mg.ops.add({ ...node, opts: { ...node.opts } }));
      }
    );
    deepStrictEqual(ids, ['0.0', '0.0']);
  });

  it('construction CSE survives generated code lowering', () => {
    const mod = new Module('reuse_lowering').fn('run', ['u32'], 'u32', (f, x) =>
      f.types.u32.add(f.types.u32.rotl(x, 7), f.types.u32.rotl(x, 7))
    );
    const out = exec(toJs(mod, { noRuntime: true }));
    deepStrictEqual(out.run(0x12345678), 878082066);
  });

  it('construction CSE merges same memory reads with the same parent write', () => {
    let mg: ModuleGraph | undefined;
    const mod = new Module('mem_read_cse')
      .mem('state', array('u32', {}, 1))
      .fn('run', ['u32'], 'u32', (f, x) => {
        mg = f.rawFn;
        f.memory.state[0].set(x);
        const a = f.memory.state[0].get();
        const b = f.memory.state[0].get();
        return f.types.u32.add(a, b);
      });
    toMod(mod, { optimize: false } as any);
    deepStrictEqual(
      mg!.ops.format(),
      formatted(
        ': module.mem_read_cse|0: function.run(u32, outputs=0.4)|' +
          '0.0: u32.arg(pos=0)|0.1: u32.const(value=0, type=u32)',
        '0.2: u32.store(0.1, 0.0, align=32, size=undefined, lane=undefined, ' +
          'name=state, strong=, rawOffset=true, offset=0, weak=, isMut=true)',
        '0.3: u32.load(0.1, align=32, size=undefined, lane=undefined, src=undefined, ' +
          'name=state, strong=0.2, rawOffset=true, offset=0)',
        '0.4: u32.add(0.3, 0.3)'
      )
    );
  });

  it('construction CSE merges consecutive identical memory writes', () => {
    let mg: ModuleGraph | undefined;
    const mod = new Module('mem_write_cse')
      .mem('state', array('u32', {}, 1))
      .fn('run', ['u32'], 'u32', (f, x) => {
        mg = f.rawFn;
        f.memory.state[0].set(x);
        f.memory.state[0].set(x);
        return x;
      });
    toMod(mod, { optimize: false } as any);
    deepStrictEqual(
      mg!.ops.format(),
      formatted(
        ': module.mem_write_cse|0: function.run(u32, outputs=0.0)|' +
          '0.0: u32.arg(pos=0)|0.1: u32.const(value=0, type=u32)',
        '0.2: u32.store(0.1, 0.0, align=32, size=undefined, lane=undefined, ' +
          'name=state, strong=, rawOffset=true, offset=0, weak=, isMut=true)'
      )
    );
  });

  it('construction CSE keeps memory writes split across intervening reads', () => {
    let mg: ModuleGraph | undefined;
    const mod = new Module('mem_write_read_barrier')
      .mem('state', array('u32', {}, 1))
      .fn('run', ['u32'], 'u32', (f, x) => {
        mg = f.rawFn;
        f.memory.state[0].set(x);
        const y = f.memory.state[0].get();
        f.memory.state[0].set(x);
        return y;
      });
    toMod(mod, { optimize: false } as any);
    deepStrictEqual(
      mg!.ops.format(),
      formatted(
        ': module.mem_write_read_barrier|0: function.run(u32, outputs=0.3)|' +
          '0.0: u32.arg(pos=0)|0.1: u32.const(value=0, type=u32)',
        '0.2: u32.store(0.1, 0.0, align=32, size=undefined, lane=undefined, ' +
          'name=state, strong=, rawOffset=true, offset=0, weak=, isMut=true)',
        '0.3: u32.load(0.1, align=32, size=undefined, lane=undefined, src=undefined, ' +
          'name=state, strong=0.2, rawOffset=true, offset=0)',
        '0.4: u32.store(0.1, 0.0, align=32, size=undefined, lane=undefined, ' +
          'name=state, strong=0.2, rawOffset=true, offset=0, weak=0.3w, isMut=true)'
      )
    );
  });

  const wasmInstrs = (mod: Module, name = 'run', opts = {}) =>
    toMod(mod, {
      optimize: false,
      lowerWasm: true,
      ...opts,
    } as any)
      .wasmMod.functions.find((i) => i.name === name)!
      .instructions.map((i: any) => {
        if (i.data === undefined) return i.TAG;
        if (typeof i.data === 'bigint') return `${i.TAG} ${i.data}`;
        if (typeof i.data === 'number') return `${i.TAG} ${i.data}`;
        return `${i.TAG} ${i.data.align}:${i.data.offset}`;
      });
  const checkWasm = (mod: Module, ...rows: string[]) =>
    deepStrictEqual(wasmInstrs(mod), instructions(...rows));

  it('wasm does not inline loads past dependent writes', () => {
    const mod = new Module('load_write_barrier')
      .mem('state', array('u32', {}, 1))
      .fn('run', ['u32'], 'u32', (f, x) => {
        const { u32 } = f.types;
        const y = f.memory.state[0].get();
        f.memory.state[0].set(x);
        return u32.add(y, x, u32.const(1), u32.const(2));
      });
    checkWasm(
      mod,
      'i32.const 0|i32.load 2:0|local.set 1|i32.const 0|local.get 0|i32.store 2:0',
      'local.get 1|local.get 0|i32.const 1|i32.const 2|i32.add|i32.add|i32.add',
      'local.tee 1|end'
    );
  });

  it('keeps parent value live when an if-only block is skipped', () => {
    const mod = new Module('tee_if_skip')
      .mem('state', array('u32', {}, 1))
      .fn('run', ['u32', 'u32'], 'u32', (f, x, cond) => {
        const { u32 } = f.types;
        const base = u32.add(x, u32.const(10));
        const via = u32.sub(base, u32.const(3));
        f.ifElse(cond, [], () => {
          f.memory.state[0].set(via);
        });
        return u32.add(base, u32.const(100));
      });
    deepStrictEqual(runBoth(mod, binaryCases), both(binaryCases, [115, 115, 110, 110]));
  });

  it('keeps parent value live across both ifElse arms', () => {
    const mod = new Module('tee_if_else')
      .mem('state', array('u32', {}, 1))
      .fn('run', ['u32', 'u32'], 'u32', (f, x, cond) => {
        const { u32 } = f.types;
        const base = u32.add(x, u32.const(10));
        const thenVal = u32.sub(base, u32.const(3));
        const elseVal = u32.add(base, u32.const(7));
        f.ifElse(
          cond,
          [],
          () => {
            f.memory.state[0].set(thenVal);
          },
          () => {
            f.memory.state[0].set(elseVal);
          }
        );
        return u32.add(base, f.memory.state[0].get());
      });
    deepStrictEqual(runBoth(mod, binaryCases), both(binaryCases, [37, 27, 27, 17]));
  });

  it('keeps parent value live when an inner block breaks before first use', () => {
    const mod = new Module('tee_inner_break')
      .mem('state', array('u32', {}, 1))
      .fn('run', ['u32', 'u32'], 'u32', (f, x, skip) => {
        const { u32 } = f.types;
        const base = u32.add(x, u32.const(10));
        const via = u32.sub(base, u32.const(3));
        f.block([], () => {
          f.brIf(0, skip);
          f.memory.state[0].set(via);
          return [];
        });
        return u32.add(base, u32.const(100));
      });
    deepStrictEqual(runBoth(mod, binaryCases), both(binaryCases, [115, 115, 110, 110]));
  });

  it('keeps outer-branch values live when a nested if-only block is skipped', () => {
    const mod = new Module('tee_nested_if_skip')
      .mem('state', array('u32', {}, 2))
      .fn('run', ['u32', 'u32', 'u32'], 'u32', (f, x, outer, inner) => {
        const { u32 } = f.types;
        f.memory.state[0].set(u32.const(0));
        f.memory.state[1].set(u32.const(0));
        f.ifElse(outer, [], () => {
          const base = u32.add(x, u32.const(10));
          const via = u32.sub(base, u32.const(3));
          f.ifElse(inner, [], () => {
            f.memory.state[0].set(via);
          });
          f.memory.state[1].set(base);
        });
        return u32.add(f.memory.state[0].get(), f.memory.state[1].get());
      });
    deepStrictEqual(runBoth(mod, nestedCases), both(nestedCases, [0, 15, 27]));
  });

  it('keeps outer-branch values live across nested ifElse arms', () => {
    const mod = new Module('tee_nested_if_else')
      .mem('state', array('u32', {}, 2))
      .fn('run', ['u32', 'u32', 'u32'], 'u32', (f, x, outer, inner) => {
        const { u32 } = f.types;
        f.memory.state[0].set(u32.const(0));
        f.memory.state[1].set(u32.const(0));
        f.ifElse(outer, [], () => {
          const base = u32.add(x, u32.const(10));
          const thenVal = u32.sub(base, u32.const(3));
          const elseVal = u32.add(base, u32.const(7));
          f.ifElse(
            inner,
            [],
            () => {
              f.memory.state[0].set(thenVal);
            },
            () => {
              f.memory.state[0].set(elseVal);
            }
          );
          f.memory.state[1].set(base);
        });
        return u32.add(f.memory.state[0].get(), f.memory.state[1].get());
      });
    deepStrictEqual(runBoth(mod, nestedCases), both(nestedCases, [0, 37, 27]));
  });

  it('keeps parent value live when a counted loop has zero iterations', () => {
    const mod = new Module('tee_zero_loop')
      .mem('state', array('u32', {}, 1))
      .fn('run', ['u32', 'u32'], 'u32', (f, x, count) => {
        const { u32 } = f.types;
        const base = u32.add(x, u32.const(10));
        const via = u32.sub(base, u32.const(3));
        f.doN([], count, () => {
          f.memory.state[0].set(via);
          return [];
        });
        return u32.add(base, u32.const(100));
      });
    const cases = [
      [5, 0],
      [5, 1],
      [5, 3],
    ];
    deepStrictEqual(runBoth(mod, cases), both(cases, [115, 115, 115]));
  });

  it('handles branch-yield values without hiding later fallthrough reads', () => {
    const mod = new Module('tee_branch_yield').fn('run', ['u32', 'u32'], 'u32', (f, x, cond) => {
      const { u32 } = f.types;
      let out = u32.const(0);
      [out] = f.block([out], (out) => {
        const base = u32.add(x, u32.const(10));
        const via = u32.sub(base, u32.const(3));
        f.block([], () => {
          f.brIf(1, cond, via);
          return [];
        });
        return [base];
      });
      return out;
    });
    deepStrictEqual(runBoth(mod, binaryCases), both(binaryCases, [15, 12, 10, 7]));
  });

  it('TreeDAG rejects values that escape from an inner control scope', () => {
    const mod = new Module('tee_scope_escape').fn('run', ['u32', 'u32'], 'u32', (f, x, cond) => {
      const { u32 } = f.types;
      let escaped: any;
      f.ifElse(cond, [], () => {
        escaped = u32.add(x, u32.const(1));
      });
      return u32.add(escaped, u32.const(2));
    });
    throws(() => toWasm(mod, baseOpts), /TreeDAG\.check edge\(0\.2\.3\) to child from 0\.4/);
    throws(() => toJs(mod, baseOpts), /TreeDAG\.check edge\(0\.2\.3\) to child from 0\.4/);
  });

  it('keeps shared values sound outside conditional single-use consumers', () => {
    const mod = new Module('cse_tee_conditional')
      .mem('state', struct({ d: array('u32', {}, 4), tmp: array('u32', {}, 4) }))
      .mem('buffer', array('u32', {}, 8))
      .fn('run', ['u32', 'u32', 'u32'], 'void', (f, blocks, isLast, left) => {
        const { u32 } = f.types;
        const b = f.memory.buffer.as8('u8');
        const d8 = f.memory.state.d.as8('u8');
        const tmp = f.memory.state.tmp;
        const tmp8 = tmp.as8('u8');
        const isEmpty = u32.and(isLast, u32.eq(blocks, u32.const(0)));
        const bcount = u32.select(isEmpty, u32.const(1), blocks);
        const l = u32.select(isEmpty, u32.const(16), left);
        const lastIdx = u32.sub(bcount, u32.const(1));
        f.ifElse(u32.and(isLast, u32.ne(l, u32.const(0))), [], () => {
          const start = u32.sub(u32.mul(bcount, u32.const(16)), l);
          const lastStart = u32.sub(start, u32.const(16));
          const isMulti = u32.ne(u32.add(lastIdx, u32.const(1)), u32.const(1));
          f.ifElse(isMulti, [], () => {
            const pos = u32.add(lastStart, u32.const(0));
            const cur = u32.fromN('u8', b[pos].get());
            b[pos].set(u32.castTo('u8', u32.xor(cur, u32.const(1))));
          });
          b[start].set(u32.castTo('u8', u32.const(0x80)));
          b.range(u32.add(start, u32.const(1)), u32.add(start, l)).fill(0);
          f.ifElse(u32.eq(isMulti, u32.const(0)), [], () => {
            tmp8.range(0, 16).set(d8.get());
            let carry = u32.const(0);
            [carry] = f.doN1([carry], u32.const(16), (i: any, carry: any) => {
              const idx = u32.sub(u32.const(15), i);
              const v = u32.and(u32.fromN('u8', tmp8[idx].get()), u32.const(0xff));
              const n = u32.and(u32.or(u32.shl(v, 1), carry), u32.const(0xff));
              tmp8[idx].set(u32.castTo('u8', n));
              return [u32.shr(v, 7)];
            });
            const mask = u32.sub(u32.const(0), carry);
            tmp8[15].set(
              u32.castTo(
                'u8',
                u32.xor(u32.fromN('u8', tmp8[15].get()), u32.and(mask, u32.const(0x87)))
              )
            );
            for (let i = 0; i < 16; i++) {
              const cur = u32.fromN('u8', b[u32.const(i)].get());
              const tv = u32.fromN('u8', tmp8[u32.const(i)].get());
              b[u32.const(i)].set(u32.castTo('u8', u32.xor(cur, tv)));
            }
          });
        });
      });
    const d = hex.decode('edf09de876c642ee4d78bce4ceedfc4f');
    const res = [];
    for (const compile of [toJs, toWasm]) {
      const out = exec(compile(mod, { noRuntime: true }));
      out.segments['state.d'].set(d);
      out.segments.buffer.fill(0xff);
      for (let i = 0; i < 14; i++) out.segments.buffer[i] = 0x11 + i;
      out.run(1, 1, 2);
      res.push({
        target: compile === toJs ? 'js' : 'wasm',
        buffer: hex.encode(out.segments.buffer.subarray(0, 20)),
        tmp: hex.encode(out.segments['state.tmp'].subarray(0, 16)),
      });
    }
    deepStrictEqual(res, [
      {
        target: 'js',
        buffer: 'caf328c4f89a92c483eb62d580c5781900000000',
        tmp: 'dbe13bd0ed8c85dc9af179c99ddbf819',
      },
      {
        target: 'wasm',
        buffer: 'caf328c4f89a92c483eb62d580c5781900000000',
        tmp: 'dbe13bd0ed8c85dc9af179c99ddbf819',
      },
    ]);
  });

  it('public codegen reuses identical pure expressions via construction CSE', () => {
    const mod = new Module('default_cse').fn('run', ['u32'], 'u32', (f, x) => {
      const { u32 } = f.types;
      const incA = u32.add(x, u32.const(1));
      const incB = u32.add(x, u32.const(1));
      return u32.add(incA, incB);
    });
    const generated = toJs(mod, { noRuntime: true });
    const out = exec(generated);
    deepStrictEqual(out.run(4), 10);
    deepStrictEqual(
      generated.raw,
      `
const _importsEmbed = {env: {}};
_imports = {..._importsEmbed,..._imports, env: {..._importsEmbed.env, ..._imports.env}};


const __buf = new ArrayBuffer(0);
if (!(__buf instanceof ArrayBuffer)) throw new Error('wrong buffer');




function run(v0) {
    
    var v1 = ((1 + v0) | 0);
var v1 = ((v1 + v1) | 0);
return v1;
}
const instance = { exports: {run, memory: { buffer: __buf }}};

;
const _exports = instance.exports;
const buffer = _exports.memory ? _exports.memory.buffer : new ArrayBuffer(0);
const memoryExport = new Uint8Array(buffer, 0, 0);
const segments = Object.freeze({});

return Object.freeze({ ..._exports, memory: memoryExport, segments  });`
    );
  });

  it('default Wasm variadic lowering executes cheap multi-arg integer reducers', () => {
    const mod = new Module('wasm_variadic_tree').fn(
      'run',
      ['u32', 'u32', 'u32', 'u32'],
      'u32',
      (f, a, b, c, d) => [f.types.u32.add(a, b, c, d)]
    );
    const opts = {
      noRuntime: true,
      optimize: false,
      useSIMD: false,
    } as any;
    deepStrictEqual(exec(toWasm(mod, opts)).run(1, 2, 3, 4), 10);
    const instrs = toMod(mod, { ...opts, lowerWasm: true })
      .wasmMod.functions.find((fn) => fn.name === 'run')!
      .instructions.map((i) => `${i.TAG}${i.data !== undefined ? `:${i.data}` : ''}`);
    deepStrictEqual(
      instrs,
      instructions(
        'local.get:0|local.get:1|local.get:2|local.get:3',
        'i32.add|i32.add|i32.add|local.tee:4|end'
      )
    );
  });
});

it.runWhen(import.meta.url);
