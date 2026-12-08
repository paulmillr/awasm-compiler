import { describe, it } from '@paulmillr/jsbt/test.js';
import { deepStrictEqual } from 'node:assert';
import * as js from '../src/js.ts';
import * as wasm from '../src/wasm.ts';
import { Module, array, scalar } from '../src/module.ts';
import { toJs, toWasm } from '../src/codegen.ts';

describe('JS', () => {
  it('genObject', () => {
    deepStrictEqual(js.genObject({ a: { b: '3+2' } }), `{a: {b: 3+2}}`);
    deepStrictEqual(
      js.genObject({ a: 'a', nested: { b: 'b', c: '3+2' } }),
      `{a, nested: {b, c: 3+2}}`
    );
    const obj = { '': '1', 'a-b': '2', 'a.b': '3', normal: '4' };
    deepStrictEqual(Function(`return ${js.genObject(obj)}`)(), {
      '': 1,
      'a-b': 2,
      'a.b': 3,
      normal: 4,
    });
    const protoObj: Record<string, string> = Object.create(null);
    protoObj.__proto__ = '7';
    const protoParsed = Function(`return ${js.genObject(protoObj)}`)();
    deepStrictEqual(Object.prototype.hasOwnProperty.call(protoParsed, '__proto__'), true);
    deepStrictEqual(protoParsed.__proto__, 7);
  });
  it('isLiveAfter', () => {
    const dead = [
      { TAG: 'local.get', data: 0n },
      { TAG: 'drop' },
      { TAG: 'local.set', data: 0n },
      { TAG: 'i32.const', data: 1n },
      { TAG: 'local.set', data: 0n },
      { TAG: 'end' },
    ];
    deepStrictEqual(js.__TEST.isLiveAfter(dead as any, 3, 0), false);
    const live = [
      { TAG: 'local.get', data: 0n },
      { TAG: 'drop' },
      { TAG: 'local.set', data: 0n },
      { TAG: 'i32.const', data: 1n },
      { TAG: 'local.get', data: 0n },
      { TAG: 'end' },
    ];
    deepStrictEqual(js.__TEST.isLiveAfter(live as any, 3, 0), true);
  });
  it('split helper returns use object shorthand for locals', () => {
    const n = 12;
    const instructions = [];
    for (let i = 0; i < n; i++)
      instructions.push(
        { TAG: 'i32.const', data: BigInt(i) },
        { TAG: 'local.set', data: BigInt(i) }
      );
    instructions.push({ TAG: 'block', data: 'void', hoist: [] }, { TAG: 'end' });
    for (let i = 0; i < n; i++) instructions.push({ TAG: 'local.get', data: BigInt(i) });
    instructions.push({ TAG: 'end' });
    const raw = js.createJS(
      {
        memory: { size: 0 },
        functions: [
          {
            name: 'main',
            export: true,
            inputs: [],
            outputs: Array(n).fill('i32'),
            locals: [],
            instructions,
          },
        ],
      } as any,
      {},
      { jsOpsPerFn: 10 }
    );
    deepStrictEqual(
      raw.split('\n').filter((line) => line.startsWith('return {v0')),
      ['return {v0, v1, v2, v3, v4, v5, v6, v7, v8, v9, v10, v11};']
    );
  });
  it('call tail remains live across skippable block assignment', () => {
    const mod = {
      functions: [
        { name: 'seed', import: true, inputs: [], outputs: ['i32'] },
        {
          name: 'skip_set',
          export: true,
          inputs: ['i32'],
          outputs: ['i32'],
          locals: [{ type: 'i32', count: 1 }],
          instructions: [
            { TAG: 'call', data: 'seed', opts: { inputsCnt: 0, outTypes: ['i32'] } },
            { TAG: 'local.set', data: 1n },
            { TAG: 'block', data: 'void', hoist: [1] },
            { TAG: 'local.get', data: 0n },
            { TAG: 'br_if', data: 0n },
            { TAG: 'i32.const', data: 7n },
            { TAG: 'local.set', data: 1n },
            { TAG: 'end' },
            { TAG: 'local.get', data: 1n },
            { TAG: 'end' },
          ],
        },
      ],
    };
    const env = { seed: () => 42 };
    const wasmMod = js.exec(js.wrapModule(mod, js.wrapWASM(mod, wasm.createWasm(mod as any)), {}), {
      env,
    });
    const jsMod = js.exec(js.wrapModule(mod, js.createJS(mod as any), {}), { env });
    deepStrictEqual(wasmMod.skip_set(1), 42);
    deepStrictEqual(wasmMod.skip_set(0), 7);
    deepStrictEqual(jsMod.skip_set(1), 42);
    deepStrictEqual(jsMod.skip_set(0), 7);
  });
  it('call tails preserve assignment order when result storage is reused', () => {
    for (const tails of [
      ['local.set', 'local.set', 'local.set'],
      ['drop', 'local.set', 'local.tee'],
      ['local.set', 'drop', 'local.tee'],
    ]) {
      const outputs = ['i32', 'i32', 'i32'];
      const mod = {
        functions: [
          { name: 'seed', import: true, inputs: [], outputs },
          {
            name: 'run',
            export: true,
            inputs: [],
            outputs: ['i32'],
            locals: [{ type: 'i32', count: 1 }],
            instructions: [
              { TAG: 'call', data: 'seed', opts: { inputsCnt: 0, outTypes: outputs } },
              ...tails.map((TAG) => (TAG === 'drop' ? { TAG } : { TAG, data: 0n })),
              ...(tails.at(-1) === 'local.tee' ? [] : [{ TAG: 'local.get', data: 0n }]),
              { TAG: 'end' },
            ],
          },
        ],
      };
      const env = { seed: () => [11, 22, 33] };
      const native = js.exec(
        js.wrapModule(mod, js.wrapWASM(mod, wasm.createWasm(mod as any)), {}),
        {
          env,
        }
      );
      const fallback = js.exec(js.wrapModule(mod, js.createJS(mod as any), {}), { env });
      deepStrictEqual([native.run(), fallback.run()], [11, 11]);
    }
  });
  it('genWASM', () => {
    return;
    const code = wasm.createWasm({
      memory: { size: 1024, export: true },
      functions: [
        {
          name: 'add',
          inputs: ['i32', 'i32'],
          outputs: ['i32'],
          export: true,
          locals: [],
          instructions: [
            { TAG: 'local.get', data: 0n },
            { TAG: 'local.get', data: 1n },
            { TAG: 'i32.add', data: undefined },
            { TAG: 'end', data: undefined },
          ],
        },
      ],
    });
    const gen = js.genWASM('name', code, [], {
      data: { size: 100, u8: true, view: true, u32: true, pos: 0 },
    }).raw;
    deepStrictEqual(
      gen,
      `
const code = Uint8Array.from(atob('AGFzbQEAAAABBwFgAn9/AX8DAgEABQQBAQEBBxACBm1lbW9yeQIAA2FkZAAACgkBBwAgACABags='), char => char.charCodeAt(0));
const module = new WebAssembly.Module(code);
const instance = new WebAssembly.Instance(module, {env: {}});
const _exports = instance.exports;
const buffer = _exports.memory ? _exports.memory.buffer : new ArrayBuffer(0);
const memory = new Uint8Array(buffer, 0, buffer.byteLength);
const segments = {data: new Uint8Array(memoryExport.buffer, 0, 100), data_chunks: [new Uint8Array(memoryExport.buffer, 0, 100)]
};

return { ..._exports, memory, segments };`
    );
    const t = js.exec(gen);
    deepStrictEqual(t.segments, {
      data: new Uint8Array(100),
      data_chunks: [new Uint8Array(100)],
    });
  });
  it('wrapWASM wasmAsHex', () => {
    const def = {
      memory: { size: 1024, export: true },
      functions: [
        {
          name: 'add',
          inputs: ['i32', 'i32'],
          outputs: ['i32'],
          export: true,
          locals: [],
          instructions: [
            { TAG: 'local.get', data: 0n },
            { TAG: 'local.get', data: 1n },
            { TAG: 'i32.add', data: undefined },
            { TAG: 'end', data: undefined },
          ],
        },
      ],
    };
    const code = wasm.createWasm(def);
    const raw = js.wrapWASM(def, code, {}, { wasmAsHex: true });
    deepStrictEqual(raw.includes('atob('), false);
    deepStrictEqual(raw.includes('00 61 73 6d'), true);
    deepStrictEqual(raw.includes('Uint8Array.from(\n`\n'), true);
    deepStrictEqual(raw.includes('\n`\n  .match(/[0-9a-f]{2}/g),\n'), true);
    const start = raw.indexOf('`\n');
    const end = raw.indexOf('\n`\n  .match(/[0-9a-f]{2}/g),\n');
    deepStrictEqual(start >= 0, true);
    deepStrictEqual(end > start, true);
    const lines = raw.slice(start + 2, end).split('\n');
    for (const line of lines) deepStrictEqual(line.length > 0 && line.length <= 100, true);
    const mod = js.exec(js.wrapModule(def, raw, {}));
    deepStrictEqual(mod.add(1, 2), 3);
  });
  it('freeze option freezes segment chunk arrays', () => {
    const def = { memory: { size: 32, export: true }, functions: [] };
    const segments = {
      data: {
        pos: 0,
        size: 16,
        paddedSize: 16,
        subRegions: { '': [0, 16, 4, 4], single: [8, 4, 1, 4] },
      },
    };
    const code = 'const instance = { exports: { memory: { buffer: new ArrayBuffer(32) } } };';
    const wrapped = js.wrapModule(def as any, code, segments as any, {}, { freeze: true });
    deepStrictEqual(
      wrapped.raw.split('\n').filter((line) => line.includes('data_chunks')),
      [
        ', data_chunks: Object.freeze(Array.from({length: 4},(_,i)=>new Uint8Array(memoryExport.buffer, i*4, 4)))',
      ]
    );
    deepStrictEqual(
      wrapped.raw.split('\n').filter((line) => line.includes('data.single_chunks')),
      [', "data.single_chunks": Object.freeze([new Uint8Array(memoryExport.buffer, 8, 4)])']
    );
    const out = js.exec(wrapped);
    deepStrictEqual(Object.isFrozen(out), true);
    deepStrictEqual(Object.isFrozen(out.segments), true);
    deepStrictEqual(Object.isFrozen(out.segments.data_chunks), true);
    out.segments.data_chunks[0][0] = 7;
    deepStrictEqual(out.segments.data_chunks[0][0], 7);
  });
  it('dead local.set keeps atomic side effects', () => {
    const raw = js.createJS(
      {
        memory: { size: 1024, shared: true, export: true },
        functions: [
          {
            name: 'main',
            export: true,
            inputs: [],
            outputs: [],
            locals: [{ type: 'i32', count: 1 }],
            instructions: [
              { TAG: 'i32.const', data: 0n },
              { TAG: 'i32.const', data: 1n },
              { TAG: 'i32.atomic.add', data: { align: 2, offset: 0 } },
              { TAG: 'local.set', data: 0n },
              { TAG: 'end' },
            ],
          },
        ],
      } as any,
      {}
    );
    deepStrictEqual(
      raw,
      `
const __buf = new SharedArrayBuffer(1024);
if (!(__buf instanceof SharedArrayBuffer)) throw new Error('wrong buffer');

const memory_i32 = new Int32Array(__buf);



function main() {
    
    (Atomics.add(memory_i32, 0, (1|0))|0);
return ;
}
const instance = { exports: {main, memory: { buffer: __buf }}};
`
    );
  });
  it('materializes direct memory-load operands before composing expressions', () => {
    const mod = {
      memory: { size: 1024, export: true },
      functions: [
        {
          name: 'main',
          export: true,
          inputs: [],
          outputs: ['i32'],
          locals: [],
          instructions: [
            { TAG: 'i32.const', data: 0n },
            { TAG: 'i32.load', data: { align: 2, offset: 0, trustedAlign: true } },
            { TAG: 'i32.const', data: 4n },
            { TAG: 'i32.load', data: { align: 2, offset: 0, trustedAlign: true } },
            { TAG: 'i32.xor' },
            { TAG: 'end' },
          ],
        },
      ],
    };
    const raw = js.createJS(mod as any, {});
    deepStrictEqual(
      raw,
      `
const __buf = new ArrayBuffer(1024);
if (!(__buf instanceof ArrayBuffer)) throw new Error('wrong buffer');

const memory_i32 = new Int32Array(__buf);



function main() {
${'    '}
    const __awasm_mem0 = memory_i32[0];
const __awasm_mem1 = memory_i32[1];
return (__awasm_mem0 ^ __awasm_mem1);
}
const instance = { exports: {main, memory: { buffer: __buf }}};
`
    );
    const generated = js.exec(js.wrapModule(mod as any, raw, {}));
    new Int32Array(generated.memory.buffer)[0] = 0xa5a5a5a5 | 0;
    new Int32Array(generated.memory.buffer)[1] = 0x5a5a5a5a | 0;
    deepStrictEqual(generated.main(), -1);
  });

  it('matches Wasm on i32 neg/abs/min/max, trunc_u precedence, atomic precedence, jsOutObject multi-return, and unaligned memory', () => {
    const m = new Module('js_correctness')
      .mem('cell', scalar('u32', {}))
      .mem('unaligned', array('u8', { noPadSize: true }, 5))
      .fn('pair', ['u32'], ['u32', 'u32'], (f, x) => {
        const { u32 } = f.types;
        return [u32.add(x, u32.const(1)), u32.xor(x, u32.const(0xff))];
      })
      .fn('usePair', ['u32'], 'u32', (f, x) => {
        const { u32 } = f.types;
        const [a, b] = f.functions.pair.call(x);
        return u32.add(a, b);
      })
      .fn('negMin', ['i32'], 'i32', (f, x) => f.types.i32.neg(x))
      .fn('absMin', ['i32'], 'i32', (f, x) => f.types.i32.abs(x))
      .fn('minMaxS', ['i32', 'i32'], ['i32', 'i32'], (f, a, b) => [
        f.types.i32.min(a, b),
        f.types.i32.max(a, b),
      ])
      .fn('truncUMask', ['f64'], 'u32', (f, x) => {
        const { f64, u32 } = f.types;
        return u32.and(f64.toN('u32', x), u32.const(0xff));
      })
      .fn('atomicPrec', ['u32'], 'u32', (f, v) => {
        const { u32 } = f.types;
        const prev = f.memory.cell.atomics.add(v);
        return u32.and(prev, u32.const(0xff));
      })
      .fn('f64Rem', ['f64', 'f64'], 'f64', (f, a, b) => f.types.f64.rem(a, b))
      .fn('f32Rem', ['f32', 'f32'], 'f32', (f, a, b) => f.types.f32.rem(a, b));

    const opts = { shared: true, useThreads: true };
    const wasmInst = js.exec(toWasm(m, opts));
    const jsInst = js.exec(toJs(m, opts));
    const jsObjInst = js.exec(toJs(m, { ...opts, jsOutObject: true }));

    deepStrictEqual(jsInst.negMin(-0x80000000), wasmInst.negMin(-0x80000000));
    deepStrictEqual(jsInst.negMin(-0x80000000), -0x80000000);
    deepStrictEqual(jsInst.absMin(-0x80000000), wasmInst.absMin(-0x80000000));
    deepStrictEqual(jsInst.absMin(0xffffffff), wasmInst.absMin(0xffffffff));
    deepStrictEqual(jsInst.minMaxS(0xffffffff, 1), wasmInst.minMaxS(0xffffffff, 1));
    deepStrictEqual(jsInst.truncUMask(0x12345678), wasmInst.truncUMask(0x12345678));
    deepStrictEqual(jsInst.truncUMask(0x800000ab), wasmInst.truncUMask(0x800000ab));
    deepStrictEqual(jsInst.usePair(42), wasmInst.usePair(42));
    deepStrictEqual(jsObjInst.usePair(42), wasmInst.usePair(42));

    // Atomic precedence: cell starts at 0x105 -> add(1) returns 0x105, & 0xff === 5
    new Uint32Array(wasmInst.memory.buffer)[0] = 0x105;
    new Uint32Array(jsInst.memory.buffer)[0] = 0x105;
    deepStrictEqual(jsInst.atomicPrec(1), wasmInst.atomicPrec(1));
    deepStrictEqual(jsInst.atomicPrec(1), 6);

    // Float rem with Infinity divisor
    deepStrictEqual(jsInst.f64Rem(5.5, Infinity), 5.5);
    deepStrictEqual(wasmInst.f64Rem(5.5, Infinity), 5.5);
    deepStrictEqual(jsInst.f64Rem(5.5, -Infinity), 5.5);
    deepStrictEqual(wasmInst.f64Rem(5.5, -Infinity), 5.5);
    deepStrictEqual(Object.is(jsInst.f64Rem(-0, Infinity), -0), true);
    deepStrictEqual(Object.is(wasmInst.f64Rem(-0, Infinity), -0), true);
    deepStrictEqual(Number.isNaN(jsInst.f64Rem(Infinity, Infinity)), true);
    deepStrictEqual(Number.isNaN(wasmInst.f64Rem(Infinity, Infinity)), true);
    deepStrictEqual(jsInst.f32Rem(3.5, Infinity), 3.5);
    deepStrictEqual(wasmInst.f32Rem(3.5, Infinity), 3.5);

    // Unaligned imported memory buffer (e.g., 5 bytes) should not throw when creating Int32Array view
    const smallMod = new Module('unaligned_mem')
      .mem('b', array('u8', { noPadSize: true }, 5))
      .fn('get', [], 'u32', (f) => f.memory.b.as8('u32')[4].get());
    const smallJs = js.exec(toJs(smallMod));
    smallJs.memory[4] = 77;
    deepStrictEqual(smallJs.get(), 77);
  });

  it('jsStateArray supports i64 block state without Float64Array TypeError and emitRegion tracks string local mutability', () => {
    const rawMod = {
      name: 'i64_state_arr',
      memory: { size: 0 },
      functions: [
        {
          name: 'pass64',
          inputs: ['i64'],
          outputs: ['i64'],
          export: true,
          locals: [{ count: 1n, type: 'i64' }],
          instructions: [
            { TAG: 'local.get', data: 0n },
            { TAG: 'block', data: { inputs: ['i64'], outputs: ['i64'] } },
            { TAG: 'local.set', data: 1n },
            { TAG: 'local.get', data: 1n },
            { TAG: 'end', data: undefined },
            { TAG: 'local.set', data: 1n },
            { TAG: 'local.get', data: 1n },
            { TAG: 'end', data: undefined },
          ],
        },
      ],
    };
    const code = js.createJS(rawMod as any, { jsStateArray: true });
    // Should use a plain JS array (not Float64Array) so BigInt i64 values don't throw TypeError
    deepStrictEqual(code.includes('Float64Array'), false);
    const inst = js.exec(js.wrapModule(rawMod as any, code, {}));
    deepStrictEqual(inst.pass64(0x123456789abcdef0n), 0x123456789abcdef0n);
  });
});

it.runWhen(import.meta.url);
