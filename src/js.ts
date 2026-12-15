import { base64, hex } from '@scure/base';
import * as P from 'micro-packed';
import type { CompilerOpts } from './codegen.ts';
import type { MemOpts } from './memory.ts';
import { aarray, chunks, type ElementOf } from './utils.ts';
import { wasmMemoryOpts, type WasmModule } from './wasm.ts';
import { initWorkers } from './workers.ts';

class Stack extends Array<string> {
  lastMem = false;
  mem: boolean[] = [];
  pushMem(value: string) {
    this.mem.push(true);
    return super.push(value);
  }
  override push(...items: string[]) {
    this.mem.push(...items.map(() => false));
    return super.push(...items);
  }
  override pop() {
    this.lastMem = this.mem.pop() || false;
    return super.pop();
  }
  clear() {
    this.length = 0;
    this.mem.length = 0;
    this.lastMem = false;
  }
}

// basic utils
/**
 * Serializes a plain object into a JavaScript object literal.
 *
 * @param obj - Object whose values are already JavaScript expressions.
 * @param deep - Whether nested object values should be serialized recursively.
 * @returns JavaScript object literal source.
 * @example
 * ```js
 * genObject({ answer: 42 });
 * ```
 */
export function genObject(obj: Record<string, any>, deep = true): string {
  if (!P.utils.isPlainObject(obj))
    throw new TypeError('"obj" expected object, got type=' + typeof obj);
  const res = Object.entries(obj)
    .map(([k, v]) => {
      // `__proto__:` is a prototype setter in object literals, even when the key is quoted.
      const bare = k !== '__proto__' && /^[A-Za-z_$][0-9A-Za-z_$]*$/.test(k);
      const key = k === '__proto__' ? `[${JSON.stringify(k)}]` : bare ? k : JSON.stringify(k);
      const value = deep && typeof v === 'object' && v !== null ? genObject(v, true) : v;
      return bare && value === k ? key : `${key}: ${value}`;
    })
    .join(', ');
  return `{${res}}`;
}

/** Generated memory segment view descriptors keyed by segment name. */
export type Segments = Record<string, MemOpts>;

const HEX_LINE_BYTES = 33;
const hexLiteral = (code: Uint8Array) =>
  chunks(hex.encode(code).match(/../g) || [], HEX_LINE_BYTES)
    .map((line) => line.join(' '))
    .join('\n');

function freeze(s: string, opts: CompilerOpts = {}) {
  return opts.freeze ? `Object.freeze(${s})` : s;
}

function memSegment(name: string, s: MemOpts, opts: CompilerOpts = {}) {
  const res: Record<string, string> = {};
  for (const [k, [pos, len, chunksCount, chunkSize]] of Object.entries(s.subRegions!)) {
    const regionName = k ? `${name}.${k}` : name;
    const chunkPos = pos ? `${pos} + i*${chunkSize}` : `i*${chunkSize}`;
    // region consist of chunks (we can provide full)
    if (len >= chunkSize) {
      res[regionName] = `new Uint8Array(memoryExport.buffer, ${pos}, ${len})\n`;
    }
    const chunkLen = Math.min(len, chunkSize);
    // If a lot of chunks, we don't want to create 10k elements array per element
    const expr =
      chunksCount === 1
        ? `[new Uint8Array(memoryExport.buffer, ${pos}, ${chunkLen})]`
        : `Array.from({length: ${chunksCount}},` +
          `(_,i)=>new Uint8Array(memoryExport.buffer, ${chunkPos}, ${chunkLen}))`;
    res[`${regionName}_chunks`] = `${freeze(expr, opts)}\n`;
  }
  return res;
}

/**
 * Generates JavaScript expressions for public segment views.
 *
 * @param segments - Allocated memory segment metadata.
 * @param opts - Compiler options. {@link CompilerOpts}
 * @returns Object mapping segment view names to JavaScript source expressions.
 * @example
 * ```js
 * memViews({});
 * ```
 */
export function memViews(segments: Segments, opts: CompilerOpts = {}): Record<string, string> {
  if (!P.utils.isPlainObject(segments))
    throw new TypeError('"segments" expected object, got type=' + typeof segments);
  if (!P.utils.isPlainObject(opts))
    throw new TypeError('"opts" expected object, got type=' + typeof opts);
  const res: Record<string, string> = {};
  for (const [name, s] of Object.entries(segments)) Object.assign(res, memSegment(name, s, opts));
  return res;
}

function isNumber(n: string | number) {
  if (typeof n === 'number') return true;
  return `${+n}` === n;
}

const simpleName = (src: string) => /^[A-Za-z_$][0-9A-Za-z_$]*$/.test(src);

const exprShape = (src: string) => {
  let depth = 0;
  let shape = src[0] === '(' && src[src.length - 1] === ')' ? 1 : 0;
  for (let i = 0; i < src.length; i++) {
    if (src[i] === '(') depth++;
    else if (src[i] === ')') {
      depth--;
      if (depth === 0 && i !== src.length - 1) shape &= ~1;
    } else if (depth === 0) {
      const three = src.slice(i, i + 3);
      const two = src.slice(i, i + 2);
      if (
        three === '===' ||
        three === '!==' ||
        two === '<=' ||
        two === '>=' ||
        src[i] === '<' ||
        src[i] === '>'
      )
        shape |= 2;
    }
  }
  return depth === 0 ? shape : shape & ~1;
};
const wrapped = (src: string) => !!(exprShape(src) & 1);

const unwrap = (src: string) => {
  let res = src;
  for (; wrapped(res);) res = res.slice(1, -1);
  return res;
};

const topCompare = (src: string) => !!(exprShape(src) & 2);

const conditionValue = (src: string) => {
  const plus = src[0] === '+';
  const body = unwrap(plus ? src.slice(1) : src);
  if (plus && topCompare(body)) return body;
  const suffix = ' | 0';
  if (!body.endsWith(suffix)) return src;
  const cmp = unwrap(body.slice(0, -suffix.length));
  return topCompare(cmp) ? cmp : src;
};
const bitValue = (value: string) => {
  const res = conditionValue(value);
  return res === value ? value : `(${res})`;
};
// The pure IIFE lets exports that do not compile JS tree-shake this table.
const reducedBinary = /* @__PURE__ */ (() =>
  new Set(
    `i32.xor i32.add f32.add f64.add i32.mul f32.mul f64.mul
f32.min f64.min i32.min_s i32.min_u f32.max f64.max i32.max_s i32.max_u`.split(/\s+/)
  ))();
// prettier-ignore
const binaryOp: Record<string, string> = { add: '+', mul: '*' };
const binaryExpr = (tag: string, left: string, right: string) => {
  const kind = tag.split('.')[1];
  if (kind === 'xor') return `(${bitValue(left)} ^ ${bitValue(right)})`;
  if (kind.startsWith('min') || kind.startsWith('max')) {
    const op = kind.slice(0, 3);
    const unsigned = kind.endsWith('_u');
    const signed = kind.endsWith('_s');
    const suffix = unsigned ? ' >>> 0' : signed ? ' | 0' : '';
    const expr = `Math.${op}(${left}${suffix}, ${right}${suffix})`;
    return unsigned ? `(${expr} | 0)` : expr;
  }
  if (tag === 'i32.mul') return `Math.imul(${left}, ${right})`;
  const expr = `${left} ${binaryOp[kind]} ${right}`;
  if (tag.startsWith('f32.')) return `Math.fround(${expr})`;
  return tag === 'i32.add' ? `((${expr}) | 0)` : `(${expr})`;
};

// JS based stack machine for wasm compat
type Instr = any;
/**
 * Per instruction codegen (main part)
 */
function processInstructions(
  instr: Instr,
  stack: Stack,
  isLE: boolean,
  materialize?: (value: string) => string
): string | undefined {
  const ADD = (left: string, right: string) => {
    const l = isNumber(left);
    const r = isNumber(right);
    if (l && r) return `${+left + +right}`;
    if (l && +left === 0) return right;
    if (r && +right === 0) return left;
    return `${left} + ${right}`;
  };
  // Stack i32 operands used by memory ops are unsigned wasm32 values.
  const ARG = (value: string) => (simpleName(value) || wrapped(value) ? value : `(${value})`);
  const U32_BODY = (value: string) => (isNumber(value) ? `${+value >>> 0}` : `${ARG(value)} >>> 0`);
  const I32_BODY = (value: string) => (isNumber(value) ? `${+value | 0}` : `${ARG(value)} | 0`);
  const U32 = (value: string) => (isNumber(value) ? U32_BODY(value) : `(${U32_BODY(value)})`);
  const I32 = (value: string) => (isNumber(value) ? I32_BODY(value) : `(${I32_BODY(value)})`);
  const CMP = (left: string, op: string, right: string) => `((${left} ${op} ${right}) | 0)`;
  const BIT = bitValue;
  const TERN = (value: string) =>
    isNumber(value) || simpleName(value) || wrapped(value) ? value : `(${value})`;
  const POP_RAW = () => {
    const value = stack.pop()!;
    return { value, mem: stack.lastMem };
  };
  // Direct memory loads often pessimize generated JS when nested deeply; materialize them
  // at expression construction so scheduling does not depend on a backend-specific option.
  const USE = (it: { value: string; mem: boolean }) =>
    it.mem && materialize ? materialize(it.value) : it.value;
  const POP = () => USE(POP_RAW());
  const PAIR = (reduce = false) => {
    const right = POP_RAW();
    const left = POP_RAW();
    if (reduce && !left.mem && !right.mem) return [USE(right), USE(left)] as const;
    return [USE(left), USE(right)] as const;
  };
  const BINARY = (reduce = false) => {
    const [left, right] = PAIR(reduce);
    stack.push(binaryExpr(instr.TAG, left, right));
  };
  // Wasm memory addresses are unsigned i32 values, and memarg offsets are unsigned.
  // Signed JS arithmetic aliases high-bit in-bounds addresses on memories above 2GiB.
  // OOB memory access is UB for this JS target; it does not synthesize Wasm traps.
  const OFF = (addr: string, offset: number) => ADD(U32(addr), `${offset >>> 0}`);
  const ALIGNED = (byte: string, bs: 2 | 4) => isNumber(byte) && (+byte & (bs - 1)) === 0;
  // address -> element index with memarg offset
  const IDX_BYTE = (byte: string, shift: number) =>
    isNumber(byte) ? `${+byte >>> shift}` : `${ARG(byte)} >>> ${shift}`;
  const isBoundedU32 = (expr: string, maxVal: number, minShift: number) => {
    if (!wrapped(expr)) return false;
    const body = expr.slice(1, -1);
    const andIdx = body.indexOf(' & ');
    if (andIdx > 0) {
      const lhs = body.slice(0, andIdx);
      const rhs = body.slice(andIdx + 3);
      if (
        isNumber(lhs) &&
        +lhs >= 0 &&
        +lhs <= maxVal &&
        (simpleName(rhs) || wrapped(rhs) || isNumber(rhs))
      )
        return true;
      if (
        isNumber(rhs) &&
        +rhs >= 0 &&
        +rhs <= maxVal &&
        (simpleName(lhs) || wrapped(lhs) || isNumber(lhs))
      )
        return true;
    }
    const shrIdx = body.lastIndexOf(' >>> ');
    if (shrIdx > 0) {
      const lhs = body.slice(0, shrIdx);
      const rhs = body.slice(shrIdx + 5);
      if (isNumber(rhs) && +rhs >= minShift && +rhs <= 31 && (simpleName(lhs) || wrapped(lhs)))
        return true;
    }
    return false;
  };
  const IDX = (addr: string, offset: number, shift: number) => {
    const off = offset >>> 0;
    const alignMask = (1 << shift) - 1;
    // Cancel `(x << shift)` with `>>> shift` when x is provably bounded below 2^(32 - shift)
    // and memarg offset is element-aligned (e.g. table lookups `(255 & (s >>> 8)) << 2` + aligned base).
    if ((off & alignMask) === 0 && wrapped(addr)) {
      const body = addr.slice(1, -1);
      const suffix = ` << ${shift}`;
      if (body.endsWith(suffix)) {
        const base = body.slice(0, -suffix.length);
        if (isBoundedU32(base, 0xffffffff >>> shift, shift)) return ADD(base, `${off >>> shift}`);
      }
    }
    return IDX_BYTE(OFF(addr, offset), shift);
  };
  if (['i32.const', 'f32.const', 'f64.const'].includes(instr.TAG)) stack.push(`${instr.data}`);
  else if (reducedBinary.has(instr.TAG)) BINARY(true);
  else if (instr.TAG === 'f32.copysign') {
    const y = stack.pop();
    const x = stack.pop();
    stack.push(
      `Math.fround(` +
        `(new Uint32Array(new Float32Array([${y}]).buffer)[0] >>> 31)` +
        ` ? -Math.abs(${x})` +
        ` :  Math.abs(${x})` +
        `)`
    );
  } else if (instr.TAG === 'f64.copysign') {
    const y = stack.pop();
    const x = stack.pop();
    stack.push(
      `(new Uint32Array(new Float64Array([${y}]).buffer)[1] >>> 31)` +
        ` ? -Math.abs(${x})` +
        ` :  Math.abs(${x})`
    );
  } else if (instr.TAG === 'i32.reinterpret_f32')
    stack.push(`(new Int32Array(new Float32Array([${POP()}]).buffer)[0])`);
  else if (instr.TAG === 'f32.reinterpret_i32')
    stack.push(`(new Float32Array(new Int32Array([${POP()}]).buffer)[0])`);
  else if (instr.TAG === 'i32.reinterpret_f64_low')
    stack.push(`(new Uint32Array(new Float64Array([${POP()}]).buffer)[0])`);
  else if (instr.TAG === 'i32.reinterpret_f64_high')
    stack.push(`(new Uint32Array(new Float64Array([${POP()}]).buffer)[1])`);
  else if (instr.TAG === 'f64.reinterpret_i32') {
    const hi = stack.pop();
    const lo = stack.pop();
    stack.push(`(new Float64Array(new Uint32Array([${lo}, ${hi}]).buffer)[0])`);
  } else if (instr.TAG === 'i32.sub') {
    const [left, right] = PAIR();
    stack.push(`((${left} - ${right}) | 0)`);
  } else if (instr.TAG === 'f32.sub') {
    const [left, right] = PAIR();
    stack.push(`Math.fround(${left} - ${right})`);
  } else if (instr.TAG === 'f64.sub') {
    const [left, right] = PAIR();
    stack.push(`(${left} - ${right})`);
  } else if (instr.TAG === 'f32.div') {
    const [left, right] = PAIR();
    stack.push(`Math.fround(${left} / ${right})`);
  } else if (instr.TAG === 'f64.div') {
    const [left, right] = PAIR();
    stack.push(`(${left} / ${right})`);
  } else if (instr.TAG === 'f32.rem') {
    // Slightly different than Math.fround(b % a), this way it would be precise
    const [left, right] = PAIR();
    stack.push(
      `((a,b)=>(Math.abs(b)===Infinity?(Math.abs(a)===Infinity?NaN:a):Math.fround(a-(Math.trunc(a/b)*b))))(${left},${right})`
    );
  } else if (instr.TAG === 'f64.rem') {
    const [left, right] = PAIR();
    stack.push(
      `((a,b)=>(Math.abs(b)===Infinity?(Math.abs(a)===Infinity?NaN:a):(a-(Math.trunc(a/b)*b))))(${left},${right})`
    );
  } else if (instr.TAG === 'f32.demote_f64') {
    stack.push(`Math.fround(${POP()})`);
  } else if (instr.TAG === 'f32.convert_i32_s') {
    stack.push(`Math.fround(${I32_BODY(POP())})`);
  } else if (instr.TAG === 'f32.convert_i32_u') {
    stack.push(`Math.fround(${U32_BODY(POP())})`);
  } else if (instr.TAG === 'f64.convert_i32_s') {
    stack.push(I32(POP()));
  } else if (instr.TAG === 'f64.convert_i32_u') {
    stack.push(U32(POP()));
  } else if (['i32.trunc_f32_u', 'i32.trunc_f64_u'].includes(instr.TAG)) {
    // UB: callers must keep trunc inputs finite/in range; JS output has no trap model.
    stack.push(`((Math.trunc(${POP()}) >>> 0) | 0)`);
  } else if (['i32.trunc_f32_s', 'i32.trunc_f64_s'].includes(instr.TAG)) {
    // UB: callers must keep trunc inputs finite/in range; JS output has no trap model.
    stack.push(`(Math.trunc(${POP()}) | 0)`);
  } else if (instr.TAG === 'f64.promote_f32') {
    stack.push(`${POP()}`);
  } else if (instr.TAG === 'i32.and') {
    const [left, right] = PAIR(true);
    stack.push(`(${BIT(left)} & ${BIT(right)})`);
  } else if (instr.TAG === 'i32.or') {
    const [left, right] = PAIR(true);
    stack.push(`(${BIT(left)} | ${BIT(right)})`);
  } else if (instr.TAG === 'i32.not') {
    stack.push(`(~${BIT(POP())})`);
  } else if (instr.TAG === 'i32.abs') {
    stack.push(`(Math.abs(${I32_BODY(POP())}) | 0)`);
  } else if (['f32.abs', 'f64.abs'].includes(instr.TAG)) {
    stack.push(`Math.abs(${POP()})`);
  } else if (['f32.ceil', 'f64.ceil'].includes(instr.TAG)) {
    stack.push(`Math.ceil(${POP()})`);
  } else if (['f32.floor', 'f64.floor'].includes(instr.TAG)) {
    stack.push(`Math.floor(${POP()})`);
  } else if (['f32.trunc', 'f64.trunc'].includes(instr.TAG)) {
    stack.push(`Math.trunc(${POP()})`);
  } else if (instr.TAG === 'f32.sqrt') {
    // f32 operations must round back to binary32; Math.sqrt returns f64.
    stack.push(`Math.fround(Math.sqrt(${POP()}))`);
  } else if (instr.TAG === 'f64.sqrt') {
    stack.push(`Math.sqrt(${POP()})`);
  } else if (instr.TAG === 'f64.nearest') {
    stack.push(
      `((x)=>{` +
        `if (x !== x || x === Infinity || x === -Infinity) return x;` +
        `const f = Math.floor(x);` +
        `const d = x - f;` +
        `let r = d < 0.5 ? f : d > 0.5 ? f + 1 : ((f % 2) === 0 ? f : f + 1);` +
        `return r === 0 ? ((x < 0 || 1/x === -Infinity) ? -0 : 0) : r;` +
        `})(${POP()})`
    );
  } else if (instr.TAG === 'f32.nearest') {
    stack.push(
      `Math.fround(` +
        `((x)=>{` +
        `if (x !== x || x === Infinity || x === -Infinity) return x;` +
        `const f = Math.floor(x);` +
        `const d = x - f;` +
        `let r = d < 0.5 ? f : d > 0.5 ? f + 1 : ((f % 2) === 0 ? f : f + 1);` +
        `return r === 0 ? ((x < 0 || 1/x === -Infinity) ? -0 : 0) : r;` +
        `})(${POP()})` +
        `)`
    );
  } else if (['f32.eqz', 'f64.eqz'].includes(instr.TAG)) {
    stack.push(`+(${POP()} === 0)`);
  } else if (['f32.isNaN', 'f64.isNaN'].includes(instr.TAG)) {
    stack.push(`(Number.isNaN(${POP()}) ? 1 : 0)`);
  } else if (instr.TAG === 'i32.shl') {
    const [left, right] = PAIR();
    stack.push(`(${left} << ${right})`);
  } else if (instr.TAG === 'i32.shr_u') {
    const [left, right] = PAIR();
    stack.push(`(${left} >>> ${right})`);
  } else if (instr.TAG === 'i32.shr_s') {
    const [left, right] = PAIR();
    stack.push(`(${left} >> ${right})`);
  } else if (instr.TAG === 'i32.rotr') {
    const [left, right] = PAIR();
    // const rotr = (word: number, shift: number) => (word << (32 - shift)) | (word >>> shift);
    stack.push(`(((${left} >>> ${right}) | ` + `(${left} << (32 - ${right}))))`);
  } else if (instr.TAG === 'i32.rotl') {
    const [left, right] = PAIR();
    //          return (word << shift) | ((word >>> (32 - shift)) >>> 0);
    stack.push(`((${left} << ${right}) | ((${left} >>> (32 - ${right})) >>> 0))`);
  } else if (
    (instr.TAG.includes('.load') || instr.TAG.includes('.store')) &&
    !instr.TAG.includes('atomic')
  ) {
    const val = instr.TAG.includes('.store') ? stack.pop() : undefined;
    const addr = stack.pop()!;
    const offset = OFF(addr, instr.data.offset);
    const offset2 = IDX(addr, instr.data.offset, 1);
    const offset4 = IDX(addr, instr.data.offset, 2);
    const useTA = isLE && !instr.data.swapEndianness;
    // Raw Wasm memarg align is only an immediate. Internal IR memory ops are
    // trusted to carry correct align; bad rawFn/rewrite nodes are already invalid IR.
    const align2 = instr.data.trustedAlign ? instr.data['align'] >= 1 : ALIGNED(offset, 2);
    const align4 = instr.data.trustedAlign ? instr.data['align'] >= 2 : ALIGNED(offset, 4);
    const useTA2 = useTA && align2;
    const useTA4 = useTA && align4;
    const LE = instr.data.swapEndianness ? 'false' : 'true';
    // load, swap endianess
    if (instr.TAG === 'i32.load' && useTA4) stack.pushMem(`memory_i32[${offset4}]`);
    else if (instr.TAG === 'i32.load16_u' && useTA2) stack.pushMem(`memory_u16[${offset2}]`);
    else if (instr.TAG === 'i32.load16_s' && useTA2) stack.pushMem(`memory_i16[${offset2}]`);
    else if (instr.TAG === 'i32.load8_u') stack.pushMem(`memory[${offset}]`);
    else if (instr.TAG === 'i32.load8_s') stack.pushMem(`memory_i8[${offset}]`);
    // load fallback
    else if (instr.TAG === 'i32.load') stack.pushMem(`memory_view.getInt32(${offset}, ${LE})`);
    else if (instr.TAG === 'f32.load') stack.pushMem(`memory_view.getFloat32(${offset}, ${LE})`);
    else if (instr.TAG === 'f64.load') stack.pushMem(`memory_view.getFloat64(${offset}, ${LE})`);
    else if (instr.TAG === 'i32.load16_u') stack.pushMem(`memory_view.getUint16(${offset}, ${LE})`);
    else if (instr.TAG === 'i32.load16_s') stack.pushMem(`memory_view.getInt16(${offset}, ${LE})`);
    // store, aligned
    else if (instr.TAG === 'i32.store' && useTA4) return `memory_i32[${offset4}] = ${val};`;
    else if (instr.TAG === 'i32.store16' && useTA2) return `memory_i16[${offset2}] = ${val};`;
    else if (instr.TAG === 'i32.store8') return `memory[${offset}] = ${val};`;
    // store, fallback
    else if (instr.TAG === 'i32.store') return `memory_view.setInt32(${offset}, ${val}, ${LE});`;
    else if (instr.TAG === 'f32.store') return `memory_view.setFloat32(${offset}, ${val}, ${LE});`;
    else if (instr.TAG === 'f64.store') return `memory_view.setFloat64(${offset}, ${val}, ${LE});`;
    else if (instr.TAG === 'i32.store16') return `memory_view.setInt16(${offset}, ${val}, ${LE});`;
    else throw new Error('unknown instruction: ' + instr.TAG);
  } else if (instr.TAG === 'select') {
    const cond = conditionValue(stack.pop()!);
    const b = stack.pop();
    const a = stack.pop();
    stack.push(`(${TERN(cond)} ? ${TERN(a!)} : ${TERN(b!)})`);
  } else if (instr.TAG === 'i32.high_big') {
    stack.push(`(Number((BigInt(${stack.pop()}) >> BigInt(32)) & BigInt(0xffffffff)) | 0)`);
  } else if (instr.TAG === 'i32.low_big') {
    stack.push(`(Number(BigInt(${stack.pop()}) & BigInt(0xffffffff)) | 0)`);
  } else if (instr.TAG === 'i64.join_big') {
    const h = stack.pop()!;
    const l = stack.pop()!;
    stack.push(`((BigInt((${h}) | 0) << BigInt(32)) | BigInt((${l}) >>> 0))`);
  } else if (instr.TAG === 'i64.extend_i32_u') {
    stack.push(`BigInt(${stack.pop()} >>> 0)`);
  } else if (instr.TAG === 'i64.extend_i32_s') {
    stack.push(`BigInt(${stack.pop()} | 0)`);
  } else if (instr.TAG === 'i32.wrap_i64') {
    // Raw i64 BigInt paths are unsupported; compiler JS lowers wide ints before emission.
    stack.push(`(Number(${stack.pop()}) & 0xffffffff)`);
  } else if (instr.TAG === 'i32.eqz') {
    const x = stack.pop();
    stack.push(CMP(I32(x!), '===', '0'));
  } else if (instr.TAG === 'i32.eq') {
    const a = stack.pop(),
      b = stack.pop();
    stack.push(CMP(I32(b!), '===', I32(a!)));
  } else if (['f32.eq', 'f64.eq'].includes(instr.TAG)) {
    const a = stack.pop(),
      b = stack.pop();
    stack.push(`+(${b} === ${a})`);
  } else if (['f32.ne', 'f64.ne'].includes(instr.TAG)) {
    const a = stack.pop(),
      b = stack.pop();
    stack.push(`+(${b} !== ${a})`);
  } else if (['f32.lt', 'f64.lt'].includes(instr.TAG)) {
    const a = stack.pop(),
      b = stack.pop();
    stack.push(`+(${b} < ${a})`);
  } else if (['f32.gt', 'f64.gt'].includes(instr.TAG)) {
    const a = stack.pop(),
      b = stack.pop();
    stack.push(`+(${b} > ${a})`);
  } else if (['f32.le', 'f64.le'].includes(instr.TAG)) {
    const a = stack.pop(),
      b = stack.pop();
    stack.push(`+(${b} <= ${a})`);
  } else if (['f32.ge', 'f64.ge'].includes(instr.TAG)) {
    const a = stack.pop(),
      b = stack.pop();
    stack.push(`+(${b} >= ${a})`);
  } else if (instr.TAG === 'i32.ne') {
    const a = stack.pop(),
      b = stack.pop();
    stack.push(CMP(I32(b!), '!==', I32(a!)));
  } else if (instr.TAG === 'i32.lt_s') {
    const a = stack.pop(),
      b = stack.pop();
    stack.push(CMP(I32(b!), '<', I32(a!)));
  } else if (instr.TAG === 'i32.lt_u') {
    const a = stack.pop(),
      b = stack.pop();
    stack.push(CMP(U32(b!), '<', U32(a!)));
  } else if (instr.TAG === 'i32.gt_s') {
    const a = stack.pop(),
      b = stack.pop();
    stack.push(CMP(I32(b!), '>', I32(a!)));
  } else if (instr.TAG === 'i32.gt_u') {
    const a = stack.pop(),
      b = stack.pop();
    stack.push(CMP(U32(b!), '>', U32(a!)));
  } else if (instr.TAG === 'i32.le_s') {
    const a = stack.pop(),
      b = stack.pop();
    stack.push(CMP(I32(b!), '<=', I32(a!)));
  } else if (instr.TAG === 'i32.le_u') {
    const a = stack.pop(),
      b = stack.pop();
    stack.push(CMP(U32(b!), '<=', U32(a!)));
  } else if (instr.TAG === 'i32.ge_s') {
    const a = stack.pop(),
      b = stack.pop();
    stack.push(CMP(I32(b!), '>=', I32(a!)));
  } else if (instr.TAG === 'i32.ge_u') {
    const a = stack.pop(),
      b = stack.pop();
    stack.push(CMP(U32(b!), '>=', U32(a!)));
  } else if (instr.TAG === 'i32.div_s') {
    const a = stack.pop(),
      b = stack.pop();
    // UB: callers must keep integer div/rem operands valid; JS output has no trap/error model.
    stack.push(`((${I32(b!)} / ${I32(a!)}) | 0)`);
  } else if (instr.TAG === 'i32.div_u') {
    const a = stack.pop(),
      b = stack.pop();
    stack.push(`((${U32(b!)} / ${U32(a!)}) >>> 0)`);
  } else if (instr.TAG === 'i32.rem_s') {
    const a = stack.pop(),
      b = stack.pop();
    stack.push(`((${I32(b!)} % ${I32(a!)}) | 0)`);
  } else if (instr.TAG === 'i32.rem_u') {
    const a = stack.pop(),
      b = stack.pop();
    stack.push(`((${U32(b!)} % ${U32(a!)}) >>> 0)`);
  } else if (instr.TAG === 'i32.neg') {
    stack.push(`((-${I32(stack.pop()!)}) | 0)`);
  } else if (['f32.neg', 'f64.neg'].includes(instr.TAG)) {
    stack.push(`(-${stack.pop()})`);
  } else if (instr.TAG === 'i32.andnot') {
    const a = BIT(stack.pop()!),
      b = BIT(stack.pop()!);
    stack.push(`(${b} & ~${a})`);
  } else if (instr.TAG === 'i32.clz') {
    const a = stack.pop();
    // clz(0) = 32 per spec; Math.clz32 already does that.
    stack.push(`(Math.clz32((${a})>>>0)|0)`);
  } else if (instr.TAG === 'i32.ctz') {
    const a = stack.pop();
    // ctz(0) = 32; for x!=0: ctz = 31 - clz(x & -x)
    stack.push(`(()=>{const x=((${a})>>>0);return x?((31-Math.clz32(x&-x))|0):32;})()`);
  } else if (instr.TAG === 'i32.popcnt') {
    const a = stack.pop();
    // HAKMEM / Hacker's Delight popcount, kept in 32-bit via >>> and Math.imul
    stack.push(
      `(()=>{let x=((${a})>>>0);x-=((x>>>1)&0x55555555);x=(x&0x33333333)+((x>>>2)&0x33333333);x=(x+(x>>>4))&0x0f0f0f0f;return (Math.imul(x,0x01010101)>>>24)|0;})()`
    );
  } else if (instr.TAG === 'memory.size') {
    // Wasm reports memory size in 64KiB pages; native Wasm rounds byte memory up to pages.
    stack.push(`(Math.ceil(__buf.byteLength / 65536) | 0)`);
  } else if (instr.TAG === 'memory.grow') {
    // JS output keeps const typed-array views for performance; grow replaces or
    // detaches the backing buffer, so silently emitting it would leave stale views.
    throw new Error('memory.grow is not supported by JS output with fixed-size memory views');
  } else if (instr.TAG === 'checkBounds') {
    const message = JSON.stringify('Memory access out of bounds in ' + instr.data);
    return `if (${stack.pop()!}) throw new RangeError(${message})`;
  } else if (instr.TAG === 'memory.fill') {
    const len = U32(stack.pop()!);
    const value = stack.pop()!;
    const pos = U32(stack.pop()!);
    return `__awasm_fill(${value}, ${pos}, ${ADD(pos, len)})`;
  } else if (instr.TAG === 'memory.copy') {
    // [dstPos, srcPos, len]
    const len = U32(stack.pop()!);
    const srcPos = U32(stack.pop()!);
    const dstPos = U32(stack.pop()!);
    //exp.copyWithin(dst, src, src + len)
    return `memory.copyWithin(${dstPos}, ${srcPos}, ${ADD(srcPos, len)});`;
    // lines.push(`memory.subarray(${dstPos}).set(memory.subarray(${srcPos}, ${ADD(srcPos, len)}));`);
  } else if (instr.TAG === 'drop') {
    stack.pop();
  } else if (instr.TAG.includes('atomic')) {
    throw new Error('atomics are not supported in JS backend: ' + instr.TAG);
  } else {
    throw new Error('unkown instr: ' + instr.TAG);
  }
  return;
}

function generateInstructions(fn: any, opts: CompilerOpts = {}, isLE = true) {
  const name = fn.name;
  if (!name) throw new Error('unknown name');
  const { instructions } = fn;
  const inputs: string[] = fn.inputs.map((_: any, i: number) => `v${i}`);
  const localInits: string[] = [];
  let localId = inputs.length;
  for (const { type, count } of fn.locals || []) {
    const init = type === 'i64' ? '0n' : '0';
    for (let k = 0; k < Number(count); k++) localInits.push(`v${localId++} = ${init}`);
  }

  const stack = new Stack();
  const lines: string[] = [];
  if (localInits.length) lines.push(`let ${localInits.join(', ')};`);
  let maxCallIdx = 0;
  let labelIdx = 0;
  let stackTmpIdx = 0;

  const stackPop = (pos: number) => {
    if (!stack.length) {
      console.log('INSTR', instructions[pos], instructions.slice(pos - 5, pos + 5));
      throw new Error('empty stack');
    }
    return stack.pop()!;
  };
  const preserveStackRefs = (id: number) => {
    if (!stack.length) return;
    const varName = `v${id}`;
    const re = new RegExp(`\\b${varName}\\b`);
    if (!stack.some((s) => re.test(s))) return;
    const tmp = `__awasm_stack${stackTmpIdx++}`;
    const reAll = new RegExp(`\\b${varName}\\b`, 'g');
    for (let k = 0; k < stack.length; k++) stack[k] = stack[k].replace(reAll, tmp);
    lines.push(`const ${tmp} = ${varName};`);
  };
  const materializeMem = (value: string) => {
    const tmp = `__awasm_mem${stackTmpIdx++}`;
    lines.push(`const ${tmp} = ${value};`);
    return tmp;
  };
  const flushMemStack = () => {
    for (let k = 0; k < stack.length; k++) {
      if (!stack.mem[k]) continue;
      stack[k] = materializeMem(stack[k]);
      stack.mem[k] = false;
    }
  };

  const blockStack: { kind: 'loop' | 'block'; label: string }[] = [];
  for (let pos = 0; pos < instructions.length; pos++) {
    const i = instructions[pos];
    if (i.TAG === 'local.get') {
      stack.push(`v${Number(i.data)}`);
    } else if (i.TAG === 'local.tee') {
      const id = Number(i.data);
      const value = stackPop(pos);
      preserveStackRefs(id);
      lines.push(`v${id} = ${value};`);
      stack.push(`v${id}`);
    } else if (i.TAG === 'local.set') {
      const id = Number(i.data);
      const value = stackPop(pos);
      preserveStackRefs(id);
      lines.push(`v${id} = ${value};`);
    } else if (i.TAG === 'br' || i.TAG === 'br_if') {
      const cond = i.TAG === 'br_if' ? conditionValue(stackPop(pos)) : undefined;
      const target = blockStack[blockStack.length - 1 - Number(i.data)];
      if (!target) throw new Error('wrong br target');
      const jmp = `${target.kind === 'loop' ? 'continue' : 'break'} ${target.label};`;
      lines.push(`${cond ? `if (${cond}) ` : ''}${jmp}`);
    } else if (i.TAG === 'block' || i.TAG === 'loop') {
      if (i.data !== 'void') throw new Error('non-void block/loop is not supported in JS backend');
      if (stack.length) throw new Error('non empty stack at block/loop');
      const label = `L${labelIdx++}`;
      blockStack.push({ kind: i.TAG, label });
      lines.push(`${label}: ${i.TAG === 'loop' ? 'for (;;)' : ''} {`);
    } else if (i.TAG === 'call') {
      const argsArr: string[] = [];
      for (let k = 0; k < i.opts.inputsCnt; k++) argsArr.unshift(stackPop(pos));
      flushMemStack();
      if (i.opts.outTypes.length === 0) {
        lines.push(`${i.data}(${argsArr.join(', ')});`);
      } else {
        const tmp = `r${maxCallIdx++}`;
        lines.push(`const ${tmp} = ${i.data}(${argsArr.join(', ')});`);
        if (i.opts.outTypes.length === 1) stack.push(tmp);
        else
          for (let k = 0; k < i.opts.outTypes.length; k++)
            stack.push(opts.jsOutObject && !i.opts.isImport ? `${tmp}.r${k}` : `${tmp}[${k}]`);
      }
    } else if (i.TAG === 'end') {
      const target = blockStack.pop();
      if (target) {
        if (stack.length) throw new Error('non empty stack');
        lines.push(`${target.kind === 'loop' ? `break ${target.label};` : ''}}`);
        continue;
      }
      const ret =
        stack.length === 1
          ? stack.pop()!
          : stack.length === 0
            ? ''
            : opts.jsOutObject
              ? genObject(Object.fromEntries(Array.from(stack, (v, k) => [`r${k}`, v])))
              : `[${Array.from(stack).join(', ')}]`;
      stack.clear();
      lines.push(`return ${ret};`);
    } else {
      const line = processInstructions(i, stack, isLE, materializeMem);
      if (!line) continue; // pushed to stack
      flushMemStack();
      lines.push(line);
    }
  }
  if (stack.length) throw new Error('non empty stack at the end');
  return `function ${name}(${inputs.join(', ')}) {\n${lines.join('\n')}\n}`;
}

/**
 * Generates the pure JavaScript fallback implementation for a lowered module.
 *
 * @param mod - Lowered Wasm-compatible module description.
 * @param importEmbed - Embedded import callbacks by module name.
 * @param opts - Compiler options. {@link CompilerOpts}
 * @returns JavaScript source that builds an instance object without using
 * the WebAssembly namespace.
 * @throws If duplicate generated function names are found. {@link Error}
 * @example
 * ```js
 * import { createJS } from '@awasm/compiler/js.js';
 *
 * createJS({ name: 'demo', memory: { size: 0 }, functions: [] }, { env: {} });
 * ```
 */
export function createJS(
  mod: WasmModule,
  importEmbed: ImportEmbed,
  opts: CompilerOpts = {}
): string {
  if (!P.utils.isPlainObject(mod))
    throw new TypeError(`"mod" expected object, got type=${typeof mod}`);
  aarray(mod.functions, 'mod.functions');
  if (importEmbed !== undefined && !P.utils.isPlainObject(importEmbed))
    throw new TypeError(`"importEmbed" expected object, got type=${typeof importEmbed}`);
  if (!P.utils.isPlainObject(opts))
    throw new TypeError(`"opts" expected object, got type=${typeof opts}`);
  const modMemory = mod.memory || { size: 0 };
  if (opts.useThreads || modMemory.shared)
    throw new Error('shared/threaded memory is not supported by createJS');
  // JS output consumes compiler-normalized instructions, not arbitrary
  // raw Wasm control opcodes.
  // Keep this path free of the WebAssembly namespace; it is the wasm-less fallback target.
  // Compiler JS should reach here with i64/u64 lowered to i32/u32 parts.
  // BigInt paths are too slow.
  const createBuf = `new ArrayBuffer(${modMemory.size})`;
  const ident = /^[A-Za-z_$][0-9A-Za-z_$]*$/;
  const reservedFnNames = new Set(
    `arguments await break case catch class const continue debugger default delete do else enum eval
export extends false finally for function if implements import in instanceof interface let new null
package private protected public return static super switch this throw true try typeof undefined var
void while with yield buffer code codeFn env init_module instance memory memoryExport memory_i8
memory_i16 memory_i32 memory_u16 memory_u32 memory_view module pool segments workers
Array ArrayBuffer Atomics BigInt DataView Error Float32Array Float64Array Infinity Int8Array
Int16Array Int32Array Math
NaN Number Object SharedArrayBuffer Uint8Array Uint16Array Uint32Array WebAssembly _cache _exports
_imports _importsEmbed __buf atob parseInt`.split(/\s+/)
  );
  const unsafeFnName = (name: string) =>
    !ident.test(name) || reservedFnNames.has(name) || /^(?:[vr]\d+|__awasm_)/.test(name);
  const usedFnNames = new Set<string>();
  const jsFnNames: Record<string, string> = {};
  let nextFnName = 0;
  for (const fn of mod.functions) {
    if (jsFnNames[fn.name]) throw new Error(`createJS: re-declared function ${fn.name}`);
    let jsName = unsafeFnName(fn.name) ? '' : fn.name;
    while (!jsName || usedFnNames.has(jsName)) jsName = `__awasm_fn${nextFnName++}`;
    usedFnNames.add(jsName);
    jsFnNames[fn.name] = jsName;
  }
  const fixInstructions = (fn: ElementOf<typeof mod.functions>) => ({
    ...fn,
    name: jsFnNames[fn.name],
    instructions: fn.instructions!.map((i: any) =>
      i.TAG === 'call' && typeof i.data === 'string' && jsFnNames[i.data]
        ? { ...i, data: jsFnNames[i.data] }
        : i
    ),
  });
  const fnBody = mod.functions
    .filter((f) => !f.import)
    .map((fn) => generateInstructions(fixInstructions(fn), opts, true))
    .join('\n');
  const data: { offset: number; bytes: Uint8Array }[] = [];
  if (mod.data !== undefined) {
    aarray(mod.data, 'mod.data');
    for (const seg of mod.data) {
      if (!P.utils.isPlainObject(seg))
        throw new TypeError(`"mod.data[]" expected object, got type=${typeof seg}`);
      if (!Number.isSafeInteger(seg.offset) || seg.offset < 0)
        throw new RangeError(
          `data segment offset must be non-negative safe integer: ${seg.offset}`
        );
      if (!(seg.bytes instanceof Uint8Array))
        throw new TypeError(`data segment bytes expected Uint8Array, got type=${typeof seg.bytes}`);
      if (seg.offset + seg.bytes.length > modMemory.size)
        throw new RangeError(
          `data segment [${seg.offset}, ${seg.offset + seg.bytes.length}) exceeds memory size ${modMemory.size}`
        );
      if (seg.bytes.length) data.push(seg);
    }
  }
  const need = (name: string) => new RegExp(`\\b${name}\\b`).test(fnBody);
  const needFill = need('__awasm_fill');
  const needEnv = !!modMemory.import || mod.functions.some((f) => f.import);
  let out = '\n';
  if (needEnv) out += `const env = _imports.env;\n`;
  // JS fallback/worker-pool paths may not have a WebAssembly.Memory object, so
  // imported JS memory intentionally accepts any memory-like object with a buffer.
  out += `const __buf = ${modMemory.import ? `env && env._memory ? env._memory.buffer : ${createBuf}` : createBuf};\n`;
  out += `if (!(__buf instanceof ArrayBuffer)) throw new Error('wrong buffer');\n`;
  // Internal stuff
  out += '\n';
  if (need('memory') || needFill || data.length) out += `const memory = new Uint8Array(__buf);\n`;
  for (const seg of data) {
    const bytesExpr = opts.wasmAsHex
      ? `Uint8Array.from(\`\n${hexLiteral(seg.bytes)}\n\`.match(/[0-9a-f]{2}/g), (i) => parseInt(i, 16))`
      : `Uint8Array.from(atob('${base64.encode(seg.bytes)}'), char => char.charCodeAt(0))`;
    out += `memory.set(${bytesExpr}, ${seg.offset});\n`;
  }
  const aligned2 = !modMemory.import && (modMemory.size & 1) === 0;
  const aligned4 = !modMemory.import && (modMemory.size & 3) === 0;
  if (need('memory_i8')) out += `const memory_i8 = new Int8Array(__buf);\n`;
  if (need('memory_u16'))
    out += `const memory_u16 = new Uint16Array(__buf${aligned2 ? '' : ', 0, __buf.byteLength >>> 1'});\n`;
  if (need('memory_i16'))
    out += `const memory_i16 = new Int16Array(__buf${aligned2 ? '' : ', 0, __buf.byteLength >>> 1'});\n`;
  if (need('memory_u32'))
    out += `const memory_u32 = new Uint32Array(__buf${aligned4 ? '' : ', 0, __buf.byteLength >>> 2'});\n`;
  if (need('memory_i32') || needFill)
    out +=
      `const memory_i32 = new Int32Array(__buf` +
      `${need('memory_i32') && aligned4 ? '' : ', 0, __buf.byteLength >>> 2'});\n`;
  if (need('memory_view')) out += `const memory_view = new DataView(__buf);\n`;
  // Short aligned fills avoid the native bulk-operation overhead. Keep the
  // native fallback for clamped ranges and detached or empty memory views.
  if (needFill)
    out += `function __awasm_fill(value, start, end) {
  if (memory.length && start >= 0 && end >= start && end <= memory_i32.byteLength &&
      end - start <= 128 && (start | 0) === start && (end | 0) === end && !((start | end) & 3)) {
    const word = (value & 255) * 0x01010101;
    for (let i = start >>> 2; i < end >>> 2; i++) memory_i32[i] = word;
    return memory;
  }
  return memory.fill(value, start, end);
}\n`;
  const importFns: Record<string, string[]> = {};
  for (const f of mod.functions.filter((f) => f.import)) {
    const modName = f.module || 'env';
    if (!importFns[modName]) importFns[modName] = [];
    const jsName = jsFnNames[f.name];
    importFns[modName].push(jsName === f.name ? f.name : `${JSON.stringify(f.name)}: ${jsName}`);
  }
  // Function imports keep the explicit import module; env is just the default.
  for (const modName in importFns) {
    const src = modName === 'env' ? 'env' : `_imports[${JSON.stringify(modName)}]`;
    out += `const {${importFns[modName].join(', ')}} = ${src};\n`;
  }
  out += fnBody;
  out += '\n';
  const exportMap: Record<string, string> = {};
  for (const fn of mod.functions) if (fn.export) exportMap[fn.name] = jsFnNames[fn.name];
  if (modMemory.export) exportMap.memory = `{ buffer: __buf }`;
  out += `const instance = { exports: ${genObject(exportMap)}};\n`;
  return out;
}

/**
 * Generates a JavaScript prelude that instantiates embedded Wasm bytes.
 *
 * @param mod - Lowered Wasm-compatible module description.
 * @param code - Wasm binary bytes.
 * @param importEmbed - Embedded import callbacks by module name.
 * @param opts - Compiler options. {@link CompilerOpts}
 * @returns JavaScript source that creates `module` and `instance` bindings.
 * @example
 * ```js
 * import { wrapWASM } from '@awasm/compiler/js.js';
 *
 * wrapWASM({ name: 'demo', memory: { size: 0 }, functions: [] }, new Uint8Array(), { env: {} });
 * ```
 */
export function wrapWASM(
  mod: WasmModule,
  code: Uint8Array,
  importEmbed: ImportEmbed,
  opts: CompilerOpts = {}
): string {
  if (!P.utils.isPlainObject(mod))
    throw new TypeError(`"mod" expected object, got type=${typeof mod}`);
  if (importEmbed !== undefined && !P.utils.isPlainObject(importEmbed))
    throw new TypeError(`"importEmbed" expected object, got type=${typeof importEmbed}`);
  if (!P.utils.isPlainObject(opts))
    throw new TypeError(`"opts" expected object, got type=${typeof opts}`);
  const wasmMem = (mod: WasmModule) => {
    const { opts } = wasmMemoryOpts(mod);
    return `new WebAssembly.Memory(${genObject({ initial: opts.initial, maximum: opts.maximum, shared: opts.flags.shared })})`;
  };
  const codeExpr = opts.wasmAsHex
    ? `Uint8Array.from(
\`
${hexLiteral(code)}
\`
  .match(/[0-9a-f]{2}/g),
  (i) => parseInt(i, 16)
)`
    : `Uint8Array.from(atob('${base64.encode(code)}'), char => char.charCodeAt(0))`;
  return `
${initWorkers(importEmbed, opts)};
if (!_imports.env._memory) _imports.env._memory = ${wasmMem(mod)};
const code = ${codeExpr};
const module = new WebAssembly.Module(code);
const instance = new WebAssembly.Instance(module, _imports);
`;
}

/** Embedded import callback source strings by import module and function name. */
export type ImportEmbed = Record<string, Record<string, string>>;
/** Generated wrapper source and declaration strings. */
export type WrappedModule = {
  /** Raw IIFE body used by `exec`. */
  raw: string;
  /** Generated TypeScript return type body. */
  typeRaw: string;
  /** Generated ES module default export source. */
  modFn: string;
  /** Generated ES module declaration source. */
  modFnType: string;
};

/**
 * Wraps generated backend source with public exports, memory views, and types.
 *
 * @param mod - Lowered Wasm-compatible module description.
 * @param code - Backend implementation source.
 * @param segments - Allocated memory segment metadata.
 * @param importEmbed - Embedded import callbacks by module name.
 * @param opts - Compiler options. {@link CompilerOpts}
 * @returns Raw wrapper source plus generated type declarations.
 * @throws If an exported function or memory type cannot be represented. {@link Error}
 * @example
 * ```js
 * import { wrapModule } from '@awasm/compiler/js.js';
 *
 * wrapModule({ name: 'demo', memory: { size: 0 }, functions: [] }, '', {}, { env: {} });
 * ```
 */
export function wrapModule(
  mod: WasmModule,
  code: string,
  segments: any,
  importEmbed: ImportEmbed,
  opts: CompilerOpts = {}
): WrappedModule {
  if (!P.utils.isPlainObject(mod))
    throw new TypeError(`"mod" expected object, got type=${typeof mod}`);
  aarray(mod.functions, 'mod.functions');
  if (typeof code !== 'string')
    throw new TypeError(`"code" expected string, got type=${typeof code}`);
  if (!P.utils.isPlainObject(segments))
    throw new TypeError(`"segments" expected object, got type=${typeof segments}`);
  if (importEmbed !== undefined && !P.utils.isPlainObject(importEmbed))
    throw new TypeError(`"importEmbed" expected object, got type=${typeof importEmbed}`);
  if (!P.utils.isPlainObject(opts))
    throw new TypeError(`"opts" expected object, got type=${typeof opts}`);
  const embed = importEmbed || {};
  const hasCustomEmbeddedImport = Object.keys(embed).some((k) => k !== 'env');
  // Custom embedded import modules must merge like env; otherwise caller-provided
  // functions for the same module replace embedded callbacks instead of extending them.
  const mergeImports = hasCustomEmbeddedImport
    ? [
        `_imports = {..._importsEmbed, ..._imports};`,
        `for (const k in _importsEmbed) _imports[k] = ` +
          `{..._importsEmbed[k], ...(_imports[k] || {})};`,
      ].join('\n')
    : `_imports = {..._importsEmbed,..._imports, env: {..._importsEmbed.env, ..._imports.env}};`;
  // Wrapped modules expose memory through exported wasm memory; raw
  // imported-only memory is unsupported.
  let moduleStr = `
const _importsEmbed = ${genObject({ env: {}, ...embed })};
${mergeImports}

${code}
${opts.useThreads ? '_imports.env.initWorkers()' : ''};
const _exports = instance.exports;
const buffer = _exports.memory ? _exports.memory.buffer : new ArrayBuffer(0);
const memoryExport = new Uint8Array(buffer, 0, ${mod.memory ? mod.memory.size : 'buffer.length'});
`;
  if (opts.useThreads) moduleStr = `\nconst workers = [];\n${moduleStr}`;
  //  const types = genTypes(fns, segments, opts);
  // Freeze applies to generated wrapper containers, including segment chunk arrays.
  const views = memViews(segments, opts);
  moduleStr += `const segments = ${freeze(genObject(views), opts)};\n`;
  // Build types
  let segmentsType = `{\n`;
  for (const v in views)
    segmentsType += `    readonly ${v.includes('.') ? `'${v}'` : v}: ${v.endsWith('chunks') ? 'ReadonlyArray<Uint8Array>' : 'Uint8Array'};\n`;
  segmentsType += '  };';
  const mapType = (t: string) => {
    if (t === 'i32' || t === 'f32' || t === 'f64') return 'number';
    if (t === 'i64') return 'bigint';
    throw new Error('unknown type: ' + t);
  };
  const mapFn = (f: any) => {
    const outType = f.outputs.length
      ? f.outputs.length === 1
        ? mapType(f.outputs[0])
        : `[${f.outputs.map((i: string) => mapType(i)).join(', ')}]`
      : 'void';
    return `${f.name}(${f.inputs.map((i: string, j: number) => `v${j}: ${mapType(i)}`).join(', ')}): ${outType};`;
  };

  let fnsType = '';
  for (const f of mod.functions) {
    if (!f.export) continue;
    fnsType += `  ${mapFn(f)}\n`;
  }
  const fullType = `{
  readonly memory: Uint8Array;
  readonly segments: ${segmentsType}
${fnsType}}`;
  const iifeRaw = `${moduleStr}\nreturn ${freeze(`{ ..._exports, memory: memoryExport, segments ${opts.useThreads ? ', workers, initWorkers' : ''} }`, opts)};`;
  // IIFE vs top level:
  // - IIFE can be instantiated on call site: opt specialization, each instance has own memory
  // - top level: code re-use, same memory, maybe less 'deopt huge function' since huge function
  //   is now module? (not sure)
  let modFn = `export default function ${mod.name}(_imports = {}, pool){${iifeRaw}}`;
  if (opts.reuseModule) {
    modFn = `
function init_module(_imports = {}, pool){${iifeRaw}}
let _cache;
export default function ${mod.name}(_imports = {}, pool){
  if (_cache) return _cache;
  return (_cache = init_module(_imports, pool));
}`;
  }
  const res = {
    raw: iifeRaw,
    typeRaw: fullType,
    modFn,
    modFnType: `export default function ${mod.name}(_imports?: any, pool?: any): ${fullType};`,
  };
  return res;
}

/**
 * Executes generated wrapper source immediately.
 *
 * @param code - Raw wrapper source or object returned by `wrapModule`.
 * @param _imports - Imports passed to the wrapper.
 * @param pool - Optional worker pool object for threaded modules.
 * @returns The generated module exports.
 * @example
 * ```js
 * exec('return { value: 1 };');
 * ```
 */
export function exec(code: string | WrappedModule, _imports: {} = {}, pool?: any): any {
  if (typeof code !== 'string') code = code.raw;
  return new Function('_imports', 'pool', code)(_imports, pool);
}
