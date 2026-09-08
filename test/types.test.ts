import * as random from '@paulmillr/jsbt/random.js';
import { describe, it } from '@paulmillr/jsbt/test.js';
import * as P from 'micro-packed';
import { deepStrictEqual } from 'node:assert';
import { toJs, toWasm } from '../src/codegen.ts';
import * as js from '../src/js.ts';
import { Module, array, struct } from '../src/module.ts';
import { toRuntime } from '../src/runtime.ts';
import * as types from '../src/types.ts';
import { getRuntimeTypeMod } from './utils.ts';
const SLOW = false; // takes 10 min
const STATIC_SHIFTS = SLOW;
const OPTS = { numRuns: SLOW ? 10_000 : 1_000 };
const SMALL_OPTS = { lowerSmallInt: true };
const ONLY_OP = false; // ['neg'];
const ONLY_TYPE = false; // ['f32', 'f64', 'f32x4', 'f64x4']; //, 'f64', 'f32x4', 'f64x4'];

// Reading back what execution produced: memory holds any bit pattern, and float ops make NaN
// payloads (f32 0xff810000 -> 0xffc10000) and -NaN (neg(NaN), sqrt(-1), max(x, NaN)). The program
// coders reject those, and rightly so. Results are compared as values, so read every NaN as NaN.
const read = (type, bytes) => {
  const C = types.TypeCoders[type];
  if (!types.FloatType.has(type)) return C.decode(bytes);
  const out = bytes.slice();
  const size = types.TypeCoders[types.ScalarOf(type)].size;
  const view = new DataView(out.buffer);
  const [get, set] = size === 4 ? ['getFloat32', 'setFloat32'] : ['getFloat64', 'setFloat64'];
  for (let pos = 0; pos < out.length; pos += size)
    if (Number.isNaN(view[get](pos, true))) view[set](pos, NaN, true);
  return C.decode(out);
};

describe('Types', () => {
  const typeMods = {};

  const getTypeMods = (type) => {
    if (typeMods[type]) return typeMods[type];
    const mod = new Module('type_tests_' + type).mem(
      'state',
      struct({
        A: type,
        B: type,
        C: type,
        D: type,
        shift: 'i32',
        RET: type,
        RETMASK: types.maskType(type),
      })
    );
    const genOps = (name, cb) => {
      mod.fn(`${type}_${name}`, [], 'void', (f) => {
        const T = f.types[type];
        const { A, B, C, D, RET, RETMASK, shift } = f.memory.state;
        const R = types.opsCompare.has(name) ? RETMASK : RET;
        R.set(cb(f, ...[A, B, C, D, shift].map((i) => i.get())));
      });
    };
    for (const op of types.opsForType(type)) {
      if (ONLY_OP && !ONLY_OP.includes(op)) continue;
      if (types.opsShifts.has(op)) {
        genOps(op, (f, A, _B, _C, _D, shift) => f.getType(type)[op](A, shift));
        // Static shifts
        if (STATIC_SHIFTS) {
          for (let shift = -128; shift < 128; shift++) {
            genOps(`${op}_${shift < 0 ? 'minus_' : ''}${Math.abs(shift)}`, (f, A) =>
              f.getType(type)[op](A, shift)
            );
          }
        }
      }
      if (types.ops1Arg.has(op)) genOps(op, (f, A) => f.getType(type)[op](A));
      if (types.ops2Arg.has(op)) genOps(op, (f, A, B) => f.getType(type)[op](A, B));
      if (types.opsVariadic.has(op)) {
        genOps(`${op}3`, (f, A, B, C) => f.getType(type)[op](A, B, C));
        genOps(`${op}4`, (f, A, B, C, D) => f.getType(type)[op](A, B, C, D));
      }
    }
    genOps(`select`, (f, A, B, C, D) => {
      const T = f.getType(type);
      return T.select(T.lt(A, B), C, D);
    });
    genOps('laneOffsets0', (f) => f.getType(type).laneOffsets());
    genOps('laneOffsets5', (f) => f.getType(type).laneOffsets(5));
    return (typeMods[type] = [
      js.exec(toWasm(mod, SMALL_OPTS)),
      js.exec(toJs(mod, SMALL_OPTS)),
      toRuntime(getRuntimeTypeMod, mod, SMALL_OPTS)(),
    ]);
  };

  for (const type of types.TypeName) {
    if (ONLY_TYPE && !ONLY_TYPE.includes(type)) continue;
    describe(type, () => {
      const C = types.TypeCoders[type];
      const Cmask = types.TypeCoders[types.maskType(type)];
      const dec = (i) => (i ? read(type, i) : i); // ops with fewer args leave rest undefined
      const arg = random.bytes({ minLength: C.size, maxLength: C.size });
      const i32Arg = random.bytes({ minLength: 4, maxLength: 4 });

      function check(name, op, a, b, c, d, shift, checkLanes = true) {
        const res2 = [];
        if (op === 'div' || op === 'rem') {
          const raw = dec(b);
          if (raw == 0 || (Array.isArray(raw) && raw.some((i) => i == 0))) return res2; // division by zero
        }
        if (op === 'swapEndianness' && types.FloatType.has(type)) {
          const raw = dec(a);
          if (Number.isNaN(raw) || (Array.isArray(raw) && raw.some((i) => Number.isNaN(i))))
            return res2; // NaN cannonicalized
        }
        if (op === 'copysign' && types.FloatType.has(type)) {
          const raw = dec(b);
          if (Number.isNaN(raw) || (Array.isArray(raw) && raw.some((i) => Number.isNaN(i))))
            return res2; // NaN cannonicalized (negative nan)
        }
        for (const mod of getTypeMods(type)) {
          if (a) mod.segments['state.A'].set(a);
          if (b) mod.segments['state.B'].set(b);
          if (c) mod.segments['state.C'].set(c);
          if (d) mod.segments['state.D'].set(d);
          if (shift) mod.segments['state.shift'].set(shift);
          try {
            mod[`${type}_${name}`]();
          } catch (e) {
            console.error('ERRR', type, op, dec(b), dec(a), e);
            throw e;
          }
          let res;
          if (types.opsCompare.has(op))
            res = read(types.maskType(type), mod.segments['state.RETMASK']);
          else res = dec(mod.segments['state.RET']);
          res2.push(res);
        }
        let exp;
        for (const r of res2) {
          try {
            if (!exp) exp = r;
            else deepStrictEqual(r, exp);
          } catch (e) {
            console.error('-----');
            console.error('ARGS', [a, b, c, d].map(dec));
            console.error('args raw', [a, b, c, d]);
            console.error('RES2', res2, types.opsCompare.has(op), !types.SIMDType.has(type), op);
            console.error(
              'RES RAW',
              res2.map((i) => (types.opsCompare.has(op) ? Cmask : C).encode(i))
            );

            throw e;
          }
        }
        // Cross-check scalar stuff vs per-lane
        if (types.SIMDType.has(type) && !types.opsCompare.has(op) && checkLanes) {
          const laneType = types.ScalarOf(type);
          const lanes = types.lanesOf(type);
          const Clane = types.TypeCoders[laneType];
          const laneMods = getTypeMods(laneType);
          const Alanes = dec(a);
          const Blanes = dec(b);
          const Clanes = dec(c);
          const Dlanes = dec(d);
          for (const mod of laneMods) {
            const res = [];
            for (let i = 0; i < lanes; i++) {
              if (a) mod.segments['state.A'].set(Clane.encode(Alanes[i]));
              if (b) mod.segments['state.B'].set(Clane.encode(Blanes[i]));
              if (c) mod.segments['state.C'].set(Clane.encode(Clanes[i]));
              if (d) mod.segments['state.D'].set(Clane.encode(Dlanes[i]));
              if (shift) mod.segments['state.shift'].set(shift);
              mod[`${laneType}_${name}`]();
              res.push(read(laneType, mod.segments['state.RET']));
            }
            deepStrictEqual(res, res2[0], 'perLane');
          }
        }
        return res2;
      }
      for (const op of types.opsForType(type)) {
        if (ONLY_OP && !ONLY_OP.includes(op)) continue;
        if (types.opsShifts.has(op)) {
          it(op, () => {
            random.assert(
              random.property(random.tuple(arg, i32Arg), ([a, shift]) => {
                check(op, op, a, undefined, undefined, undefined, shift);
              }),
              OPTS
            );
            if (STATIC_SHIFTS) {
              for (let shift = -128; shift < 128; shift++) {
                const name = `${op}_${shift < 0 ? 'minus_' : ''}${Math.abs(shift)}`;
                random.assert(
                  random.property(random.tuple(arg), ([a]) => {
                    // Verify that constant and variable are same
                    const res = check(name, op, a);
                    const exp = check(
                      op,
                      op,
                      a,
                      undefined,
                      undefined,
                      undefined,
                      P.I32LE.encode(shift)
                    );
                    deepStrictEqual(res, exp);
                  }),
                  OPTS
                );
              }
            }
          });
        }
        if (types.ops1Arg.has(op)) {
          it(op, () =>
            random.assert(
              random.property(random.tuple(arg), ([a]) => {
                check(op, op, a);
              }),
              OPTS
            )
          );
        }
        if (types.ops2Arg.has(op)) {
          it(op, () =>
            random.assert(
              random.property(random.tuple(arg, arg), ([a, b]) => {
                check(op, op, a, b);
              }),
              OPTS
            )
          );
        }
        if (types.opsVariadic.has(op)) {
          it(`${op}3`, () =>
            random.assert(
              random.property(random.tuple(arg, arg, arg), ([a, b, c]) => {
                check(`${op}3`, op, a, b, c);
              }),
              OPTS
            ));
          it(`${op}4`, () => {
            if (type === 'f32' && op === 'add') {
              const signalingNaN = Uint8Array.from([0x00, 0x00, 0x81, 0x7f]);
              const zero = new Uint8Array(4);
              const canonicalNaN = Uint8Array.from([0x00, 0x00, 0xc0, 0x7f]);
              deepStrictEqual(C.encode(NaN), canonicalNaN);
              check(`${op}4`, op, signalingNaN, zero, zero, zero);
              for (const mod of getTypeMods(type))
                deepStrictEqual(mod.segments['state.RET'], canonicalNaN);
            }
            random.assert(
              random.property(random.tuple(arg, arg, arg, arg), ([a, b, c, d]) => {
                check(`${op}4`, op, a, b, c, d);
              }),
              OPTS
            );
          });
        }
      }
      it('select', () =>
        random.assert(
          random.property(random.tuple(arg, arg, arg, arg), ([a, b, c, d]) => {
            check('select', 'select', a, b, c, d);
          }),
          OPTS
        ));
      it('laneOffsets', () => {
        check(
          'laneOffsets0',
          'laneOffsets',
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          false
        );
        check(
          'laneOffsets5',
          'laneOffsets',
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          false
        );
      });
      it('shape', () => {
        const shapes = [];
        const mod = new Module('type_tests_' + type)
          .mem('state', array(type, {}, 5))
          .fn('tmp', [], [], (f) => {
            const T = f.getType(type);
            const T2 = f.getTypeGeneric(type);
            const T3 = f.types[type];
            const M1 = f.memory.state;
            const M2 = f.memory.state[0];
            const M3 = f.memory.state.as8();
            shapes.push({
              types: [T, T2, T3].map((i) => Object.keys(i).sort()),
              maskCount: T.maskCount,
              pairCount: T.pairCount,
              memory: [
                M1,
                M2,
                M2.mut,
                Object.keys(M2).includes('atomics') ? M2.atomics : {},
                M3,
              ].map((i) => Object.keys(i).sort()),
              fn: Object.keys(f)
                .filter((i) => i !== 'rawFn')
                .sort(),
            });
          });
        js.exec(toWasm(mod, SMALL_OPTS));
        js.exec(toJs(mod, SMALL_OPTS));
        toRuntime(getRuntimeTypeMod, mod, SMALL_OPTS)().tmp();
        for (let i = 1; i < shapes.length; i++) deepStrictEqual(shapes[i], shapes[0]);
      });
    });
  }
});
it.runWhen(import.meta.url);
