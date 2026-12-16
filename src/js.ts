import { base64, hex } from '@scure/base';
import * as P from 'micro-packed';
import type { CompilerOpts } from './codegen.ts';
import type { MemOpts } from './memory.ts';
import { aarray, chunks, type ElementOf } from './utils.ts';
import { validateDataSegments, wasmMemoryOpts, type WasmModule } from './wasm.ts';
import { initWorkers } from './workers.ts';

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

function memSegment(name: string, s: MemOpts) {
  const res: Record<string, string> = {};
  for (const [k, [pos, len, chunksCount, chunkSize]] of Object.entries(s.subRegions!)) {
    const regionName = k ? `${name}.${k}` : name;
    const chunkPos = pos ? `${pos} + i*${chunkSize}` : `i*${chunkSize}`;
    if (len >= chunkSize) res[regionName] = `new Uint8Array(memoryExport.buffer, ${pos}, ${len})\n`;
    const chunkLen = Math.min(len, chunkSize);
    const expr =
      chunksCount === 1
        ? `[new Uint8Array(memoryExport.buffer, ${pos}, ${chunkLen})]`
        : `Array.from({length: ${chunksCount}},` +
          `(_,i)=>new Uint8Array(memoryExport.buffer, ${chunkPos}, ${chunkLen}))`;
    res[`${regionName}_chunks`] = `Object.freeze(${expr})\n`;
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
  for (const [name, s] of Object.entries(segments)) Object.assign(res, memSegment(name, s));
  return res;
}

const isNumber = (n: string | number) => (typeof n === 'number' ? true : `${+n}` === n);
const simpleName = (src: string) => /^[A-Za-z_$][0-9A-Za-z_$]*$/.test(src);

const INFIX_I32: Record<string, string> = {
  'i32.and': '&',
  'i32.or': '|',
  'i32.xor': '^',
  'i32.shl': '<<',
  'i32.shr_u': '>>>',
  'i32.shr_s': '>>',
};
const INFIX_FLOAT: Record<string, [string, boolean]> = {
  'f32.add': ['+', true],
  'f32.sub': ['-', true],
  'f32.mul': ['*', true],
  'f32.div': ['/', true],
  'f64.add': ['+', false],
  'f64.sub': ['-', false],
  'f64.mul': ['*', false],
  'f64.div': ['/', false],
};
const CMP_I32: Record<string, [string, boolean]> = {
  'i32.eq': ['===', true],
  'i32.ne': ['!==', true],
  'i32.lt_s': ['<', true],
  'i32.lt_u': ['<', false],
  'i32.gt_s': ['>', true],
  'i32.gt_u': ['>', false],
  'i32.le_s': ['<=', true],
  'i32.le_u': ['<=', false],
  'i32.ge_s': ['>=', true],
  'i32.ge_u': ['>=', false],
};
const CMP_FLOAT: Record<string, string> = {
  eq: '===',
  ne: '!==',
  lt: '<',
  gt: '>',
  le: '<=',
  ge: '>=',
};
const DIV_REM_I32: Record<string, [string, boolean]> = {
  'i32.div_s': ['/', true],
  'i32.div_u': ['/', false],
  'i32.rem_s': ['%', true],
  'i32.rem_u': ['%', false],
};
const MATH_UNARY = /* @__PURE__ */ new Set(['abs', 'ceil', 'floor', 'trunc', 'sqrt']);
const MIN_MAX_OPS = /* @__PURE__ */ new Set([
  'f32.min',
  'f64.min',
  'i32.min_s',
  'i32.min_u',
  'f32.max',
  'f64.max',
  'i32.max_s',
  'i32.max_u',
]);
const NEAREST_FN =
  `((x)=>{` +
  `if (x !== x || x === Infinity || x === -Infinity) return x;` +
  `const f = Math.floor(x);` +
  `const d = x - f;` +
  `let r = d < 0.5 ? f : d > 0.5 ? f + 1 : ((f % 2) === 0 ? f : f + 1);` +
  `return r === 0 ? ((x < 0 || 1/x === -Infinity) ? -0 : 0) : r;` +
  `})`;

// JS based stack machine for wasm compat
type Instr = any;
/**
 * Per instruction codegen (main part)
 */
function processInstructions(
  instr: Instr,
  stack: string[],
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
  const ARG = (value: string) => (simpleName(value) || isNumber(value) ? value : `(${value})`);
  const U32_BODY = (value: string) => (isNumber(value) ? `${+value >>> 0}` : `${ARG(value)} >>> 0`);
  const I32_BODY = (value: string) => (isNumber(value) ? `${+value | 0}` : `${ARG(value)} | 0`);
  const U32 = (value: string) => (isNumber(value) ? U32_BODY(value) : `(${U32_BODY(value)})`);
  const I32 = (value: string) => (isNumber(value) ? I32_BODY(value) : `(${I32_BODY(value)})`);
  const POP = () => stack.pop()!;
  const PAIR = (): [string, string] => {
    const right = POP();
    const left = POP();
    return [left, right];
  };
  const pushMem = (expr: string) => stack.push(materialize ? materialize(expr) : expr);
  // Wasm memory addresses are unsigned i32 values, and memarg offsets are unsigned.
  // OOB memory access is UB for this JS target; it does not synthesize Wasm traps.
  const OFF = (addr: string, offset: number) => ADD(U32(addr), `${offset >>> 0}`);
  const ALIGNED = (byte: string, bs: 2 | 4) => isNumber(byte) && (+byte & (bs - 1)) === 0;
  const IDX = (addr: string, offset: number, shift: number) => {
    const byte = OFF(addr, offset);
    return isNumber(byte) ? `${+byte >>> shift}` : `${ARG(byte)} >>> ${shift}`;
  };

  const tag: string = instr.TAG;
  if (tag === 'i32.const' || tag === 'f32.const' || tag === 'f64.const') {
    stack.push(`${instr.data}`);
  } else if (tag === 'i32.add' || tag === 'i32.sub') {
    const [left, right] = PAIR();
    stack.push(`((${left} ${tag === 'i32.add' ? '+' : '-'} ${right}) | 0)`);
  } else if (tag === 'i32.mul') {
    const [left, right] = PAIR();
    stack.push(`Math.imul(${left}, ${right})`);
  } else if (INFIX_I32[tag]) {
    const [left, right] = PAIR();
    stack.push(`(${left} ${INFIX_I32[tag]} ${right})`);
  } else if (INFIX_FLOAT[tag]) {
    const [op, isF32] = INFIX_FLOAT[tag];
    const [left, right] = PAIR();
    const expr = `${left} ${op} ${right}`;
    stack.push(isF32 ? `Math.fround(${expr})` : `(${expr})`);
  } else if (MIN_MAX_OPS.has(tag)) {
    const [left, right] = PAIR();
    const kind = tag.split('.')[1];
    const op = kind.slice(0, 3);
    const unsigned = kind.endsWith('_u');
    const signed = kind.endsWith('_s');
    const suffix = unsigned ? ' >>> 0' : signed ? ' | 0' : '';
    const expr = `Math.${op}(${left}${suffix}, ${right}${suffix})`;
    stack.push(unsigned ? `(${expr} | 0)` : expr);
  } else if (CMP_I32[tag]) {
    const [op, signed] = CMP_I32[tag];
    const [left, right] = PAIR();
    const wrap = signed ? I32 : U32;
    stack.push(`((${wrap(left)} ${op} ${wrap(right)}) | 0)`);
  } else if (DIV_REM_I32[tag]) {
    const [op, signed] = DIV_REM_I32[tag];
    const [left, right] = PAIR();
    const wrap = signed ? I32 : U32;
    // UB: callers must keep integer div/rem operands valid; JS output has no trap/error model.
    stack.push(`((${wrap(left)} ${op} ${wrap(right)}) ${signed ? '| 0' : '>>> 0'})`);
  } else if ((tag.startsWith('f32.') || tag.startsWith('f64.')) && CMP_FLOAT[tag.slice(4)]) {
    const [left, right] = PAIR();
    stack.push(`+(${left} ${CMP_FLOAT[tag.slice(4)]} ${right})`);
  } else if ((tag.startsWith('f32.') || tag.startsWith('f64.')) && MATH_UNARY.has(tag.slice(4))) {
    const op = tag.slice(4);
    const expr = `Math.${op}(${POP()})`;
    // f32.sqrt must round back to binary32; Math.sqrt returns f64.
    stack.push(tag === 'f32.sqrt' ? `Math.fround(${expr})` : expr);
  } else if (tag === 'f32.copysign' || tag === 'f64.copysign') {
    const [x, y] = PAIR();
    const isF32 = tag === 'f32.copysign';
    const sign = isF32
      ? `(new Uint32Array(new Float32Array([${y}]).buffer)[0] >>> 31)`
      : `(new Uint32Array(new Float64Array([${y}]).buffer)[1] >>> 31)`;
    const body = `(${sign} ? -Math.abs(${x}) :  Math.abs(${x}))`;
    stack.push(isF32 ? `Math.fround${body}` : body);
  } else if (tag === 'i32.reinterpret_f32') {
    stack.push(`(new Int32Array(new Float32Array([${POP()}]).buffer)[0])`);
  } else if (tag === 'f32.reinterpret_i32') {
    stack.push(`(new Float32Array(new Int32Array([${POP()}]).buffer)[0])`);
  } else if (tag === 'i32.reinterpret_f64_low') {
    stack.push(`(new Uint32Array(new Float64Array([${POP()}]).buffer)[0])`);
  } else if (tag === 'i32.reinterpret_f64_high') {
    stack.push(`(new Uint32Array(new Float64Array([${POP()}]).buffer)[1])`);
  } else if (tag === 'f64.reinterpret_i32') {
    const [lo, hi] = PAIR();
    stack.push(`(new Float64Array(new Uint32Array([${lo}, ${hi}]).buffer)[0])`);
  } else if (tag === 'f32.demote_f64') {
    stack.push(`Math.fround(${POP()})`);
  } else if (tag === 'f32.convert_i32_s') {
    stack.push(`Math.fround(${I32_BODY(POP())})`);
  } else if (tag === 'f32.convert_i32_u') {
    stack.push(`Math.fround(${U32_BODY(POP())})`);
  } else if (tag === 'f64.convert_i32_s') {
    stack.push(I32(POP()));
  } else if (tag === 'f64.convert_i32_u') {
    stack.push(U32(POP()));
  } else if (tag === 'i32.trunc_f32_u' || tag === 'i32.trunc_f64_u') {
    stack.push(`((Math.trunc(${POP()}) >>> 0) | 0)`);
  } else if (tag === 'i32.trunc_f32_s' || tag === 'i32.trunc_f64_s') {
    stack.push(`(Math.trunc(${POP()}) | 0)`);
  } else if (tag === 'f64.promote_f32') {
    stack.push(`${POP()}`);
  } else if (tag === 'i32.not') {
    stack.push(`(~${POP()})`);
  } else if (tag === 'i32.abs') {
    stack.push(`(Math.abs(${I32_BODY(POP())}) | 0)`);
  } else if (tag === 'f32.rem' || tag === 'f64.rem') {
    const [left, right] = PAIR();
    const expr =
      tag === 'f32.rem' ? 'Math.fround(a-(Math.trunc(a/b)*b))' : '(a-(Math.trunc(a/b)*b))';
    stack.push(
      `((a,b)=>(Math.abs(b)===Infinity?(Math.abs(a)===Infinity?NaN:a):${expr}))(${left},${right})`
    );
  } else if (tag === 'f32.nearest' || tag === 'f64.nearest') {
    const expr = `${NEAREST_FN}(${POP()})`;
    stack.push(tag === 'f32.nearest' ? `Math.fround(${expr})` : expr);
  } else if (tag === 'f32.eqz' || tag === 'f64.eqz') {
    stack.push(`+(${POP()} === 0)`);
  } else if (tag === 'f32.isNaN' || tag === 'f64.isNaN') {
    stack.push(`(Number.isNaN(${POP()}) ? 1 : 0)`);
  } else if (tag === 'i32.rotr') {
    const [left, right] = PAIR();
    stack.push(`(((${left} >>> ${right}) | (${left} << (32 - ${right}))))`);
  } else if (tag === 'i32.rotl') {
    const [left, right] = PAIR();
    stack.push(`((${left} << ${right}) | ((${left} >>> (32 - ${right})) >>> 0))`);
  } else if ((tag.includes('.load') || tag.includes('.store')) && !tag.includes('atomic')) {
    const val = tag.includes('.store') ? POP() : undefined;
    const addr = POP();
    const offset = OFF(addr, instr.data.offset);
    const offset2 = IDX(addr, instr.data.offset, 1);
    const offset4 = IDX(addr, instr.data.offset, 2);
    const useTA = isLE && !instr.data.swapEndianness;
    const align2 = instr.data.trustedAlign ? instr.data.align >= 1 : ALIGNED(offset, 2);
    const align4 = instr.data.trustedAlign ? instr.data.align >= 2 : ALIGNED(offset, 4);
    const useTA2 = useTA && align2;
    const useTA4 = useTA && align4;
    const LE = instr.data.swapEndianness ? 'false' : 'true';
    if (tag === 'i32.load' && useTA4) pushMem(`memory_i32[${offset4}]`);
    else if (tag === 'i32.load16_u' && useTA2) pushMem(`memory_u16[${offset2}]`);
    else if (tag === 'i32.load16_s' && useTA2) pushMem(`memory_i16[${offset2}]`);
    else if (tag === 'i32.load8_u') pushMem(`memory[${offset}]`);
    else if (tag === 'i32.load8_s') pushMem(`memory_i8[${offset}]`);
    else if (tag === 'i32.load') pushMem(`memory_view.getInt32(${offset}, ${LE})`);
    else if (tag === 'f32.load') pushMem(`memory_view.getFloat32(${offset}, ${LE})`);
    else if (tag === 'f64.load') pushMem(`memory_view.getFloat64(${offset}, ${LE})`);
    else if (tag === 'i32.load16_u') pushMem(`memory_view.getUint16(${offset}, ${LE})`);
    else if (tag === 'i32.load16_s') pushMem(`memory_view.getInt16(${offset}, ${LE})`);
    else if (tag === 'i32.store' && useTA4) return `memory_i32[${offset4}] = ${val};`;
    else if (tag === 'i32.store16' && useTA2) return `memory_i16[${offset2}] = ${val};`;
    else if (tag === 'i32.store8') return `memory[${offset}] = ${val};`;
    else if (tag === 'i32.store') return `memory_view.setInt32(${offset}, ${val}, ${LE});`;
    else if (tag === 'f32.store') return `memory_view.setFloat32(${offset}, ${val}, ${LE});`;
    else if (tag === 'f64.store') return `memory_view.setFloat64(${offset}, ${val}, ${LE});`;
    else if (tag === 'i32.store16') return `memory_view.setInt16(${offset}, ${val}, ${LE});`;
    else throw new Error('unknown instruction: ' + tag);
  } else if (tag === 'select') {
    const cond = POP();
    const b = POP();
    const a = POP();
    stack.push(`(${ARG(cond)} ? ${ARG(a)} : ${ARG(b)})`);
  } else if (tag === 'i32.high_big') {
    stack.push(`(Number((BigInt(${POP()}) >> BigInt(32)) & BigInt(0xffffffff)) | 0)`);
  } else if (tag === 'i32.low_big') {
    stack.push(`(Number(BigInt(${POP()}) & BigInt(0xffffffff)) | 0)`);
  } else if (tag === 'i64.join_big') {
    const [l, h] = PAIR();
    stack.push(`((BigInt((${h}) | 0) << BigInt(32)) | BigInt((${l}) >>> 0))`);
  } else if (tag === 'i32.eqz') {
    stack.push(`((${I32(POP())} === 0) | 0)`);
  } else if (tag === 'i32.neg') {
    stack.push(`((-${I32(POP())}) | 0)`);
  } else if (tag === 'f32.neg' || tag === 'f64.neg') {
    stack.push(`(-${POP()})`);
  } else if (tag === 'i32.andnot') {
    const [b, a] = PAIR();
    stack.push(`(${b} & ~${a})`);
  } else if (tag === 'i32.clz') {
    stack.push(`(Math.clz32((${POP()})>>>0)|0)`);
  } else if (tag === 'i32.ctz') {
    stack.push(`(()=>{const x=((${POP()})>>>0);return x?((31-Math.clz32(x&-x))|0):32;})()`);
  } else if (tag === 'i32.popcnt') {
    stack.push(
      `(()=>{let x=((${POP()})>>>0);x-=((x>>>1)&0x55555555);x=(x&0x33333333)+((x>>>2)&0x33333333);x=(x+(x>>>4))&0x0f0f0f0f;return (Math.imul(x,0x01010101)>>>24)|0;})()`
    );
  } else if (tag === 'memory.size') {
    stack.push(`(Math.ceil(__buf.byteLength / 65536) | 0)`);
  } else if (tag === 'memory.grow') {
    throw new Error('memory.grow is not supported by JS output with fixed-size memory views');
  } else if (tag === 'checkBounds') {
    const message = JSON.stringify('Memory access out of bounds in ' + instr.data);
    return `if (${POP()}) throw new RangeError(${message})`;
  } else if (tag === 'memory.fill') {
    const len = U32(POP());
    const value = POP();
    const pos = U32(POP());
    return `__awasm_fill(${value}, ${pos}, ${ADD(pos, len)})`;
  } else if (tag === 'memory.copy') {
    const len = U32(POP());
    const srcPos = U32(POP());
    const dstPos = U32(POP());
    return `memory.copyWithin(${dstPos}, ${srcPos}, ${ADD(srcPos, len)});`;
  } else if (tag === 'drop') {
    POP();
  } else if (tag.includes('atomic')) {
    throw new Error('atomics are not supported in JS backend: ' + tag);
  } else {
    throw new Error('unkown instr: ' + tag);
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

  const stack: string[] = [];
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
      const cond = i.TAG === 'br_if' ? stackPop(pos) : undefined;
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
              ? genObject(Object.fromEntries(stack.map((v, k) => [`r${k}`, v])))
              : `[${stack.join(', ')}]`;
      stack.length = 0;
      lines.push(`return ${ret};`);
    } else {
      const line = processInstructions(i, stack, isLE, materializeMem);
      if (line) lines.push(line);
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
  const createBuf = `new ArrayBuffer(${modMemory.size})`;
  const ident = /^[A-Za-z_$][0-9A-Za-z_$]*$/;
  const reservedFnNames = new Set(
    `arguments await break case catch class const continue debugger default delete do else enum eval
export extends false finally for function if implements import in instanceof interface let new null
package private protected public return static super switch this throw true try typeof undefined var
void while with yield buffer code codeFn env init_module instance memory memoryExport memory_i8
memory_i16 memory_i32 memory_u16 memory_view module pool segments workers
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
  const data = validateDataSegments(mod.data, modMemory.size);
  const need = (name: string) => new RegExp(`\\b${name}\\b`).test(fnBody);
  const needFill = need('__awasm_fill');
  const needEnv = !!modMemory.import || mod.functions.some((f) => f.import);
  let out = '\n';
  if (needEnv) out += `const env = _imports.env;\n`;
  out += `const __buf = ${modMemory.import ? `env && env._memory ? env._memory.buffer : ${createBuf}` : createBuf};\n`;
  out += `if (!(__buf instanceof ArrayBuffer)) throw new Error('wrong buffer');\n\n`;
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
  if (need('memory_i32') || needFill)
    out +=
      `const memory_i32 = new Int32Array(__buf` +
      `${need('memory_i32') && aligned4 ? '' : ', 0, __buf.byteLength >>> 2'});\n`;
  if (need('memory_view')) out += `const memory_view = new DataView(__buf);\n`;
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
  for (const modName in importFns) {
    const src = modName === 'env' ? 'env' : `_imports[${JSON.stringify(modName)}]`;
    out += `const {${importFns[modName].join(', ')}} = ${src};\n`;
  }
  out += `${fnBody}\n`;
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
  const mergeImports =
    `_imports = {..._importsEmbed, ..._imports};\n` +
    `for (const k in _importsEmbed) _imports[k] = {..._importsEmbed[k], ...(_imports[k] || {})};`;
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
  const views = memViews(segments, opts);
  moduleStr += `const segments = Object.freeze(${genObject(views)});\n`;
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
  const iifeRaw = `${moduleStr}\nreturn Object.freeze({ ..._exports, memory: memoryExport, segments ${opts.useThreads ? ', workers, initWorkers' : ''} });`;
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
  return {
    raw: iifeRaw,
    typeRaw: fullType,
    modFn,
    modFnType: `export default function ${mod.name}(_imports?: any, pool?: any): ${fullType};`,
  };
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
