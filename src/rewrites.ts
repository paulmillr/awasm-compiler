import * as P from 'micro-packed';
import {
  type CompilerOpts,
  type FnOp,
  type ModuleGraph,
  type Node,
  type NodeIdx,
  as,
  is,
  isOp,
} from './codegen.ts';
import * as types from './types.ts';
import { type GetOpsFnOp, type TypeName } from './types.ts';
import * as utils from './utils.ts';

const _0n = /* @__PURE__ */ BigInt(0);
const _1n = /* @__PURE__ */ BigInt(1);
const _32n = /* @__PURE__ */ BigInt(32);
const U8_MASK_N = /* @__PURE__ */ BigInt(0xff);
const U32_MASK_N = /* @__PURE__ */ BigInt(0xffffffff);
const U64_SIGN_N = /* @__PURE__ */ BigInt('0x8000000000000000');

/** Per-node rewrite callback used by `TreeDAG.rewrite`. */
export type Rewrite = (node: Node, args: FnOp[], idx: NodeIdx) => FnOp | undefined;
/** Factory shape for rewrites that close over one module graph. */
export type RewriteFn = (fn: ModuleGraph, opts?: CompilerOpts) => Rewrite;

// These instructions can produce or propagate NaNs. Bit-preserving/sign-only operations such as
// load, store, reinterpret, abs, neg, and copysign intentionally stay outside this set.
const NaNProducingFloatOps = new Set([
  'add',
  'sub',
  'mul',
  'div',
  'rem',
  'min',
  'max',
  'sqrt',
  'ceil',
  'floor',
  'trunc',
  'nearest',
  'demote_f64',
  'promote_f32',
  'demote_f64x2_zero',
  'promote_low_f32x4',
  'pmin',
  'pmax',
  'relaxed_madd',
  'relaxed_nmadd',
  'relaxed_min',
  'relaxed_max',
]);

/**
 * Replaces NaNs produced by floating-point instructions with a fixed positive-canonical NaN.
 *
 * The raw instruction is cloned directly into the graph so construction CSE cannot return the
 * node currently being rewritten. The WeakSet makes the transformation stable across the rewrite
 * fixpoint without leaking an internal marker into emitted instructions.
 */
export function deterministicNaN(fn: ModuleGraph, _opts: CompilerOpts = {}): Rewrite {
  const rawInstructions = new WeakSet<Node>();
  return (node, _args, idx) => {
    if (
      node.kind !== 'op' ||
      rawInstructions.has(node) ||
      !types.FloatType.has(node.type) ||
      !NaNProducingFloatOps.has(node.op)
    )
      return;

    const rawNode = utils.deepClone(node);
    const rawIdx = fn.ops.add(rawNode, undefined, `deterministicNaN:${idx}`);
    rawInstructions.add(fn.ops.get(rawIdx));
    const raw = fn.byIdx(rawIdx);
    const T = fn.types[node.type];
    return T.select(T.ne(raw, raw), T.const(NaN), raw);
  };
}

// These are very self-contained, so even if they small it is reasonable to move out them.
// Maybe even separate files?
const constKey = (value: any): string | undefined => {
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'number:NaN';
    if (Object.is(value, -0)) return 'number:-0';
    return `number:${value}`;
  }
  if (typeof value === 'bigint') return `bigint:${value.toString()}`;
  if (utils.isBytes(value)) return `bytes:${Array.from(value).join(',')}`;
  return undefined;
};
const memoryAndControlOps = ['call', 'load', 'store', 'checkBounds', 'fill', 'copy', 'br', 'br_if'];
const simdElemwiseOps = new Set([
  'add',
  'sub',
  'and',
  'or',
  'not',
  'xor',
  'mul',
  'div',
  'rem',
  'neg',
  'andnot',
  'abs',
  'sqrt',
  'ceil',
  'floor',
  'trunc',
  'nearest',
  'ctz',
  'clz',
  'popcnt',
  'copysign',
  'min',
  'max',
  'swapEndianness',
]);
const nonReusableOps = new Set(['arg', 'nodeOutput', 'virtual', ...memoryAndControlOps]);
const optimizerLeaves = new Set(['arg', 'const', ...memoryAndControlOps]);
const reusableOp = (op: string) => !nonReusableOps.has(op) && !op.startsWith('atomic');
const commutativeIntOp = (op: string) => types.opsVariadic.has(op) || op === 'eq' || op === 'ne';
// CSE keys only need a deterministic operand order; numeric path ordering burns time decoding.
const argCmp = (a: NodeIdx, b: NodeIdx) => (a < b ? -1 : a > b ? 1 : 0);
const keyArgsString = (type: TypeName, op: string, args: NodeIdx[]): string => {
  if (args.length === 0) return '';
  if (args.length === 1) return args[0];
  if (args.length === 2 && commutativeIntOp(op) && types.IntType.has(type)) {
    const a = args[0];
    const b = args[1];
    return argCmp(a, b) <= 0 ? `${a}|${b}` : `${b}|${a}`;
  }
  if (args.length > 2 && commutativeIntOp(op) && types.IntType.has(type))
    return args.slice().sort(argCmp).join('|');
  if (args.length === 2) return `${args[0]}|${args[1]}`;
  return args.join('|');
};
const emptyOpts = (opts: Record<string, any>) => {
  for (const _ in opts) return false;
  return true;
};
export const pureOpKey = (
  type: TypeName,
  op: string,
  args: NodeIdx[],
  opts: Record<string, any>
): string | undefined => {
  if (!reusableOp(op)) return;
  if (op === 'const') {
    let keys = 0;
    let hasValue = false;
    for (const k in opts) {
      keys++;
      if (k === 'value') hasValue = true;
      else if (k === 'type') {
        if (opts.type !== type) return;
      } else return;
    }
    if (!hasValue || keys > 2) return;
    const valueKey = constKey(opts.value);
    if (valueKey === undefined) return;
    return `${type}|${op}|${keyArgsString(type, op, args)}|${valueKey}`;
  } else if (!emptyOpts(opts)) return;
  return `${type}|${op}|${keyArgsString(type, op, args)}`;
};

/**
 * Flattens single-use nested integer variadic ops within the same scope so the
 * codegen scheduler can order operands to reduce register pressure.
 *
 * @param fn - Function graph being rewritten.
 * @param opts - Compiler options. {@link CompilerOpts}
 * @returns Rewrite callback for `TreeDAG.rewrite`.
 * @example
 * ```js
 * import { Module } from '@awasm/compiler/module.js';
 * import { ModuleGraph } from '@awasm/compiler/codegen.js';
 * import { flattenVariadic } from '@awasm/compiler/rewrites.js';
 *
 * flattenVariadic(new ModuleGraph('demo', {}, new Module('demo'), {}));
 * ```
 */
export function flattenVariadic(fn: ModuleGraph, opts: CompilerOpts = {}): Rewrite {
  const isPinned = (idx: NodeIdx, parent: Node) => {
    if (is(parent, 'function', 'block', 'loop') && parent.outputs.includes(idx)) return true;
    if (is(parent, 'function')) {
      for (const k in parent.memOps) {
        const op = parent.memOps[k];
        if (op.write === idx || op.reads.includes(idx)) return true;
      }
    }
    return false;
  };
  return (node, _args, idx) => {
    if (!isOp(node) || !types.IntType.has(node.type) || !types.opsVariadic.has(node.op)) return;
    if (!emptyOpts(node.opts)) return;
    // Keep binary trees for scalar 64-bit Wasm reducers to avoid lengthening live ranges.
    if (opts.lowerWasm && types.ScalarType.has(node.type) && types.sizeof(node.type) === 8) return;
    const parentIdx = utils.Path.parent(idx).parent;
    const parent = fn.ops.get(parentIdx);
    const out: NodeIdx[] = [];
    let changed = false;
    for (const arg of node.args) {
      const argNode = fn.ops.get(arg);
      if (
        isOp(argNode, node.op) &&
        argNode.type === node.type &&
        emptyOpts(argNode.opts) &&
        utils.Path.parent(arg).parent === parentIdx
      ) {
        const users = fn.ops.usedBy.get(arg);
        let times = 0;
        for (const a of node.args) if (a === arg) times++;
        if (times === 1 && users?.size === 1 && users.has(idx) && !isPinned(arg, parent)) {
          out.push(...argNode.args);
          changed = true;
          continue;
        }
      }
      out.push(arg);
    }
    if (!changed) return;
    return fn.op(
      node.type,
      node.op,
      out.map((i) => fn.byIdx(i))
    );
  };
}

function loweringUtils(
  fn: ModuleGraph,
  node: Node,
  args: FnOp[],
  idx: NodeIdx,
  getLowerType: (t: TypeName) => TypeName | undefined,
  isVirtual: (node: Node) => boolean,
  createVirtual: (type: TypeName, prevLanes: FnOp[], opts?: Record<string, any>) => FnOp
) {
  const getConst = (idx: NodeIdx) => {
    const node = as(fn.ops.get(idx), 'op');
    if (!node) throw new Error('getConst: no node');
    if (isVirtual(node) && node.opts.value !== undefined) return node.opts.value;
    if (node.op !== 'const') throw new Error('getConst: not const');
    return node.opts.value;
  };

  const getArg = (idx: NodeIdx) => {
    const node = fn.ops.get(idx);
    if (isVirtual(node) && node.kind === 'op') return node.args.map((i) => fn.byIdx(i));
    return undefined;
  };
  const prev = args ? args.map((i) => getArg(i.idx)) : [];
  const mapPrevChanged = (values: NodeIdx[]) => {
    let changed = false;
    const res = [];
    for (let v of values) {
      const prevNode = fn.ops.get(v);
      if (prevNode.kind === 'op' && isVirtual(prevNode)) {
        res.push(...prevNode.args);
        changed = true;
      } else res.push(v);
    }
    return { res, changed };
  };
  const virt = createVirtual;
  const mapPrev = (values: NodeIdx[]) => mapPrevChanged(values).res;

  function mapBlocks(): FnOp | undefined {
    let changed = false;
    if (node.kind === 'op' && memoryAndControlOps.includes(node.op)) {
      const { changed: changedWeak, res } = mapPrevChanged(node.opts.weak || []);
      if (changedWeak) {
        node.opts.weak = res.map((i) => fn.ops.weak(i));
        changed = true;
      }
    }
    // blocks/loops
    // - update block/loop
    // - update arg inside
    // - update br/br_if inside
    // - update nodeOutput in siblings
    // same can be used for simd/u64/fn arg lowering
    // we also need to split outputs. but we can do only after processing all childrens!
    if (is(node, 'block', 'loop')) {
      const virtualArgs = prev.map((_i, j) => j).filter((i) => !!prev[i]);
      if (virtualArgs.length) {
        const remap = []; // remap[old] = new
        const newArgs = [];
        for (let i = 0; i < args.length; i++) {
          if (!virtualArgs.includes(i)) {
            remap.push(newArgs.push(args[i]) - 1);
          } else {
            if (!prev[i]) throw new Error('no prev');
            const parts = [];
            for (let j = 0; j < prev[i]!.length; j++) parts.push(newArgs.push(prev[i]![j]) - 1);
            const prevType = as(fn.ops.get(args[i].idx), 'op').type;
            remap.push({ type: prevType, parts });
          }
        }
        node.args = newArgs.map((i) => i.idx);
        if (!node.opts.remap) node.opts.remap = [];
        node.opts.remap.push(remap);
        return fn.byIdx(idx);
      }
      // note: we can do this only after processing all childrens, which means next iteration
      if (node.args.length !== node.outputs.length) {
        const { res: newOutputs, changed } = mapPrevChanged(node.outputs);
        if (changed) {
          node.outputs = newOutputs;
          return fn.byIdx(idx);
        }
      }
    } else if (isOp(node, 'arg', 'nodeOutput')) {
      let prevNode;
      if (node.op === 'arg') {
        prevNode = fn.ops.get(node.opts.scope ? node.opts.scope : '');
      } else {
        prevNode = fn.ops.get(node.args![0]);
      }
      // TODO: should we just pass function as scope too?
      if (prevNode.opts && prevNode.opts.remap) {
        const curEpoch = node.opts?.epoch || 0;
        const remap = prevNode.opts.remap[curEpoch];
        if (remap) {
          const newPos = remap[node.opts.pos];
          if (typeof newPos === 'number') {
            node.opts.pos = newPos;
            node.opts.epoch = curEpoch + 1;
            return fn.byIdx(idx);
          } else if (newPos && (getLowerType(as(node, 'op').type) || getLowerType(newPos.type))) {
            const parts = newPos.parts.map((i: any) => {
              const opts = { epoch: curEpoch + 1, pos: i, scope: node.opts.scope };
              const lowerType = getLowerType(as(node, 'op').type) || getLowerType(newPos.type);
              if (!lowerType) throw new Error('wrong lower type');
              return node.kind === 'op' && node.op === 'nodeOutput'
                ? fn.op(lowerType, 'nodeOutput', [args[0]], opts)
                : fn.op(lowerType, 'arg', [], opts);
            });
            return createVirtual(newPos.type, parts);
          }
        }
      }
    } else if (isOp(node, 'br', 'br_if')) {
      const { res: newArgs, changed } = mapPrevChanged(node.args);
      if (changed) {
        node.args = newArgs;
        return fn.byIdx(idx);
      }
    }
    if (changed) return fn.byIdx(idx);
    return;
  }

  function skipNode() {
    if (node.kind !== 'op') return true;
    if (isVirtual(node)) return true;
    const lower = getLowerType(node.type);
    if (!lower) return true;
    return false;
  }

  function elemwiseVirtual(): FnOp {
    node = as(node, 'op');
    const loType = getLowerType(node.type);
    if (!loType) throw new Error('elemwiseVirtual: no lower type for ' + node.type);
    // determine number of parts from the first split arg (u64:2, simd: lanes)
    const firstSplit = prev.find(Boolean);
    if (!firstSplit) throw new Error('elemwiseVirtual: no split operands provided');
    const parts = firstSplit!.length;
    // (optional) sanity: all split operands must have same arity
    for (const p of prev)
      if (p && p.length !== parts) throw new Error('elemwiseVirtual: arity mismatch');
    const outParts: FnOp[] = new Array(parts);
    for (let k = 0; k < parts; k++) {
      // build operand list for this part k
      const ops: FnOp[] = new Array(args.length);
      for (let j = 0; j < args.length; j++) {
        const pj = prev[j];
        if (pj)
          ops[j] = pj[k]; // take split piece j.k
        else ops[j] = args[j]; // already at lower type OR scalar allowed by op
      }
      outParts[k] = fn.op(loType, node.op, ops, utils.deepClone(node.opts));
    }
    return createVirtual(
      types.opsCompare.has(node.op) ? types.maskType(node.type) : node.type,
      outParts
    );
  }

  return { getConst, isVirtual, prev, mapPrev, getArg, mapBlocks, skipNode, elemwiseVirtual, virt };
}
/**
 * Lowers wide integer operations into half-width virtual parts.
 *
 * @param fn - Function graph whose nodes may be lowered.
 * @param _opts - Compiler options. {@link CompilerOpts}
 * @param bits - Wide integer bit width to lower.
 * @returns Rewrite callback for `TreeDAG.rewrite`.
 * @throws If the requested bit width is unsupported. {@link Error}
 * @example
 * ```js
 * import { Module } from '@awasm/compiler/module.js';
 * import { ModuleGraph } from '@awasm/compiler/codegen.js';
 * import { lowerWideInt } from '@awasm/compiler/rewrites.js';
 *
 * lowerWideInt(new ModuleGraph('demo', {}, new Module('demo'), {}));
 * ```
 */
export function lowerWideInt(fn: ModuleGraph, _opts: CompilerOpts = {}, bits = 64): Rewrite {
  if (typeof bits !== 'number')
    throw new TypeError(`"bits" expected number, got type=${typeof bits}`);
  if (!Number.isSafeInteger(bits)) throw new RangeError(`"bits" expected integer, got ${bits}`);
  if (![64, 128, 256].includes(bits)) throw new Error(`lowerWideInt: unsupported width ${bits}`);
  const wordBits = bits / 2;
  const wordBytes = wordBits / 8;
  const signedWord = `i${wordBits}` as TypeName;
  const unsignedWord = `u${wordBits}` as TypeName;
  const constOf = (t: TypeName, v: number | bigint) => {
    const useBig = types.sizeof(t) >= 8;
    const value = typeof v === 'bigint' ? v : useBig ? BigInt(v) : v;
    return fn.op(t, 'const', [], { value });
  };
  const getLowerType = (t: TypeName) => {
    if (bits === 64 && (t === 'i64' || t === 'u64')) return signedWord;
    if (t === `i${bits}`) return signedWord;
    if (t === `u${bits}`) return unsignedWord;
    return undefined;
  };
  const isVirt = (node: Node) =>
    node.kind === 'op' && node.op === 'virtual' && !!getLowerType(node.type);
  const createVirtual = (type: TypeName, parts: FnOp[], opts?: Record<string, any>) =>
    fn.op(type, 'virtual', parts, opts);

  return (node, args, idx) => {
    const {
      getConst,
      isVirtual: _isVirtual,
      prev,
      mapPrev,
      mapBlocks,
      skipNode,
      elemwiseVirtual,
      virt,
    } = loweringUtils(fn, node, args, idx, getLowerType, isVirt, createVirtual);

    const mb = mapBlocks();
    if (mb) return mb;
    if (bits === 64 && isOp(node, 'atomic.wait'))
      throw new Error('atomics are not supported in JS backend: atomic.wait');
    if (bits === 64 && isOp(node, 'wrap_i64')) {
      return prev[0]![0];
    }
    if (bits > 64 && isOp(node, 'low_half', 'high_half') && prev[0]) {
      return prev[0][node.op === 'low_half' ? 0 : 1];
    }
    if (bits === 64 && isOp(node, 'reinterpret_i64'))
      return fn.op(node.type, 'reinterpret_i32', [...prev[0]!]);
    if (bits === 64 && isOp(node, 'convert_i64_s', 'convert_i64_u')) {
      const [lo, hi] = prev[0]!;
      const isUnsigned = node.op === 'convert_i64_u';
      const { f64, f32, u32, i32 } = fn.types;
      const scale = f64.const(2 ** 32);
      if (node.type === 'f32') {
        const u64ToF32 = (loW: FnOp, hiW: FnOp) => {
          // For values >= 2^53 (hi >= 0x200000), collapse bits 0..10 into sticky bit 11 so the
          // f64 sum is exact and f32.demote_f64 performs a single IEEE-754 rounding.
          const big = u32.ge(hiW, u32.const(0x200000));
          const low11 = u32.and(loW, u32.const(0x7ff));
          const sticky = u32.select(low11, u32.const(0x800), u32.const(0));
          const loAdj = u32.select(big, u32.or(u32.and(loW, u32.const(0xfffff800)), sticky), loW);
          const loF = fn.op('f64', 'convert_i32_u', [loAdj]);
          const hiF = fn.op('f64', 'convert_i32_u', [hiW]);
          const sum = f64.add(loF, fn.op('f64', 'mul', [hiF, scale]));
          return fn.op('f32', 'demote_f64', [sum]);
        };
        if (isUnsigned) return u64ToF32(lo, hi);
        const neg = i32.lt(hi, i32.const(0));
        const mask = i32.shr(hi, i32.const(31));
        const absLo = i32.sub(i32.xor(lo, mask), mask);
        const borrow = u32.and(neg, u32.eqz(lo));
        const absHi = i32.add(i32.xor(hi, mask), borrow);
        const mag = u64ToF32(absLo, absHi);
        return f32.select(neg, f32.neg(mag), mag);
      }
      // lo is always unsigned, hi is signed/unsigned depending on op
      const loF = fn.op('f64', 'convert_i32_u', [lo]);
      const hiF = fn.op('f64', isUnsigned ? 'convert_i32_u' : 'convert_i32_s', [hi]);
      return f64.add(loF, fn.op('f64', 'mul', [hiF, scale]));
    }
    if (bits === 64 && node.kind === 'function') {
      const fnNode = node;
      let changed = false;
      const outputs = [...fnNode.outputs];
      for (let i = 0; i < outputs.length; i++) {
        const outIdx = outputs[i];
        const outNode = fn.ops.get(outIdx);
        if (outNode && isVirt(outNode)) {
          const virtNode = as(outNode, 'op');
          fn.ops.scope(idx, () => {
            const joined = fn.op(
              virtNode.type,
              'join_big',
              virtNode.args.map((a: NodeIdx) => fn.byIdx(a))
            );
            outputs[i] = joined.idx;
          });
          changed = true;
        }
      }
      if (changed) fn.ops.set(idx, { ...fnNode, outputs });
      return;
    }
    if (bits === 64 && isOp(node, 'join_big')) return;
    if (bits === 64 && isOp(node, 'call') && prev.some(Boolean)) {
      const newArgs = args.map((a, i) => {
        if (!prev[i]) return a;
        const an = as(fn.ops.get(a.idx), 'op');
        return fn.op(an.type, 'join_big', prev[i]!);
      });
      return fn.op(node.type, 'call', newArgs, node.opts);
    }
    if (bits === 64 && isOp(node, 'nodeOutput') && getLowerType(node.type)) {
      if (node.opts.loweredU64) return;
      const low = getLowerType(node.type)!;
      const raw = fn.op(node.type, 'nodeOutput', args, { ...node.opts, loweredU64: true });
      const l = fn.op(low, 'low_big', [raw]);
      const h = fn.op(low, 'high_big', [raw]);
      return virt(node.type, [l, h]);
    }
    if (skipNode()) return undefined;
    node = as(node, 'op');

    const isSigned = node.type.startsWith('i');
    const lowType = getLowerType(node.type);
    if (!lowType) return;
    const lowSigned = signedWord;
    const lowUnsigned = unsignedWord;
    const cast = (t: TypeName, v: FnOp) => {
      const from = as(fn.ops.get(v.idx), 'op').type;
      return t === from ? v : fn.op(t, 'cast', [v], { from });
    };
    const useCast = wordBits !== 32;
    const U = (v: FnOp) => (useCast && lowUnsigned !== lowType ? cast(lowUnsigned, v) : v);
    const S = (v: FnOp) => (useCast && lowSigned !== lowType ? cast(lowSigned, v) : v);
    const LT = lowType;
    const opLT = (op: string, args: FnOp[]) => fn.op(LT, op, args);
    const opU = (op: string, args: FnOp[]) =>
      fn.op(
        wordBits === 32 ? 'u32' : lowUnsigned,
        op,
        args.map((v) => U(v))
      );
    const opS = (op: string, args: FnOp[]) =>
      fn.op(
        lowSigned,
        op,
        args.map((v) => S(v))
      );
    const opB = (op: string, args: FnOp[]) => fn.op(wordBits === 32 ? LT : 'u32', op, args);
    const toLT = (v: FnOp) => {
      const vType = types.nodeRetType(fn, v);
      if (vType === LT) return v;
      if (vType === 'u32' || vType === 'i32') {
        if (LT === 'u32' || LT === 'i32') return fn.op(LT, 'cast', [v], { from: vType });
        if (LT === 'u64' || LT === 'i64') return fn.op(LT, 'extend_i32_u', [v]);
        const vU = vType === 'u32' ? v : fn.op('u32', 'cast', [v], { from: vType });
        return opLT('select', [one, zero, vU]);
      }
      return v;
    };
    const zero = constOf(LT, 0);
    const one = constOf(LT, 1);
    const neg1 = constOf(LT, -1);
    const wordMask = constOf(LT, wordBits - 1);
    const bitMask = constOf(LT, bits - 1);
    const wordConst = constOf(LT, wordBits);
    const pairOf = (i: number) => prev[i];
    const widenArg = (i: number, mode: 'add' | 'arith' | 'store' | 'bit') => {
      const arg = args[i];
      const argType = as(fn.ops.get(arg.idx), 'op').type;
      // u128 div emits 32-bit booleans used in u64 sub/mul arithmetic.
      if ((argType === 'u32' || (mode === 'arith' && argType === 'i32')) && node.type === 'u64')
        return [arg, zero];
      if (argType === 'i32' && node.type === 'i64')
        return [arg, opS('shr', [arg, constOf(LT, 31)])];
      if (
        (mode === 'store' || mode === 'bit') &&
        (argType === 'u64' || argType === 'i64') &&
        (node.type === 'u64' || node.type === 'i64')
      )
        return (fn.types as any)[argType].to(LT, arg);
      if (
        (mode === 'add' || mode === 'bit') &&
        argType === node.type &&
        (node.type === 'u64' || node.type === 'i64')
      ) {
        const argNode = as(fn.ops.get(arg.idx), 'op');
        if (argNode.op === 'cast' && (argNode.opts.from === 'u32' || argNode.opts.from === 'i32')) {
          const src = fn.byIdx(argNode.args[0]);
          if (argNode.opts.from === 'u32') return [src, zero];
          return [src, opS('shr', [src, constOf(LT, 31)])];
        }
      }
      return;
    };

    const carryFromAdd = (a: FnOp, b: FnOp, sum: FnOp): FnOp => {
      // Unsigned addition overflows iff (a + b) mod 2^W < a (or < b).
      // Prefer a constant operand so the non-constant input dies immediately and `sum < 1` folds to `eqz`.
      const bNode = fn.ops.get(b.idx);
      const cmpArg = bNode.kind === 'op' && bNode.op === 'const' ? b : a;
      if (wordBits === 32) {
        const carry = opU('lt', [sum, cmpArg]);
        return LT === 'u32' ? carry : fn.op(LT, 'cast', [carry], { from: 'u32' });
      }
      if (wordBits === 64) {
        const carry = opU('lt', [sum, cmpArg]);
        return fn.op(LT, 'extend_i32_u', [carry]);
      }
      const a_and_b = opLT('and', [a, b]);
      const a_or_b = opLT('or', [a, b]);
      const not_sum = opLT('xor', [sum, neg1]);
      const gen = opLT('or', [a_and_b, opLT('and', [a_or_b, not_sum])]);
      const carry = opU('shr', [gen, constOf(LT, wordBits - 1)]);
      return cast(LT, carry);
    };
    const ltWide = (aLo: FnOp, aHi: FnOp, bLo: FnOp, bHi: FnOp, signed: boolean): FnOp => {
      const hiLt = signed ? opS('lt', [aHi, bHi]) : opU('lt', [aHi, bHi]);
      return opB('or', [hiLt, opB('and', [opLT('eq', [aHi, bHi]), opU('lt', [aLo, bLo])])]);
    };
    const getPairs = (mode: 'add' | 'arith', opName: string) =>
      node.args.map((id, j) => {
        const p = pairOf(j) || widenArg(j, mode);
        if (!p) throw new Error(`${opName}: missing prev pair for arg ${id}`);
        return p;
      });
    const U32 = U32_MASK_N;
    if (isOp(node, 'arg')) {
      // NOTE: we don't replace node here, instead we create new one and use it everywhere.
      // TODO: Bigint lowering is kinda broken, we cannot call functions with u64 arg anyway.
      if (!node.opts.loweredU64 && !node.opts.scope) {
        const arg = fn.op(node.type, 'arg', [], {
          type: node.type,
          pos: node.opts.pos,
          loweredU64: true,
        });
        const l = fn.op(lowType, 'low_big', [arg]);
        const h = fn.op(lowType, 'high_big', [arg]);
        return virt(node.type, [l, h]);
      }
    } else if (isOp(node, 'const')) {
      const v = node.opts.value;
      if (bits === 64) {
        const loU = v & U32;
        const hiU = (v >> _32n) & U32;
        const l = fn.op(LT, 'const', [], { value: Number(types.u32ToI32(loU)) });
        const h = fn.op(LT, 'const', [], { value: Number(types.u32ToI32(hiU)) });
        return virt(node.type, [l, h], { value: v });
      }
      const lo = v & ((_1n << BigInt(wordBits)) - _1n);
      const hi = (v >> BigInt(wordBits)) & ((_1n << BigInt(wordBits)) - _1n);
      const l = constOf(LT, lo);
      const h = constOf(LT, hi);
      return virt(node.type, [l, h], { value: v });
    } else if (isOp(node, 'load')) {
      const weak = mapPrev(node.opts.weak || []).map((i) => fn.ops.weak(i));
      const strong = mapPrev(node.opts.strong || []);
      const args = [fn.byIdx(node.args[0])];
      const lPos = node.opts.swapEndianness ? wordBytes : 0;
      const hPos = node.opts.swapEndianness ? 0 : wordBytes;
      const opts: Record<string, any> = { ...node.opts, weak, strong };
      if (opts.size === bits) delete opts.size;
      const loadType = opts.size && !node.type.startsWith('i') ? lowUnsigned : lowType;
      const l = fn.op(loadType, 'load', args, {
        ...opts,
        offset: (opts.offset || 0) + (opts.size ? 0 : lPos),
      });
      const h = opts.size
        ? node.type.startsWith('i')
          ? opS('shr', [l, constOf(LT, wordBits - 1)])
          : zero
        : fn.op(lowType, 'load', args, {
            ...opts,
            offset: (opts.offset || 0) + hPos,
          });
      return virt(node.type, [l, h]);
    } else if (isOp(node, 'store')) {
      const p = prev[1] || widenArg(1, 'store');
      if (!p) {
        console.error('lowerU64', p, node.args[1], fn.ops.get(node.args[1]), node);
        console.error('GRAPH', fn.ops.format());
        throw new Error('lowerU64: no previous');
      }
      const weak = mapPrev(node.opts.weak || []).map((i) => fn.ops.weak(i));
      const strong = mapPrev(node.opts.strong || []);
      const opts: Record<string, any> = {
        ...node.opts,
        weak,
        strong,
        isMut: true,
        source: 'lowerU64',
      };
      if (opts.size === bits) delete opts.size;
      const lPos = node.opts.swapEndianness ? wordBytes : 0;
      const hPos = node.opts.swapEndianness ? 0 : wordBytes;
      const l = fn.op(lowType, 'store', [fn.byIdx(node.args[0]), p[0]], {
        ...opts,
        offset: (opts.offset || 0) + (opts.size ? 0 : lPos),
      });
      node.opts.isMut = false; // allow removing
      if (opts.size) return l;
      const h = fn.op(lowType, 'store', [fn.byIdx(node.args[0]), p[1]], {
        ...opts,
        strong: [l.idx],
        offset: (opts.offset || 0) + hPos,
        source: 'lowerU64/h-nosize',
      });
      return h;
    } else if (isOp(node, 'rotr', 'rotl', 'shl', 'shr')) {
      const v = pairOf(0);
      if (!v) throw new Error('rotr: missing prev pair for arg0');
      const [l, h] = v;
      const shiftNode = as(fn.ops.get(args[1].idx), 'op');
      const shiftIsConst =
        shiftNode.op === 'const' || (_isVirtual(shiftNode) && shiftNode.opts.value !== undefined);
      if (!shiftIsConst) {
        const shiftSetup = (s: FnOp) => {
          const s0 = opLT('and', [s, bitMask]); // 0..bits-1
          const k = opLT('and', [s0, wordMask]); // 0..wordBits-1
          const inv = opLT('sub', [wordConst, k]); // wordBits-k
          const hi =
            wordBits === 32 ? opU('shr', [s0, constOf(LT, 5)]) : opLT('ge', [s0, wordConst]);
          const is0 = opLT('eqz', [s0]);
          return { s0, k, inv, hi, is0 };
        };
        const s = prev[1]![0] as FnOp;
        if (node.op === 'rotr' || node.op === 'rotl') {
          const sR =
            node.op === 'rotr'
              ? s
              : opLT('and', [opLT('sub', [zero, opLT('and', [s, bitMask])]), bitMask]);
          const { s0, k, inv, hi, is0 } = shiftSetup(sR);
          const isW = opLT('eq', [s0, wordConst]);
          const H0 = opLT('or', [opU('shr', [h, k]), opLT('shl', [l, inv])]);
          const L0 = opLT('or', [opU('shr', [l, k]), opLT('shl', [h, inv])]);
          let H = opLT('select', [L0, H0, hi]);
          let L = opLT('select', [H0, L0, hi]);
          H = opLT('select', [h, opLT('select', [l, H, isW]), is0]);
          L = opLT('select', [l, opLT('select', [h, L, isW]), is0]);
          return virt(node.type, [L, H]);
        }
        const { k, inv, hi, is0 } = shiftSetup(s);
        let H0: FnOp, L0: FnOp, H1: FnOp, L1: FnOp;
        if (node.op === 'shl') {
          H0 = opLT('or', [opLT('shl', [h, k]), opU('shr', [l, inv])]);
          L0 = opLT('shl', [l, k]);
          H1 = L0;
          L1 = zero;
        } else {
          const shrHi = isSigned ? opS('shr', [h, k]) : opU('shr', [h, k]);
          H0 = shrHi;
          L0 = opLT('or', [opU('shr', [l, k]), opLT('shl', [h, inv])]);
          H1 = isSigned ? opS('shr', [h, constOf(LT, wordBits - 1)]) : zero;
          L1 = shrHi;
        }
        const H = opLT('select', [h, opLT('select', [H1, H0, hi]), is0]);
        const L = opLT('select', [l, opLT('select', [L1, L0, hi]), is0]);
        return virt(node.type, [L, H]);
      }
      const s0 = Number(getConst(node.args[1]) & BigInt(bits - 1));
      if (isOp(node, 'rotr', 'rotl')) {
        const s = node.op === 'rotl' ? (bits - s0) & (bits - 1) : s0;
        if (s === 0) return virt(node.type, [l, h]);
        if (s === wordBits) return virt(node.type, [h, l]);
        const [a, b, sh] = s < wordBits ? [h, l, s] : [l, h, s - wordBits];
        const k = constOf(LT, sh);
        const inv = constOf(LT, wordBits - sh);
        const H = opLT('or', [opU('shr', [a, k]), opLT('shl', [b, inv])]);
        const L = opLT('or', [opU('shr', [b, k]), opLT('shl', [a, inv])]);
        return virt(node.type, [L, H]);
      }
      if (s0 === 0) return virt(node.type, [l, h]);
      if (isOp(node, 'shr')) {
        if (s0 < wordBits) {
          const k = constOf(LT, s0);
          const H = isSigned ? opS('shr', [h, k]) : opU('shr', [h, k]);
          const L = opLT('or', [opU('shr', [l, k]), opLT('shl', [h, constOf(LT, wordBits - s0)])]);
          return virt(node.type, [L, H]);
        }
        if (!isSigned && s0 === wordBits) return virt(node.type, [h, zero]);
        const k = constOf(LT, s0 - wordBits);
        const H = isSigned ? opS('shr', [h, constOf(LT, wordBits - 1)]) : zero;
        const L = isSigned ? opS('shr', [h, k]) : opU('shr', [h, k]);
        return virt(node.type, [L, H]);
      }
      if (s0 < wordBits) {
        const k = constOf(LT, s0);
        const H = opLT('or', [opLT('shl', [h, k]), opU('shr', [l, constOf(LT, wordBits - s0)])]);
        return virt(node.type, [opLT('shl', [l, k]), H]);
      }
      return virt(node.type, [
        zero,
        s0 === wordBits ? l : opLT('shl', [l, constOf(LT, s0 - wordBits)]),
      ]);
    } else if (isOp(node, 'xor', 'not', 'and', 'or', 'andnot')) {
      for (let j = 0; j < args.length; j++) if (!prev[j]) prev[j] = widenArg(j, 'bit');
      return elemwiseVirtual();
    } else if (isOp(node, 'add')) {
      const pairs = getPairs('add', 'add');
      if (!pairs.length) return virt(node.type, [zero, zero]);
      let [L, H] = pairs[0];
      for (let i = 1; i < pairs.length; i++) {
        const [l, h] = pairs[i];
        const sumL = opLT('add', [L, l]);
        const carry = carryFromAdd(L, l, sumL);
        H = opLT('add', [opLT('add', [H, h]), carry]);
        L = sumL;
      }
      return virt(node.type, [L, H]);
    } else if (isOp(node, 'sub')) {
      const A = pairOf(0) || widenArg(0, 'arith');
      const B = pairOf(1) || widenArg(1, 'arith');
      if (!A || !B) throw new Error('sub: missing prev pair for args');
      const diffL = opLT('sub', [A[0], B[0]]);
      const borrow = toLT(opU('lt', [A[0], B[0]]));
      const diffH = opLT('sub', [opLT('sub', [A[1], B[1]]), borrow]);
      return virt(node.type, [diffL, diffH]);
    } else if (isOp(node, 'neg')) {
      const A = pairOf(0);
      if (!A) throw new Error('neg: missing prev pair for arg');
      const diffL = opLT('add', [opLT('xor', [A[0], neg1]), one]); // low: ~l + 1
      const carry = toLT(opLT('eqz', [A[0]])); // carry into high iff l == 0
      const diffH = opLT('add', [opLT('xor', [A[1], neg1]), carry]); // high: ~h + carry
      return virt(node.type, [diffL, diffH]);
    } else if (isOp(node, 'mul')) {
      const pairs = getPairs('arith', 'mul');
      // hi of (word * word) using half-word partials + carries (wordBits >= 32)
      const mulWordHi = (a: FnOp, b: FnOp): FnOp => {
        const halfBits = wordBits / 2;
        const MASK_HALF = constOf(LT, (_1n << BigInt(halfBits)) - _1n);
        const S_HALF = constOf(LT, halfBits);
        const a0 = opLT('and', [a, MASK_HALF]);
        const a1 = opU('shr', [a, S_HALF]);
        const b0 = opLT('and', [b, MASK_HALF]);
        const b1 = opU('shr', [b, S_HALF]);
        const p0 = opLT('mul', [a0, b0]);
        const m1 = opLT('mul', [a1, b0]);
        const m2 = opLT('mul', [a0, b1]);
        const c = opLT('add', [m1, m2]);
        const cC = carryFromAdd(m1, m2, c);
        const cSh = opLT('shl', [c, S_HALF]);
        const loSum = opLT('add', [p0, cSh]);
        const loC = carryFromAdd(p0, cSh, loSum);
        return opLT('add', [
          opLT('mul', [a1, b1]),
          opU('shr', [c, S_HALF]),
          opLT('shl', [cC, S_HALF]),
          loC,
        ]);
      };
      const isZero = (op: FnOp): boolean => {
        const n = as(fn.ops.get(op.idx), 'op');
        if (n.op === 'const' && n.opts.value == 0) return true;
        return n.op === 'and' && n.args.some((id) => isZero(fn.byIdx(id)));
      };
      let H: FnOp = zero;
      let L: FnOp = one;
      if (pairs.length) {
        [L, H] = pairs[0];
        for (let i = 1; i < pairs.length; i++) {
          const [pl, ph] = pairs[i];
          if (bits === 64 && isZero(ph) && isZero(H)) {
            const mask16 = constOf(LT, 0xffff);
            const s16 = constOf(LT, 16);
            const aL = opLT('and', [pl, mask16]);
            const bL = opLT('and', [L, mask16]);
            const aH = opU('shr', [pl, s16]);
            const bH = opU('shr', [L, s16]);
            const ll = opLT('mul', [aL, bL]);
            const hl = opLT('mul', [aH, bL]);
            const lh = opLT('mul', [aL, bH]);
            const hh = opLT('mul', [aH, bH]);
            const carry = opLT('add', [opU('shr', [ll, s16]), opLT('and', [hl, mask16]), lh]);
            L = opLT('or', [opLT('shl', [carry, s16]), opLT('and', [ll, mask16])]);
            H = opLT('add', [hh, opU('shr', [hl, s16]), opU('shr', [carry, s16])]);
            continue;
          }
          const lo0 = opLT('mul', [L, pl]);
          H = opLT('add', [mulWordHi(L, pl), opLT('mul', [L, ph]), opLT('mul', [H, pl])]);
          L = opLT('or', [lo0, zero]);
        }
      }
      return virt(node.type, [L, H]);
    } else if (isOp(node, 'select')) {
      const h = opLT('select', [prev[0]![1], prev[1]![1], args[2]]);
      const l = opLT('select', [prev[0]![0], prev[1]![0], args[2]]);
      return virt(node.type, [l, h]);
    } else if (bits === 64 && isOp(node, 'extend_i32_u')) {
      const h = constOf(LT, 0);
      const l = args[0];
      return virt(node.type, [l, h]);
    } else if (bits === 64 && isOp(node, 'extend_i32_s')) {
      const l = args[0];
      const h = opS('shr', [l, constOf(LT, 31)]);
      return virt(node.type, [l, h]);
    } else if (
      bits === 64 &&
      isOp(node, 'trunc_f32_s', 'trunc_f32_u', 'trunc_f64_s', 'trunc_f64_u')
    ) {
      const isF32 = node.op.includes('f32');
      const isSigned = node.op.endsWith('_s');
      let val = args[0];
      if (isF32) val = fn.op('f64', 'promote_f32', [val]);
      val = fn.op('f64', 'trunc', [val]);
      // hi = floor(val / 2^32) - floor for correct negative handling
      const { f64 } = fn.types;
      const scale = f64.const(2 ** 32);
      const divided = f64.div(val, scale);
      const hiF = f64.floor(divided);
      const hi = fn.op('i32', isSigned ? 'trunc_f64_s' : 'trunc_f64_u', [hiF]);
      // lo = val - hiF * 2^32 (always unsigned)
      const hiScaled = f64.mul(hiF, scale);
      const remainder = f64.sub(val, hiScaled);
      const lo = fn.op('i32', 'trunc_f64_u', [remainder]);
      return virt(node.type, [lo, hi]);
    } else if (isOp(node, 'clz', 'ctz')) {
      const [lo, hi] = prev[0]!;
      const [first, second] = node.op === 'clz' ? [hi, lo] : [lo, hi];
      const res = opLT('select', [
        opLT('add', [wordConst, opLT(node.op, [second])]),
        opLT(node.op, [first]),
        opLT('eqz', [first]),
      ]);
      return virt(node.type, [res, zero]);
    } else if (isOp(node, 'popcnt')) {
      const [lo, hi] = prev[0]!;
      return virt(node.type, [opLT('add', [opLT('popcnt', [lo]), opLT('popcnt', [hi])]), zero]);
    } else if (isOp(node, 'abs')) {
      const [l, h] = prev[0]!;
      const mask = opS('shr', [h, constOf(LT, wordBits - 1)]); // sign extend
      const xorL = opLT('xor', [l, mask]);
      const xorH = opLT('xor', [h, mask]);
      const negMask = opLT('sub', [zero, mask]); // 0 or 1
      const sumL = opLT('add', [xorL, negMask]);
      const carry = opLT('and', [negMask, toLT(opLT('eqz', [l]))]);
      const sumH = opLT('add', [xorH, carry]);
      return virt(node.type, [sumL, sumH]);
    } else if (isOp(node, 'min', 'max')) {
      const isMax = node.op === 'max';
      let result = prev[0]!;
      for (let i = 1; i < prev.length; i++) {
        const [aLo, aHi] = result;
        const [bLo, bHi] = prev[i]!;
        const aLtB = ltWide(aLo, aHi, bLo, bHi, isSigned);
        result = isMax
          ? [opLT('select', [bLo, aLo, aLtB]), opLT('select', [bHi, aHi, aLtB])]
          : [opLT('select', [aLo, bLo, aLtB]), opLT('select', [aHi, bHi, aLtB])];
      }
      return virt(node.type, result);
    } else if (
      isOp(node, 'eqz', 'eq', 'ne', 'lt', 'gt', 'le', 'ge') &&
      (node.type === `i${bits}` || node.type === `u${bits}`)
    ) {
      const a = pairOf(0);
      if (node.op === 'eqz') {
        if (!a) throw new Error('eqz64: missing prev pair for arg0');
        // Keep the operand width so another wide-lowering pass can split 128/256-bit comparisons.
        return opLT('eq', [opLT('or', [a[1], a[0]]), zero]);
      }
      const b = pairOf(1);
      if (!a || !b) throw new Error(node.op + '64: missing prev pair(s)');
      if (node.op === 'eq' || node.op === 'ne') {
        const eq = opB('and', [opLT('eq', [a[1], b[1]]), opLT('eq', [a[0], b[0]])]);
        return node.op === 'eq' ? eq : opB('eqz', [eq]);
      }
      const cmp =
        node.op === 'lt' || node.op === 'ge'
          ? ltWide(a[0], a[1], b[0], b[1], isSigned)
          : ltWide(b[0], b[1], a[0], a[1], isSigned);
      return node.op === 'le' || node.op === 'ge' ? opB('eqz', [cmp]) : cmp;
    } else if (isOp(node, 'div', 'rem')) {
      // UB: callers must ensure integer div/rem operands are valid. Adding traps here
      // needs an execution-model decision for corrupted state, batch functions, and threads.
      const a = pairOf(0),
        b = pairOf(1);
      if (!a || !b) throw new Error(node.op + '64: missing prev pair(s)');
      const [Al, Ah] = a;
      const [Bl, Bh] = b;
      const geWideU = (Ah: FnOp, Al: FnOp, Bh: FnOp, Bl: FnOp) =>
        toLT(opB('eqz', [ltWide(Al, Ah, Bl, Bh, false)]));
      const negMask = (H: FnOp, L: FnOp, m: FnOp) => {
        const Lx = opLT('xor', [L, m]);
        const Hx = opLT('xor', [H, m]);
        const sL = opLT('add', [Lx, opLT('and', [m, one])]);
        return { h: opLT('add', [Hx, toLT(opU('lt', [sL, Lx]))]), l: sL };
      };
      const udivrem = (Ah: FnOp, Al: FnOp, Bh: FnOp, Bl: FnOp) => {
        let Qh = zero,
          Ql = zero,
          Rh = zero,
          Rl = zero;
        const topShift = constOf(LT, wordBits - 1);
        for (let i = bits - 1; i >= 0; i--) {
          const isHi = i >= wordBits;
          const bitPos = constOf(LT, isHi ? i - wordBits : i);
          const bit = opLT('and', [opU('shr', [isHi ? Ah : Al, bitPos]), one]);
          Rh = opLT('or', [opLT('shl', [Rh, one]), opU('shr', [Rl, topShift])]);
          Rl = opLT('or', [opLT('shl', [Rl, one]), opLT('and', [bit, one])]);
          const ge = geWideU(Rh, Rl, Bh, Bl);
          const m = opLT('sub', [zero, ge]);
          const Blm = opLT('and', [Bl, m]);
          const Bhm = opLT('and', [Bh, m]);
          const borrow = toLT(opU('lt', [Rl, Blm]));
          Rl = opLT('sub', [Rl, Blm]);
          Rh = opLT('sub', [opLT('sub', [Rh, Bhm]), borrow]);
          if (isHi) Qh = opLT('or', [Qh, opLT('shl', [ge, bitPos])]);
          else Ql = opLT('or', [Ql, opLT('shl', [ge, bitPos])]);
        }
        return { qh: Qh, ql: Ql, rh: Rh, rl: Rl };
      };
      let res;
      if (isSigned) {
        const aNeg = opS('lt', [Ah, zero]);
        const bNeg = opS('lt', [Bh, zero]);
        const aMask = opLT('sub', [zero, toLT(aNeg)]);
        const bMask = opLT('sub', [zero, toLT(bNeg)]);
        const Aabs = negMask(Ah, Al, aMask);
        const Babs = negMask(Bh, Bl, bMask);
        const u = udivrem(Aabs.h, Aabs.l, Babs.h, Babs.l);
        const Q = negMask(u.qh, u.ql, opLT('sub', [zero, toLT(opB('xor', [aNeg, bNeg]))]));
        const R = negMask(u.rh, u.rl, aMask);
        res = { qh: Q.h, ql: Q.l, rh: R.h, rl: R.l };
      } else {
        res = udivrem(Ah, Al, Bh, Bl);
      }
      return virt(node.type, node.op === 'div' ? [res.ql, res.qh] : [res.rl, res.rh]);
    } else if (isOp(node, 'pattern')) {
      // Most basic lowering: build two 32-bit patterns.
      // Allowed: each 32-bit output half comes entirely from either low(0..3) or high(4..7) input bytes.
      // Disallowed: mixing bytes from both halves within the same 32-bit output (would need extra nodes).
      if (node.args.length !== 1) throw new Error('u64.pattern: multiple args not supported');
      const pat: number[] = node.opts.pattern;
      if (!Array.isArray(pat) || pat.length !== wordBytes * 2)
        throw new Error('u64.pattern: need pattern');
      const A = prev[0];
      if (!A) throw new Error('u64.pattern: missing prev pair');
      const mkHalf = (start: number) => {
        const seg = pat.slice(start, start + wordBytes);
        const fromL = seg.every((b) => b >= 0 && b < wordBytes);
        const fromH = seg.every((b) => b >= wordBytes && b < wordBytes * 2);
        if (!fromL && !fromH) throw new Error('pattern: cross-half mixing not supported');
        const local = seg.map((b) => (fromH ? b - wordBytes : b));
        const src = fromH ? A[1] : A[0];
        return fn.op(lowType, 'pattern', [src], { pattern: local });
      };

      const Lp = mkHalf(0);
      const Hp = mkHalf(wordBytes);
      return fn.op(node.type, 'virtual', [Lp, Hp]);
    } else if (isOp(node, 'swapEndianness')) {
      const A = pairOf(0);
      if (!A) throw new Error(`${node.type}.swapEndianness: missing prev pair`);
      if (bits === 64) {
        const swap32 = (x: FnOp) => {
          const hi = opLT('and', [
            opLT('rotr', [x, constOf(LT, 8)]),
            constOf(LT, LT === 'i32' ? 0xff00ff00 | 0 : 0xff00ff00),
          ]);
          const lo = opLT('and', [opLT('rotl', [x, constOf(LT, 8)]), constOf(LT, 0x00ff00ff)]);
          return opLT('or', [hi, lo]);
        };
        return virt(node.type, [swap32(A[1]), swap32(A[0])]);
      }
      return virt(node.type, [
        fn.op(lowType, 'swapEndianness', [A[1]]),
        fn.op(lowType, 'swapEndianness', [A[0]]),
      ]);
    } else if (bits === 64 && isOp(node, 'reinterpret_f64')) {
      const L = fn.op(lowType, 'reinterpret_f64_low', args);
      const H = fn.op(lowType, 'reinterpret_f64_high', args);
      return fn.op(node.type, 'virtual', [L, H]);
    } else if (bits > 64 && isOp(node, 'join_half')) {
      return virt(node.type, args);
    } else if (isOp(node, 'cast')) {
      const A = pairOf(0);
      if (!A) throw new Error('u64.cast: missing prev pair');
      return virt(node.type, A);
    } else {
      console.error('lowerU64/OPS', fn.ops.format());
      console.error('lowerU64/NODE', node);
      throw new Error('not implemented');
    }
    return;
  };
}
/**
 * Lowers `u64` and `i64` operations into two 32-bit parts.
 *
 * @param fn - Function graph whose nodes may be lowered.
 * @param opts - Compiler options. {@link CompilerOpts}
 * @returns Rewrite callback for `TreeDAG.rewrite`.
 * @throws If wide-integer lowering sees an unsupported node shape. {@link Error}
 * @example
 * ```js
 * import { Module } from '@awasm/compiler/module.js';
 * import { ModuleGraph } from '@awasm/compiler/codegen.js';
 * import { lowerU64 } from '@awasm/compiler/rewrites.js';
 *
 * lowerU64(new ModuleGraph('demo', {}, new Module('demo'), {}));
 * ```
 */
export function lowerU64(fn: ModuleGraph, opts: CompilerOpts = {}): Rewrite {
  return lowerWideInt(fn, opts, 64);
}
/**
 * Creates the basic constant-folding optimizer rewrite.
 *
 * @param fn - Function graph whose nodes may be optimized.
 * @param opts - Compiler options. {@link CompilerOpts}
 * @returns Rewrite callback for `TreeDAG.rewrite`.
 * @example
 * ```js
 * import { Module } from '@awasm/compiler/module.js';
 * import { ModuleGraph } from '@awasm/compiler/codegen.js';
 * import { optimize } from '@awasm/compiler/rewrites.js';
 *
 * optimize(new ModuleGraph('demo', {}, new Module('demo'), {}));
 * ```
 */
export function optimize(fn: ModuleGraph, opts: CompilerOpts = {}): Rewrite {
  const runtimeTypes = types.genRuntimeTypes();
  const isConst = (arg: FnOp) => {
    const node = fn.ops.get(arg.idx);
    return node.kind === 'op' && node.op === 'const';
  };
  const getConst = (arg: FnOp) => {
    const { idx } = arg;
    const node = fn.ops.get(idx);
    if (!node) throw new Error('getConst: no node');
    if (node.kind !== 'op' || node.op !== 'const') throw new Error('getConst: not const');
    return node.opts.value;
  };
  const fullMask = (type: TypeName) => (_1n << BigInt(types.sizeof(type) * 8)) - _1n;
  const opNode = (arg: FnOp) => {
    const node = fn.ops.get(arg.idx);
    return node.kind === 'op' ? node : undefined;
  };
  const isBool = (arg: FnOp, depth = 0): boolean => {
    if (depth > 4) return false;
    const node = opNode(arg);
    if (!node || !types.ScalarType.has(node.type)) return false;
    if (types.opsCompare.has(node.op)) return true;
    if (isOp(node, 'and', 'or', 'xor'))
      return node.args.every((id) => isBool(fn.byIdx(id), depth + 1));
    return false;
  };
  const isLowMask = (mask: bigint) => mask >= _0n && (mask & (mask + _1n)) === _0n;
  const isConstValue = (arg: FnOp, value: number | bigint) =>
    isConst(arg) && BigInt(getConst(arg)) === BigInt(value);
  const constOfBits = (type: TypeName, value: bigint) => {
    const width = types.sizeof(type) * 8;
    const raw = types.SignedType.has(type)
      ? BigInt.asIntN(width, value)
      : BigInt.asUintN(width, value);
    return (fn.types as any)[type].const(raw);
  };
  const foldBigIntConst = (node: Extract<Node, { kind: 'op' }>, args: FnOp[]) => {
    const width = types.sizeof(node.type) * 8;
    const vals = args.map((arg) => BigInt(getConst(arg)));
    const wrap = (value: bigint) => constOfBits(node.type, value);
    if (isOp(node, 'add')) return wrap(vals.reduce((acc, value) => acc + value, _0n));
    if (isOp(node, 'mul')) return wrap(vals.reduce((acc, value) => acc * value, _1n));
    const int = types.SignedType.has(node.type) ? BigInt.asIntN : BigInt.asUintN;
    if (isOp(node, 'sub')) return wrap(int(width, vals[0]) - int(width, vals[1]));
    if (isOp(node, 'div', 'rem')) {
      const b = int(width, vals[1]);
      if (b === _0n) return;
      const a = int(width, vals[0]);
      return wrap(node.op === 'div' ? a / b : a % b);
    }
    return;
  };
  const truthy32 = (arg: FnOp) => {
    const node = opNode(arg);
    if (!node) return;
    if (node.op === 'ne' && ['i32', 'u32'].includes(node.type)) {
      const args = node.args.map((idx) => fn.byIdx(idx));
      if (isConst(args[0]) && getConst(args[0]) == 0) return args[1];
      if (isConst(args[1]) && getConst(args[1]) == 0) return args[0];
    }
    if (node.op !== 'eqz') return;
    const inner = opNode(fn.byIdx(node.args[0]));
    if (!inner || inner.op !== 'eqz') return;
    const value = fn.byIdx(inner.args[0]);
    const type = `${types.normType(types.nodeRetType(fn, value))}`;
    if (type === 'i32' || type === 'u32') return value;
    return;
  };
  const boolConstCmp = (node: Node, args: FnOp[]) => {
    if (!isOp(node, 'eq', 'ne') || args.length !== 2) return;
    if (!types.IntType.has(node.type) || !types.ScalarType.has(node.type)) return;
    const leftConst = isConst(args[0]);
    const rightConst = isConst(args[1]);
    if (leftConst === rightConst) return;
    const raw = getConst(leftConst ? args[0] : args[1]);
    // SIMD constants are byte arrays; this fold is only for scalar numeric boolean compares.
    if (typeof raw !== 'number' && typeof raw !== 'bigint') return;
    if (typeof raw === 'number' && !Number.isInteger(raw)) return;
    const value = BigInt(raw);
    if (value !== _0n && value !== _1n) return;
    const arg = leftConst ? args[1] : args[0];
    if (!isBool(arg)) return;
    const rawArgType = types.nodeRetType(fn, arg);
    if (rawArgType !== 'i32' && rawArgType !== 'u32') return;
    const T = (fn.types as any)[rawArgType];
    const same = node.op === 'eq' ? value === _1n : value === _0n;
    return same ? arg : T.eqz(arg);
  };
  // Syntactic upper bound for unsigned 32-bit address terms (e.g. `(idx & 0xff) << 2`).
  const maxU32 = (arg: FnOp, depth = 0): bigint | undefined => {
    if (depth > 8) return;
    const node = opNode(arg);
    if (!node || node.type !== 'u32') return;
    if (node.op === 'const') {
      const v = BigInt(node.opts.value);
      return v >= _0n ? v : undefined;
    }
    if (node.op === 'and') {
      let bound: bigint | undefined;
      for (const id of node.args) {
        const b = maxU32(fn.byIdx(id), depth + 1);
        if (b !== undefined && (bound === undefined || b < bound)) bound = b;
      }
      return bound;
    }
    if (node.op === 'shl' && node.args.length === 2 && isConst(fn.byIdx(node.args[1]))) {
      const shift = BigInt(getConst(fn.byIdx(node.args[1]))) & BigInt(31);
      const base = maxU32(fn.byIdx(node.args[0]), depth + 1);
      if (base !== undefined) {
        const res = base << shift;
        if (res <= U32_MASK_N) return res;
      }
    }
    if (node.op === 'shr' && node.args.length === 2 && isConst(fn.byIdx(node.args[1]))) {
      const shift = BigInt(getConst(fn.byIdx(node.args[1]))) & BigInt(31);
      return U32_MASK_N >> shift;
    }
    if (node.op === 'mul' || node.op === 'add') {
      const isMul = node.op === 'mul';
      let acc = isMul ? _1n : _0n;
      for (const id of node.args) {
        const b = maxU32(fn.byIdx(id), depth + 1);
        if (b === undefined) return;
        acc = isMul ? acc * b : acc + b;
        if (acc > U32_MASK_N) return;
      }
      return acc;
    }
    if (node.op === 'load' && (node.opts.size === 8 || node.opts.size === 16))
      return (_1n << BigInt(node.opts.size)) - _1n;
    return;
  };
  const foldMemoryOffset = (node: Node, args: FnOp[]) => {
    if (!isOp(node, 'load', 'store')) return;
    const addr = opNode(args[0]);
    if (!addr || addr.op !== 'add' || addr.type !== 'u32') return;
    const baseArgs = [];
    let offset = BigInt(node.opts.offset || 0);
    let max = _0n;
    let hasConst = false;
    for (const idx of addr.args) {
      const arg = fn.byIdx(idx);
      if (isConst(arg)) {
        const c = BigInt(getConst(arg));
        if (c < _0n) return;
        offset += c;
        hasConst = true;
        continue;
      }
      const bound = maxU32(arg);
      if (bound === undefined) return;
      max += bound;
      baseArgs.push(arg);
    }
    const limit = fullMask('u32');
    // On Wasm, folding large (>127) offsets onto dynamic addresses emits 3-operand
    // [base + index + disp32] loads that regress tight table-lookup loops (AES -7% on x86-64 V8).
    // Keep small disp8 (<=127) offsets on dynamic addresses, and full 32-bit offsets for static
    // addresses and JS (where aligned TypedArray index folding is a large pure win).
    const maxOffset = opts.lowerWasm && baseArgs.length > 0 ? BigInt(127) : limit;
    if (!hasConst || offset > maxOffset || max + offset > limit) return;
    const base =
      baseArgs.length === 0
        ? fn.types.u32.const(0)
        : baseArgs.length === 1
          ? baseArgs[0]
          : fn.op('u32', 'add', baseArgs);
    const nodeOpts = { ...node.opts, offset: Number(offset) };
    if (node.op === 'load') return fn.op(node.type, 'load', [base], nodeOpts);
    return fn.op(node.type, 'store', [base, args[1]], nodeOpts);
  };
  const isPow2 = (n: bigint): boolean => n > _0n && (n & (n - _1n)) === _0n;
  const ctzBig = (n: bigint) => {
    let k = 0;
    for (; (n & _1n) === _0n; k++, n >>= _1n);
    return k;
  };
  const signExtendParts = (node: Node, args: FnOp[]) => {
    if (!isOp(node, 'shr') || !types.SignedType.has(node.type) || !types.ScalarType.has(node.type))
      return;
    if (!isConst(args[1])) return;
    const right = BigInt(getConst(args[1]));
    const src = opNode(args[0]);
    if (!src || src.op !== 'shl' || src.type !== node.type) return;
    const leftArg = fn.byIdx(src.args[1]);
    if (!isConst(leftArg)) return;
    const left = BigInt(getConst(leftArg));
    const w = BigInt(types.sizeof(node.type) * 8);
    const mask = w - _1n;
    const shift = right & mask;
    if (shift === _0n || (left & mask) !== shift) return;
    return { value: fn.byIdx(src.args[0]), shift, type: node.type };
  };
  const signExtendArg = (arg: FnOp) => {
    const node = opNode(arg);
    if (!node) return;
    return signExtendParts(
      node,
      node.args.map((idx) => fn.byIdx(idx))
    );
  };
  const foldShiftMask = (node: Node, args: FnOp[]) => {
    if (!isOp(node, 'shl') || !types.IntType.has(node.type) || !types.ScalarType.has(node.type))
      return;
    if (!isConst(args[1])) return;
    const shift = BigInt(getConst(args[1]));
    const width = BigInt(types.sizeof(node.type) * 8);
    const s = shift & (width - _1n);
    if (s === _0n) return;
    const src = opNode(args[0]);
    if (!src || src.op !== 'and' || src.type !== node.type) return;
    // A left shift discards high source bits; masks that only clear those bits are dead.
    const needed = (_1n << (width - s)) - _1n;
    let changed = false;
    const keep = [];
    for (const idx of src.args) {
      const arg = fn.byIdx(idx);
      if (!isConst(arg)) {
        keep.push(arg);
        continue;
      }
      const mask = BigInt(getConst(arg)) & fullMask(node.type);
      if ((mask & needed) === needed) {
        changed = true;
        continue;
      }
      keep.push(arg);
    }
    if (!changed || keep.length === 0) return;
    const value = keep.length === 1 ? keep[0] : fn.op(node.type, 'and', keep);
    return fn.op(node.type, 'shl', [value, args[1]], node.opts);
  };
  return (node, args, _idx) => {
    if (node.kind !== 'op') return;
    const mem = foldMemoryOffset(node, args);
    if (mem) return mem;
    const shift = foldShiftMask(node, args);
    if (shift) return shift;
    if (isOp(node, 'br_if')) {
      const cond = truthy32(args[args.length - 1]);
      if (cond) return fn.op(node.type, node.op, [...args.slice(0, -1), cond], node.opts);
    }
    if (isOp(node, 'select')) {
      const cond = truthy32(args[2]);
      if (cond) return fn.op(node.type, node.op, [args[0], args[1], cond], node.opts);
    }
    if (optimizerLeaves.has(node.op)) return;
    if (node.op.includes('atomic')) return;
    const boolCmp = boolConstCmp(node, args);
    if (boolCmp) return boolCmp;
    if (types.BigIntType.has(node.type))
      return types.BigIntScalarType.has(node.type) && args.every(isConst)
        ? foldBigIntConst(node, args)
        : undefined;
    const T = (fn.types as any)[node.type];
    if (isOp(node, 'select') && (node.type === 'i32' || node.type === 'u32')) {
      const condType = types.nodeRetType(fn, args[2]);
      if (condType === 'i32' || condType === 'u32') {
        const C = (fn.types as any)[condType];
        if (isConstValue(args[0], 1) && isConstValue(args[1], 0)) {
          if (isBool(args[2])) return args[2];
          return C.ne(args[2], C.const(0));
        }
        if (isConstValue(args[0], 0) && isConstValue(args[1], 1)) return C.eqz(args[2]);
      }
    }
    if (isOp(node, 'eq') && types.IntType.has(node.type) && types.ScalarType.has(node.type)) {
      if (isConst(args[0]) && getConst(args[0]) == 0) return T.eqz(args[1]);
      if (isConst(args[1]) && getConst(args[1]) == 0) return T.eqz(args[0]);
    }
    if (isOp(node, 'eqz') && types.IntType.has(node.type) && types.ScalarType.has(node.type)) {
      const inner = opNode(args[0]);
      if (inner?.op === 'eqz') {
        const value = fn.byIdx(inner.args[0]);
        if (isBool(value)) return value;
      }
    }
    if (node.op === 'swizzle' && isConst(args[1]) && types.sizeof(node.type) === 16) {
      const maskBytes = getConst(args[1]) as Uint8Array;
      if (maskBytes.length === 16 && maskBytes.every((i) => i >= 0 && i < 16)) {
        return fn.op(node.type, 'shuffle', [args[0], args[0]], { pattern: Array.from(maskBytes) });
      }
    }

    const exec = (args: FnOp[]) => {
      node = as(node, 'op');
      if (!args.every(isConst)) throw new Error('exec: not all constants');
      if (node.op === 'shuffle') {
        const bytes = P.utils.concatBytes(...args.map(getConst).map((i) => i));
        const value = Uint8Array.from(node.opts.pattern.map((i: number) => bytes[i]));
        return fn.op(node.type, 'const', [], { value });
      }
      if (node.op === 'swizzle') {
        const bytes = getConst(args[0]) as Uint8Array;
        const maskBytes = getConst(args[1]) as Uint8Array;
        const out = new Uint8Array(bytes.length);
        for (let i = 0; i < out.length; i++) {
          const m = maskBytes[i];
          if (m >= 16) continue;
          const src = Math.floor(i / 16) * 16 + m;
          if (src < bytes.length) out[i] = bytes[src];
        }
        return fn.op(node.type, 'const', [], { value: out });
      }
      const normLaneConst = (laneType: TypeName, raw: any) => {
        if (types.FloatType.has(laneType))
          return laneType === 'f32' ? Math.fround(Number(raw)) : Number(raw);
        const width = types.sizeof(laneType) * 8;
        const b = types.SignedType.has(laneType)
          ? BigInt.asIntN(width, BigInt(raw))
          : BigInt.asUintN(width, BigInt(raw));
        return width >= 64 ? b : Number(b);
      };
      if (node.op === 'splat')
        return T.const(normLaneConst(types.ScalarOf(node.type), getConst(args[0])));
      if (node.op === 'replace_lane' || node.op === 'extract_lane') {
        const C = types.TypeCoders[node.type];
        const vec = C.decode(getConst(args[0]));
        if (node.op === 'replace_lane') {
          vec[node.opts.lane] = normLaneConst(types.ScalarOf(node.type), getConst(args[1]));
          return fn.op(node.type, 'const', [], { value: C.encode(vec) });
        } else if (node.op === 'extract_lane') {
          return fn.op(types.ScalarOf(node.type), 'const', [], { value: vec[node.opts.lane] });
        } else throw new Error('not implemented');
      }
      const typeOps = runtimeTypes[node.type];
      if (!typeOps || !typeOps[node.op]) return;
      const constArgs = args.map(getConst);
      if (isOp(node, 'div', 'rem') && types.IntType.has(node.type)) {
        const isSignedDiv = node.op === 'div' && types.SignedType.has(node.type);
        const checkDiv = (a: bigint, b: bigint, bits: number) => {
          if (b === _0n) return false;
          if (isSignedDiv) {
            const min = -(_1n << BigInt(bits - 1));
            if (a === min && b === -_1n) return false;
          }
          return true;
        };
        if (types.ScalarType.has(node.type)) {
          if (!checkDiv(BigInt(constArgs[0]), BigInt(constArgs[1]), types.sizeof(node.type) * 8))
            return;
        } else {
          const C = types.TypeCoders[node.type];
          const la = C.decode(constArgs[0] as Uint8Array);
          const lb = C.decode(constArgs[1] as Uint8Array);
          const bits = types.sizeof(types.ScalarOf(node.type)) * 8;
          for (let i = 0; i < la.length; i++)
            if (!checkDiv(BigInt(la[i]), BigInt(lb[i]), bits)) return;
        }
      }
      let value = typeOps[node.op](...constArgs);
      const outType = types.opsCompare.has(node.op) ? types.maskType(node.type) : node.type;
      // wasm returns signed versions
      if (outType === 'u32') value = types.i32ToU32(value);
      if (outType === 'u64') value = types.i64ToU64(value);
      if (types.SIMDType.has(outType)) {
        return fn.op(outType, 'const', [], { value });
      }
      return fn.types[outType].const(value);
    };
    // all args constant
    if (args.every(isConst)) return exec(args);
    if (isOp(node, 'shl', 'shr', 'rotl', 'rotr') && args.length === 2 && isConst(args[1])) {
      // Constant-aware n-grams exposed zero shifts after variadic neutral folding had already run.
      if (getConst(args[1]) == 0) return args[0];
    }
    if (
      isOp(node, 'div', 'rem') &&
      types.IntType.has(node.type) &&
      types.ScalarType.has(node.type) &&
      args.length === 2 &&
      isConst(args[1])
    ) {
      // div/rem are not variadic, so they need their own constant-right operand fold.
      const c = BigInt(getConst(args[1]));
      if (c === _1n) return node.op === 'div' ? args[0] : T.const(0);
      if (!types.SignedType.has(node.type) && isPow2(c)) {
        const k = ctzBig(c);
        if (node.op === 'div') return T.shr(args[0], k);
        return T.and(args[0], constOfBits(node.type, c - _1n));
      }
    }
    if (isOp(node, 'and') && types.IntType.has(node.type) && types.ScalarType.has(node.type)) {
      const full = fullMask(node.type);
      for (let i = 0; i < args.length; i++) {
        if (!isConst(args[i])) continue;
        const mask = BigInt(getConst(args[i])) & full;
        const cleared = full & ~mask;
        if (cleared === _0n) continue;
        if (isLowMask(mask)) {
          let changed = false;
          const mapped = args.map((arg, j) => {
            if (i === j) return arg;
            const sx = signExtendArg(arg);
            if (!sx) return arg;
            const srcMask = (_1n << (BigInt(types.sizeof(sx.type) * 8) - sx.shift)) - _1n;
            if (mask > srcMask) return arg;
            changed = true;
            return sx.value;
          });
          if (changed) return fn.op(node.type, 'and', mapped);
        }
      }
    }
    // extmul instead of mul when possible
    if (node.op === 'mul' && node.args.length === 2 && ['u64x2', 'i64x2'].includes(node.type)) {
      const T = fn.types[node.type] as GetOpsFnOp<any>;
      const coder = types.TypeCoders[node.type];
      const isMask32 = (idx: string) => {
        const node = as(fn.ops.get(idx), 'op');
        if (node.op !== 'const') return;
        const value = node.opts.value;
        const rawValue = coder.decode(value) as any as bigint[];
        for (const v of rawValue) if (v !== U32_MASK_N) return false;
        return true;
      };
      const isAnd32 = (idx: string) => {
        const node = as(fn.ops.get(idx), 'op');
        if (node.op !== 'and') return;
        const args = node.args;
        const notMask = [];
        let hasMask = false;
        for (let i = 0; i < args.length; i++) {
          if (isMask32(args[i])) hasMask = true;
          else notMask.push(args[i]);
        }
        if (hasMask) return notMask;
        return;
      };
      const andArgs = node.args.map((i) => isAnd32(i));
      if (andArgs.every((i): i is string[] => i !== undefined && i.length > 0)) {
        const andArgs2 = andArgs.map((i) => {
          if (i.length === 1) return fn.byIdx(i[0]);
          return T.and(...i.map((i) => fn.byIdx(i)));
        });
        const { u32x4 } = fn.types;
        const srcType = node.type;
        return fn.op(
          srcType,
          'extmul_low_i32x4_u',
          andArgs2.map((i) => {
            const v = u32x4.fromN(srcType, i);
            return u32x4.shuffleLanes(v, v, [0, 2, 0, 2]);
          })
        );
      }
    }
    // at this point everything with all constant args is merged
    if (types.opsVariadic.has(node.op)) {
      // one value -> replace with node
      if (args.length === 1) return args[0];
      // mutilple constants -> fold to one
      const argsVar: any = [];
      const argsConst: any = [];
      for (const a of args) {
        (isConst(a) ? argsConst : argsVar).push(a);
      }
      if (argsConst.length > 1) {
        if (!types.FloatType.has(node.type)) {
          const merged = exec(argsConst);
          if (merged) return fn.op(node.type, node.op, [...argsVar, merged]);
        }
      } else if (argsConst.length === 1) {
        let c = getConst(argsConst[0]);
        if (types.SIMDType.has(node.type)) {
          const parts = types.TypeCoders[node.type].decode(c as Uint8Array);
          let allSame = true;
          for (let i = 1; i < parts.length; i++) if (parts[0] !== parts[i]) allSame = false;
          c = allSame ? parts[0] : undefined;
        }
        if (c !== undefined) {
          const opType = node.type;
          const opName = node.op;
          const A = () => (argsVar.length === 1 ? argsVar[0] : fn.op(opType, opName, [...argsVar]));
          const isFloat = types.FloatType.has(node.type);
          const isInt = types.IntType.has(node.type);
          const isSigned = types.SignedType.has(node.type);
          // a^0 = a, a | 0 = a, integer a + 0 = a (float -0 + 0 = +0)
          if (c == 0) {
            if (isOp(node, 'xor', 'or') || (isOp(node, 'add') && !isFloat)) return A();
            // Float multiply by zero preserves NaN, so only integer-ish mul can fold to zero.
            if (isOp(node, 'and') || (isOp(node, 'mul') && !isFloat)) return T.const(0);
          }
          if (isInt) {
            const mask = types.getMask(types.ScalarOf(node.type));
            if (isOp(node, 'xor') && c == mask) return T.not(A());
            if (isOp(node, 'and') && (c == -1 || c == mask)) return A();
            if (isOp(node, 'or') && (c == -1 || c == mask)) return T.const(mask);
          }
          if (isOp(node, 'mul') && !isFloat) {
            if (c == 1) return A();
            if (isSigned && c == -1) return T.neg(A());
            if (isInt) {
              const abs = c < 0 ? -c : c;
              if (isPow2(BigInt(abs))) {
                const k = ctzBig(BigInt(abs));
                if (isSigned && c < 0) return T.neg(T.shl(A(), k));
                if (c > 0) return T.shl(A(), k);
              }
            }
          }
        }
      }
    }
    if (isOp(node, 'and') && types.IntType.has(node.type)) {
      for (let i = 0; i < args.length; i++) {
        const not = opNode(args[i]);
        if (!not || not.op !== 'not' || not.type !== node.type) continue;
        const keep = args.filter((_arg, j) => j !== i);
        if (!keep.length) continue;
        const left = keep.length === 1 ? keep[0] : fn.op(node.type, 'and', keep);
        return T.andnot(left, fn.byIdx(not.args[0]));
      }
    }
  };
}
/**
 * Lowers SIMD operations to scalar lane operations.
 *
 * @param fn - Function graph whose SIMD nodes may be lowered.
 * @param _opts - Compiler options. {@link CompilerOpts}
 * @param filter - Optional predicate selecting which SIMD types are lowered.
 * @returns Rewrite callback for `TreeDAG.rewrite`.
 * @example
 * ```js
 * import { Module } from '@awasm/compiler/module.js';
 * import { ModuleGraph } from '@awasm/compiler/codegen.js';
 * import { lowerSIMD } from '@awasm/compiler/rewrites.js';
 *
 * lowerSIMD(new ModuleGraph('demo', {}, new Module('demo'), {}));
 * ```
 */
export function lowerSIMD(
  fn: ModuleGraph,
  _opts: CompilerOpts = {},
  filter?: (type: TypeName) => boolean
): Rewrite {
  return (node, args, idx) => {
    const allowType = (type: TypeName) => types.SIMDType.has(type) && (!filter || filter(type));
    // v128 is very wrong type here. we need to use real simd types, otherwise we can
    // have v128.virtual with 4 lanes (u32x4) and then v128.virtual with 2 lanes (u64x2)
    // which will break everything
    const { prev, mapPrev, skipNode, mapBlocks, elemwiseVirtual, virt, getArg } = loweringUtils(
      fn,
      node,
      args,
      idx,
      (t) => (t && allowType(t) ? types.ScalarOf(t) : undefined),
      (node) => node.kind === 'op' && allowType(node.type) && node.op === 'virtual',
      (type, parts, opts) => fn.op(type, 'virtual', parts, opts)
    );
    const mb = mapBlocks();
    if (mb) return mb;
    if (skipNode()) return;
    node = as(node, 'op');
    if (!allowType(node.type)) return;
    const lType = types.ScalarOf(node.type);
    const lTypeObj = fn.types[lType];
    const lanes = types.lanesOf(node.type);
    const laneSize = types.sizeof(lType);
    const U32 = fn.types.u32;
    const U64 = fn.types.u64;
    const I32 = fn.types.i32;
    const byteZero = U32.const(0);
    const isSmallScalar = (t: TypeName) => types.SmallIntType.has(t) && types.ScalarType.has(t);
    const laneBits = (t: TypeName, v: FnOp) => {
      if (t === 'f32')
        return { bits: fn.op('i32', 'reinterpret_f32', [v]), bitsType: 'u32' as const };
      if (t === 'f64')
        return { bits: fn.op('i64', 'reinterpret_f64', [v]), bitsType: 'u64' as const };
      if (t === 'i64' || t === 'u64') return { bits: v, bitsType: 'u64' as const };
      if (isSmallScalar(t))
        return { bits: fn.op('u32', 'smallCast', [v], { from: t }), bitsType: 'u32' as const };
      return { bits: v, bitsType: 'u32' as const };
    };
    const u64WordsFromBig = (t: TypeName, v: FnOp): FnOp[] => {
      if (t === 'i128' || t === 'u128') {
        const uv = t === 'u128' ? v : fn.op('u128', 'cast', [v], { from: 'i128' });
        return [fn.op('u64', 'low_half', [uv]), fn.op('u64', 'high_half', [uv])];
      }
      const uv = t === 'u256' ? v : fn.op('u256', 'cast', [v], { from: 'i256' });
      const lo = fn.op('u128', 'low_half', [uv]);
      const hi = fn.op('u128', 'high_half', [uv]);
      return [...u64WordsFromBig('u128', lo), ...u64WordsFromBig('u128', hi)];
    };
    const bigFromU64Words = (t: TypeName, words: FnOp[]): FnOp => {
      if (t === 'i128' || t === 'u128') {
        const u = fn.op('u128', 'join_half', [words[0], words[1]]);
        return t === 'u128' ? u : fn.op('i128', 'cast', [u], { from: 'u128' });
      }
      const lo = fn.op('u128', 'join_half', [words[0], words[1]]);
      const hi = fn.op('u128', 'join_half', [words[2], words[3]]);
      const u = fn.op('u256', 'join_half', [lo, hi]);
      return t === 'u256' ? u : fn.op('i256', 'cast', [u], { from: 'u256' });
    };
    const bytesFromLanes = (t: TypeName, values: FnOp[]) => {
      if (types.BigIntType.has(t))
        return bytesFromLanes(
          'u64',
          values.flatMap((v) => u64WordsFromBig(t, v))
        );
      const size = types.sizeof(t);
      const out: FnOp[] = [];
      for (const v of values) {
        const { bits, bitsType } = laneBits(t, v);
        if (bitsType === 'u32') {
          for (let i = 0; i < size; i++) {
            const shifted = i ? U32.shr(bits, i * 8) : bits;
            out.push(U32.and(shifted, U32.const(0xff)));
          }
        } else {
          for (let i = 0; i < size; i++) {
            const shifted = i ? U64.shr(bits, I32.const(i * 8)) : bits;
            const byte64 = U64.and(shifted, U64.const(U8_MASK_N));
            out.push(fn.op('u32', 'wrap_i64', [byte64]));
          }
        }
      }
      return out;
    };
    const lanesFromBytes = (t: TypeName, bytes: FnOp[]) => {
      const size = types.sizeof(t);
      const count = types.lanesOf(node.type);
      const out: FnOp[] = [];
      const getByte = (i: number) => (i < bytes.length ? bytes[i] : byteZero);
      const readU64 = (start: number) => {
        let acc = U64.const(_0n);
        for (let i = 0; i < 8; i++) {
          const part = U64.shl(U64.fromN('u32', getByte(start + i)), i * 8);
          acc = i ? U64.or(acc, part) : part;
        }
        return acc;
      };
      for (let lane = 0; lane < count; lane++) {
        const start = lane * size;
        if (types.BigIntType.has(t)) {
          const words = Array.from({ length: size / 8 }, (_, w) => readU64(start + w * 8));
          out.push(bigFromU64Words(t, words));
        } else if (size > 4) {
          const acc = readU64(start);
          if (t === 'f64') out.push(fn.op('f64', 'reinterpret_i64', [acc]));
          else out.push(acc);
        } else {
          let acc = byteZero;
          for (let i = 0; i < size; i++) {
            const part = i ? U32.shl(getByte(start + i), i * 8) : getByte(start + i);
            acc = i ? U32.or(acc, part) : part;
          }
          if (t === 'f32') out.push(fn.op('f32', 'reinterpret_i32', [acc]));
          else if (isSmallScalar(t)) out.push(fn.op(t, 'smallCast', [acc], { from: 'u32' }));
          else out.push(acc);
        }
      }
      return out;
    };
    if (isOp(node, 'const')) {
      const val = types.TypeCoders[node.type].decode(node.opts.value) as any as bigint[] | number[];
      return virt(
        node.type,
        Array.from({ length: lanes }, (_, i) => fn.op(lType, 'const', [], { value: val[i] }))
      );
    } else if (isOp(node, 'cast')) {
      const fromType = node.opts.from as TypeName | undefined;
      const src = prev[0];
      if (!fromType || !types.SIMDType.has(fromType)) throw new Error('cast: missing from type');
      if (!src) throw new Error('cast: missing arg');
      const fromLane = types.ScalarOf(fromType);
      if (types.BigIntType.has(lType) && types.sizeof(fromLane) === types.sizeof(lType)) {
        return virt(
          node.type,
          src.map((v) => fn.op(lType, 'cast', [v], { from: fromLane }))
        );
      }
      return virt(
        node.type,
        lanesFromBytes(types.ScalarOf(node.type), bytesFromLanes(fromLane, src))
      );
    } else if (isOp(node, 'swizzle')) {
      const src = prev[0];
      const mask = prev[1];
      if (!src || !mask) throw new Error('swizzle: missing args');
      if (!Array.isArray(mask)) throw new Error('swizzle: mask must be vector');
      const bytes = bytesFromLanes(lType, src);
      const maskBytes = bytesFromLanes(lType, mask);
      const outBytes: FnOp[] = [];
      const total = bytes.length;
      for (let i = 0; i < total; i++) {
        const chunkBase = Math.floor(i / 16) * 16;
        const maskVal = maskBytes[i] || byteZero;
        let acc = byteZero;
        for (let j = 0; j < 16; j++) {
          const srcIdx = chunkBase + j;
          const srcByte = srcIdx < total ? bytes[srcIdx] : byteZero;
          acc = U32.select(U32.eq(maskVal, U32.const(j)), srcByte, acc);
        }
        outBytes.push(acc);
      }
      return virt(node.type, lanesFromBytes(lType, outBytes));
    } else if (isOp(node, 'shl', 'shr', 'rotr', 'rotl')) {
      if (args.length !== 2) throw new Error('wrong args length');
      const shiftArg = types.BigIntType.has(lType)
        ? lTypeObj.fromN(types.SignedType.has(lType) ? 'i32' : 'u32', args[1])
        : lTypeObj.fromN('i32', args[1]);
      return virt(
        node.type,
        prev[0]!.map((p) => fn.op(lType, node.op, [p, shiftArg]))
      );
    } else if (simdElemwiseOps.has(node.op)) {
      return elemwiseVirtual();
    } else if (isOp(node, 'eq', 'ne', 'lt', 'gt', 'le', 'ge', 'isNaN', 'eqz')) {
      const maskType = types.maskType(node.type);
      const lmaskType = types.ScalarOf(maskType);
      const mT = fn.types[lmaskType];
      const mAll = mT.const(types.getMask(lmaskType));
      const mZero = mT.const(0);
      const nodePrev = Array.from({ length: lanes }, (_, chunk) =>
        mT.select(
          fn.op(
            lType,
            node.op,
            node.args.map((_i, j) => prev[j]![chunk])
          ),
          mAll,
          mZero
        )
      );
      return virt(allowType(maskType) ? maskType : node.type, nodePrev);
    } else if (isOp(node, 'select')) {
      const [a, b] = prev;
      if (!a || !b) throw new Error('lowerSIMD: no prev!');
      const cond = fn.byIdx(node.args[2]);
      return virt(
        node.type,
        a.map((ai, i) => fn.op(lType, node.op, [ai, b[i], cond]))
      );
    } else if (isOp(node, 'bitselect')) {
      const a = prev[0];
      const b = prev[1];
      const cond = prev[2];
      const maskType = types.maskType(node.type);
      const lmaskType = types.ScalarOf(maskType);
      const mT = fn.types[lmaskType];
      if (!a || !b || !cond) throw new Error('lowerSIMD/bitselect: missing args');
      if (!Array.isArray(cond)) throw new Error('lowerSIMD/bitselect: mask must be vector');
      const maskWidth = types.sizeof(lmaskType) * 8;
      const maskFull = BigInt.asUintN(maskWidth, BigInt(types.getMask(lmaskType)));
      const constMask = (op: FnOp) => {
        const n = as(fn.ops.get(op.idx), 'op');
        if (n.op !== 'const') return;
        const retType = types.nodeRetType(fn, op);
        if (!types.IntType.has(retType) || types.sizeof(retType) !== types.sizeof(lmaskType))
          return;
        const value = n.opts.value;
        if (typeof value !== 'number' && typeof value !== 'bigint') return;
        if (typeof value === 'number' && !Number.isInteger(value)) return;
        const bits = BigInt.asUintN(maskWidth, typeof value === 'bigint' ? value : BigInt(value));
        if (bits === _0n) return 'zero';
        if (bits === maskFull) return 'full';
        return;
      };
      const isBooleanMask = (op: FnOp): boolean => {
        const constKind = constMask(op);
        if (constKind) return true;
        const n = as(fn.ops.get(op.idx), 'op');
        if (n.op !== 'select') return false;
        const left = isBooleanMask(fn.byIdx(n.args[0]));
        const right = isBooleanMask(fn.byIdx(n.args[1]));
        return left && right;
      };
      const condLaneType = types.ScalarOf(as(fn.ops.get(args[2].idx), 'op').type);
      const condIsFloat = types.FloatType.has(condLaneType);
      const condBits = (lane: number) =>
        condIsFloat ? laneBits(condLaneType, cond[lane]).bits : cond[lane];
      const bitselFloat = (lane: number) => {
        const aBits = laneBits(lType, a[lane]);
        const bBits = laneBits(lType, b[lane]);
        const T = aBits.bitsType === 'u64' ? U64 : U32;
        const axb = T.xor(aBits.bits, bBits.bits);
        const t = T.and(axb, condBits(lane));
        const out = T.xor(bBits.bits, t);
        if (lType === 'f64') return fn.op('f64', 'reinterpret_i64', [out]);
        return fn.op('f32', 'reinterpret_i32', [out]);
      };
      const nodePrev = [];
      for (let lane = 0; lane < lanes; lane++) {
        // Keep the old fast scalar select for comparison masks;
        // arbitrary Wasm masks need bitwise selection.
        if (!condIsFloat && isBooleanMask(cond[lane]))
          nodePrev.push(fn.op(lType, 'select', [b[lane], a[lane], mT.eqz(cond[lane])]));
        else if (types.FloatType.has(lType)) nodePrev.push(bitselFloat(lane));
        else {
          const axb = fn.op(lType, 'xor', [a[lane], b[lane]]);
          const t = fn.op(lType, 'and', [axb, condBits(lane)]);
          nodePrev.push(fn.op(lType, 'xor', [b[lane], t]));
        }
      }
      return virt(node.type, nodePrev);
    } else if (isOp(node, 'load')) {
      const weak = mapPrev(node.opts.weak || []).map((i) => fn.ops.weak(i));
      const strong = mapPrev(node.opts.strong || []);
      const nodePrev = [];
      if (node.opts.lane !== undefined) {
        const src = getArg(node.opts.src);
        if (!src) throw new Error('load_lane without src');
        for (const p of src) nodePrev.push(p);
        nodePrev[node.opts.lane] = fn.op(lType, 'load', [fn.byIdx(node.args[0])], {
          ...node.opts,
          lane: undefined,
          src: undefined,
          size: node.opts.size === laneSize * 8 ? undefined : node.opts.size,
          weak,
          strong,
          offset: node.opts.offset || 0,
          source: 'lowerSIMD/lane',
        });
      } else {
        for (let i = 0, pos = 0; i < lanes; i++, pos += laneSize) {
          nodePrev.push(
            fn.op(lType, 'load', [fn.byIdx(node.args[0])], {
              ...node.opts,
              src: undefined,
              weak,
              strong,
              offset: (node.opts.offset || 0) + pos,
              source: 'lowerSIMD',
            })
          );
        }
      }
      return virt(node.type, nodePrev);
    } else if (isOp(node, 'store')) {
      const p = prev[1];
      if (!p) throw new Error('lowerSIMD: no prev!');
      const weak = mapPrev(node.opts.weak || []).map((i) => fn.ops.weak(i));
      let strong = mapPrev(node.opts.strong || []);
      const addr = fn.byIdx(node.args[0]);
      if (node.opts.lane !== undefined) {
        return fn.op(lType, 'store', [addr, p[node.opts.lane]], {
          ...node.opts,
          lane: undefined,
          size: node.opts.size === laneSize * 8 ? undefined : node.opts.size,
          weak,
          strong,
          offset: node.opts.offset,
          isMut: true,
          source: 'lowerSIMD/lane',
        });
      }
      let lastPart!: FnOp;
      for (let i = 0, pos = 0; i < lanes; i++, pos += laneSize) {
        lastPart = fn.op(lType, 'store', [addr, p[i]], {
          ...node.opts,
          weak,
          strong,
          offset: (node.opts.offset || 0) + pos,
          isMut: true,
          source: `lowerSIMD(${lType}, ${JSON.stringify(node)})`,
        });
        strong = [lastPart.idx];
      }
      return lastPart;
    } else if (isOp(node, 'shuffle')) {
      const p = prev;
      const nodePattern = node.opts.pattern as number[];
      const vecBytes = lanes * laneSize;
      const nodePrev: any[] = [];
      for (let off = 0; off < nodePattern.length; off += laneSize) {
        const args = [];
        const elmPat = [];
        const argPosMap: Record<string, number> = {};
        let lastArgPos = 0;
        for (let k = 0; k < laneSize; k++) {
          const i = nodePattern[off + k];
          const arg = Math.trunc(i / vecBytes);
          const chunk = Math.trunc(i / laneSize) % lanes;
          const idx = i % laneSize;
          if (argPosMap[`${arg}-${chunk}`] === undefined) {
            args.push(p[arg]![chunk]); // arguments of new element
            argPosMap[`${arg}-${chunk}`] = lastArgPos++;
          }
          const argPos = argPosMap[`${arg}-${chunk}`];
          elmPat.push(laneSize * argPos + idx); // indices of pattern.
        }
        nodePrev.push(fn.op(lType, 'pattern', args, { pattern: elmPat }));
      }
      return virt(node.type, nodePrev);
    } else if (node.op === 'extract_lane') {
      const p = prev[0];
      if (!p) throw new Error('no prev arg');
      return p[node.opts.lane];
    } else if (node.op === 'replace_lane') {
      const nodePrev = Array.from(prev[0]!);
      nodePrev[node.opts.lane] = args[1];
      return virt(node.type, nodePrev);
    } else if (node.op === 'splat') {
      return virt(node.type, Array(lanes).fill(fn.byIdx(node.args[0])));
    } else if (
      (node.op.startsWith('extend_') || node.op.startsWith('extmul_')) &&
      (node.op.includes('i8x16') || node.op.includes('i16x8') || node.op.includes('i32x4'))
    ) {
      const [p, p2] = prev;
      if (!p) throw new Error('lowerSIMD: missing arg');
      const isSignedExt = node.op.endsWith('_s');
      const widthTag = node.op.includes('i8x16') ? '8' : node.op.includes('i16x8') ? '16' : '32';
      const fromLane = `${isSignedExt ? 'i' : 'u'}${widthTag}` as TypeName;
      const start = node.op.includes('high') ? lanes : 0;
      const isExtMul = node.op.startsWith('extmul_');
      if (isExtMul && !p2) throw new Error('lowerSIMD: extmul missing arg');
      const widen = (src: FnOp) =>
        isSmallScalar(fromLane)
          ? fn.op(lType, 'smallCast', [src], { from: fromLane })
          : fn.op(lType, `extend_i32${isSignedExt ? '_s' : '_u'}`, [src]);
      const nodePrev = Array.from({ length: lanes }, (_, i) => {
        const src = p[start + i];
        if (!src) throw new Error('lowerSIMD: extend src missing');
        const a = widen(src);
        if (!isExtMul) return a;
        const srcB = p2![start + i];
        if (!srcB) throw new Error('lowerSIMD: extmul src missing');
        return fn.op(lType, 'mul', [a, widen(srcB)]);
      });
      return virt(node.type, nodePrev);
    } else throw new Error(`lowerSIMD: not imeplemented! ${node.type}.${node.op}`);
  };
}

/**
 * Lowers bigint SIMD helper nodes.
 *
 * @param fn - Function graph whose nodes may be lowered.
 * @param opts - Compiler options. {@link CompilerOpts}
 * @returns Rewrite callback for `TreeDAG.rewrite`.
 * @example
 * ```js
 * import { Module } from '@awasm/compiler/module.js';
 * import { ModuleGraph } from '@awasm/compiler/codegen.js';
 * import { lowerBigIntSIMD } from '@awasm/compiler/rewrites.js';
 *
 * lowerBigIntSIMD(new ModuleGraph('demo', {}, new Module('demo'), {}));
 * ```
 */
export function lowerBigIntSIMD(fn: ModuleGraph, opts: CompilerOpts = {}): Rewrite {
  return lowerSIMD(fn, opts, (type) => types.BigIntType.has(types.ScalarOf(type)));
}

// Remove no-op casts so single-use analysis sees the real producer.
/**
 * Lowers 8-bit and 16-bit integer operations through 32-bit operations.
 *
 * @param fn - Function graph whose nodes may be lowered.
 * @param _opts - Compiler options. {@link CompilerOpts}
 * @returns Rewrite callback for `TreeDAG.rewrite`.
 * @example
 * ```js
 * import { Module } from '@awasm/compiler/module.js';
 * import { ModuleGraph } from '@awasm/compiler/codegen.js';
 * import { lowerSmallInt } from '@awasm/compiler/rewrites.js';
 *
 * lowerSmallInt(new ModuleGraph('demo', {}, new Module('demo'), {}));
 * ```
 */
export function lowerSmallInt(fn: ModuleGraph, _opts: CompilerOpts = {}): Rewrite {
  const isSmall = (t: TypeName) => types.SmallIntType.has(t) && types.ScalarType.has(t);
  const info = (t: TypeName) => {
    const width = t.endsWith('8') ? 8 : 16;
    const signed = t.startsWith('i');
    const mask = width === 8 ? 0xff : 0xffff;
    const base = (signed ? 'i32' : 'u32') as TypeName;
    return { width, signed, mask, base };
  };
  const signExtend = (v: FnOp, width: number) => {
    const shift = fn.types.i32.const(32 - width);
    const shl = fn.op('i32', 'shl', [v, shift]);
    return fn.op('i32', 'shr', [shl, shift]);
  };
  const zeroExtend = (v: FnOp, mask: number) => {
    return fn.op('u32', 'and', [v, fn.types.u32.const(mask)]);
  };
  const constNum = (idx: string) => {
    const node = fn.ops.get(idx);
    return isOp(node, 'const') ? Number(node.opts.value) : undefined;
  };
  const canDropSourceNorm = (idx: string) => {
    const node = fn.ops.get(idx);
    if (!isOp(node)) return false;
    if (isOp(node, 'arg', 'nodeOutput')) return true;
    const ret = types.nodeRetType(fn, fn.byIdx(idx));
    return !isSmall(ret) && !types.SIMDType.has(ret);
  };
  const normalizedSource = (v: FnOp): { value: FnOp; width: number } | undefined => {
    const node = fn.ops.get(v.idx);
    if (isOp(node, 'and') && node.args.length === 2) {
      for (let i = 0; i < node.args.length; i++) {
        const mask = constNum(node.args[i]);
        if (mask !== 0xff && mask !== 0xffff) continue;
        const value = node.args.find((_arg, j) => j !== i);
        if (value && canDropSourceNorm(value))
          return { value: fn.byIdx(value), width: mask === 0xff ? 8 : 16 };
      }
    }
    if (!isOp(node, 'shr')) return;
    const right = constNum(node.args[1]);
    if (right !== 16 && right !== 24) return;
    const src = fn.ops.get(node.args[0]);
    if (!isOp(src, 'shl') || constNum(src.args[1]) !== right) return;
    if (!canDropSourceNorm(src.args[0])) return;
    return { value: fn.byIdx(src.args[0]), width: 32 - right };
  };
  const normalize = (t: TypeName, v: FnOp) => {
    const { signed, width, mask } = info(t);
    const src = normalizedSource(v);
    // Narrowing observes only low target bits; keep small producers visible for later lowering.
    if (src && width <= src.width) v = src.value;
    if (signed) return signExtend(v, width);
    return zeroExtend(v, mask);
  };
  const castFromSmall = (fromType: TypeName, v: FnOp) => normalize(fromType, v);
  return (node, args) => {
    if (node.kind === 'function') {
      let changed = false;
      const inputs = node.inputs.map((t: TypeName) => {
        if (!isSmall(t)) return t;
        changed = true;
        return info(t).base;
      }) as TypeName[];
      if (changed) node.inputs = inputs;
      return;
    }
    if (node.kind !== 'op') return;
    if (node.op === 'smallCast') {
      const fromType = node.opts.from as TypeName | undefined;
      if (!fromType) throw new Error('smallCast: missing from type');
      if (types.SIMDType.has(fromType) || types.SIMDType.has(node.type))
        throw new Error('smallCast: SIMD not supported');
      if (fromType === node.type) return args[0];
      const toType = node.type;
      const fromSmall = isSmall(fromType);
      const toSmall = isSmall(toType);
      const fromSigned = fromType.startsWith('i');
      const toSigned = toType.startsWith('i');
      const toBase = (toSigned ? 'i32' : 'u32') as TypeName;
      const fromBase = (fromSigned ? 'i32' : 'u32') as TypeName;
      if (fromSmall && toSmall && info(toType).width <= info(fromType).width) {
        // Target normalization only reads low target bits; source normalization would be discarded.
        return normalize(toType, args[0]);
      }
      const asI32 = () => {
        if (fromType === 'i32' || fromType === 'u32') return args[0];
        if (fromType === 'i64' || fromType === 'u64') return fn.op(fromBase, 'wrap_i64', [args[0]]);
        if (fromType === 'f32' || fromType === 'f64') {
          const sign = toSigned ? '_s' : '_u';
          return fn.op(toBase, `trunc_${fromType}${sign}`, [args[0]]);
        }
        if (fromSmall) return castFromSmall(fromType, args[0]);
        throw new Error(`smallCast: unsupported from ${fromType}`);
      };
      if (toSmall) {
        const val = asI32();
        return normalize(toType, val);
      }
      if (toType === 'i32' || toType === 'u32') return asI32();
      if (toType === 'i64' || toType === 'u64') {
        const sign = fromSigned ? '_s' : '_u';
        return fn.op(toType, `extend_i32${sign}`, [asI32()]);
      }
      if (toType === 'f32' || toType === 'f64') {
        const sign = fromSigned ? '_s' : '_u';
        return fn.op(toType, `convert_i32${sign}`, [asI32()]);
      }
      throw new Error(`smallCast: unsupported to ${toType}`);
    }
    if (isOp(node, 'call')) {
      let changed = false;
      const outTypes = node.opts.outTypes.map((t: TypeName) => {
        if (!isSmall(t)) return t;
        changed = true;
        return info(t).base;
      }) as TypeName[];
      if (changed) node.opts.outTypes = outTypes;
    }
    if (!isSmall(node.type)) return;
    const { base, width, mask } = info(node.type);
    const norm = (v: FnOp) => normalize(node.type, v);
    if (isOp(node, 'const')) return norm(fn.op(base, 'const', [], { value: node.opts.value }));
    if (isOp(node, 'arg'))
      return norm(
        fn.op(base, 'arg', [], { type: base, pos: node.opts.pos, scope: node.opts.scope })
      );
    if (isOp(node, 'nodeOutput')) {
      const out = fn.op(base, 'nodeOutput', [args[0]], node.opts);
      const src = fn.ops.get(args[0].idx);
      // Imported JS callbacks can return out-of-range numbers; keep the declared small domain.
      if (isOp(src, 'call') && src.opts.isImport) return norm(out);
      return out;
    }
    if (isOp(node, 'load', 'store')) {
      return fn.op(base, node.op, args, { ...node.opts, size: node.opts.size ?? width });
    }
    if (isOp(node, 'pattern')) {
      const pattern = node.opts.pattern as number[] | undefined;
      const size = width / 8;
      if (!pattern || pattern.length !== size) throw new Error('pattern: wrong length');
      const U = fn.types.u32;
      let acc = U.const(0);
      for (let outByte = 0; outByte < size; outByte++) {
        const pat = pattern[outByte];
        const argIdx = Math.floor(pat / size);
        const byteIdx = pat % size;
        const arg = args[argIdx];
        if (!arg) throw new Error('pattern: missing arg');
        const src = zeroExtend(arg, mask);
        const byte = byteIdx
          ? U.and(U.shr(src, byteIdx * 8), U.const(0xff))
          : U.and(src, U.const(0xff));
        const part = outByte ? U.shl(byte, outByte * 8) : byte;
        acc = outByte ? U.or(acc, part) : part;
      }
      return norm(acc);
    }
    if (isOp(node, 'swapEndianness')) {
      if (width === 8) return norm(args[0]);
      const U = fn.types.u32;
      const a = zeroExtend(args[0], mask);
      const lo = U.and(a, U.const(0xff));
      const hi = U.and(U.shr(a, 8), U.const(0xff));
      return norm(U.or(U.shl(lo, 8), hi));
    }
    if (isOp(node, 'clz', 'ctz', 'popcnt')) {
      const U = fn.types.u32;
      const a = zeroExtend(args[0], mask);
      if (node.op === 'clz') return norm(U.sub(U.clz(a), U.const(32 - width)));
      if (node.op === 'popcnt') return norm(U.popcnt(a));
      const cnt = U.ctz(a);
      const limit = U.const(width);
      return norm(U.select(U.gt(cnt, limit), limit, cnt));
    }
    if (isOp(node, 'shl', 'shr')) {
      // WASM masks shift counts by lane width; keep JS/runtime aligned for small ints.
      const shift = fn.op('i32', 'and', [args[1], fn.types.i32.const(width - 1)]);
      return norm(fn.op(base, node.op, [args[0], shift], node.opts));
    }
    if (isOp(node, 'rotr', 'rotl')) {
      // Rotate within the lane width instead of 32-bit rotate.
      const shift = fn.op('i32', 'and', [args[1], fn.types.i32.const(width - 1)]);
      const inv = fn.op('i32', 'sub', [fn.types.i32.const(width), shift]);
      const U = fn.types.u32;
      const val = zeroExtend(args[0], mask);
      const [lo, hi] =
        node.op === 'rotr'
          ? [U.shr(val, shift), U.shl(val, inv)]
          : [U.shl(val, shift), U.shr(val, inv)];
      return norm(U.or(lo, hi));
    }
    if (types.opsCompare.has(node.op)) return fn.op(base, node.op, args, node.opts);
    if (isOp(node, 'cast')) return norm(args[0]);
    return norm(fn.op(base, node.op, args, node.opts));
  };
}

function addWeak(fn: ModuleGraph, oldIdx: NodeIdx, newIdx: NodeIdx) {
  const weak = fn.ops.usedWeak.get(oldIdx);
  if (weak) {
    for (const w of weak) {
      const wn = utils.deepClone(fn.ops.get(w));
      const newWeak = fn.ops.weak(newIdx);
      if (wn.opts.weak && !wn.opts.weak.includes(newWeak)) {
        wn.opts.weak = wn.opts.weak.concat(newWeak);
        fn.ops.set(w, wn);
      }
    }
  }
}

/**
 * Lower virtual SIMD types based on multiple native elements (u32x8 (virtual) over 2xu32x4 (native))
 */
/**
 * Lowers virtual SIMD pair values to native SIMD chunks.
 *
 * @param fn - Function graph whose virtual SIMD nodes may be lowered.
 * @param _opts - Compiler options. {@link CompilerOpts}
 * @returns Rewrite callback for `TreeDAG.rewrite`.
 * @example
 * ```js
 * import { Module } from '@awasm/compiler/module.js';
 * import { ModuleGraph } from '@awasm/compiler/codegen.js';
 * import { lowerVirtualSIMDPairs } from '@awasm/compiler/rewrites.js';
 *
 * lowerVirtualSIMDPairs(new ModuleGraph('demo', {}, new Module('demo'), {}));
 * ```
 */
export function lowerVirtualSIMDPairs(fn: ModuleGraph, _opts?: CompilerOpts): Rewrite {
  return (node, args, idx) => {
    const isPairType = (type: TypeName) =>
      (fn.types[type] as GetOpsFnOp<any>).pairCount !== undefined;
    const getNativeType = (type: TypeName) => {
      const t = fn.types[type] as any;
      return (t.pairNativeType as TypeName) || types.minSimdType(types.ScalarOf(type));
    };
    const { mapBlocks, skipNode, elemwiseVirtual, virt, prev } = loweringUtils(
      fn,
      node,
      args,
      idx,
      (t) => (t && isPairType(t) ? getNativeType(t) : undefined),
      (node) => node.kind === 'op' && node.op === 'virtual' && isPairType(node.type),
      (type, parts, opts) => fn.op(type, 'virtual', parts, opts)
    );
    const mb = mapBlocks();
    if (mb) return mb;
    if (skipNode() || !isOp(node)) return;
    const T = fn.types[node.type] as GetOpsFnOp<any>;
    const nativeType = getNativeType(node.type);
    const nativeT = fn.types[nativeType] as any;
    const lanesNative = types.lanesOf(nativeType);
    const lanes = types.lanesOf(node.type);
    const count = T.pairCount!;
    const typeAlign = utils.wasmAlign(types.sizeof(node.type));
    const getLane = (lane: number) => ({
      lane: lane % lanesNative,
      laneArg: Math.floor(lane / lanesNative),
    });
    if (node.op === 'load') {
      if (node.opts.lane !== undefined) {
        const src = as(fn.ops.get(node.opts.src), 'op');
        if (src.op !== 'virtual' || src.type !== node.type) throw new Error('wrong load/lane');
        const parts = src.args.slice();
        const { lane, laneArg } = getLane(node.opts.lane);
        const size = types.sizeof(nativeType);
        const op = fn.op(nativeType, 'load', [args[0]], {
          ...utils.deepClone(node.opts),
          src: parts[laneArg],
          lane: lanesNative === 1 ? undefined : lane,
          offset: lanesNative === 1 ? (node.opts.offset || 0) + laneArg * size : node.opts.offset,
          source: 'lowerVirtualSIMDPairs/lane',
        });
        addWeak(fn, idx, op.idx);
        parts[laneArg] = op.idx;
        return virt(
          node.type,
          parts.map((i) => fn.byIdx(i)),
          { ...src.opts }
        );
      } else {
        const parts = [];
        const size = types.sizeof(nativeType);
        for (let i = 0; i < count; i++) {
          const op = fn.op(nativeType, 'load', [args[0]], {
            ...utils.deepClone(node.opts),
            offset: (node.opts.offset || 0) + i * size,
            source: 'lowerVirtualSIMDPairs/lane',
          });
          parts.push(op);
        }
        for (const p of parts) addWeak(fn, idx, p.idx);
        return virt(node.type, parts);
      }
    } else if (node.op === 'store') {
      const align =
        node.opts.align !== undefined ? Math.min(node.opts.align, typeAlign) : undefined;
      if (node.opts.lane === undefined) {
        const parts = [];
        let strong = (node.opts.strong || []).slice();
        let weak = (node.opts.weak || []).slice();
        for (let i = 0; i < count; i++) {
          const size = types.sizeof(nativeType);
          const cur = fn.op(nativeType, 'store', [args[0], prev[1]![i]], {
            ...utils.deepClone(node.opts),
            weak,
            strong,
            offset: (node.opts.offset || 0) + i * size,
            align,
            isMut: true,
            source: 'lowerVirtualSIMDPairs',
          });
          parts.push(cur);
          strong = [cur.idx];
          weak = [];
        }
        return utils.last(parts);
      } else {
        const { lane, laneArg } = getLane(node.opts.lane);
        const size = types.sizeof(nativeType);
        return fn.op(nativeType, 'store', [args[0], prev[1]![laneArg]], {
          ...utils.deepClone(node.opts),
          align,
          lane: lanesNative === 1 ? undefined : lane,
          offset: lanesNative === 1 ? (node.opts.offset || 0) + laneArg * size : node.opts.offset,
          source: 'lowerVirtualSIMDPairs/lane',
        });
      }
    } else if (node.op === 'const') {
      const chunks = utils.chunkBytes(node.opts.value, types.sizeof(nativeType));
      if (chunks.length !== count) throw new Error('wrong const size');
      const ops = chunks.map((i) =>
        fn.op(nativeType, 'const', [], { value: i, source: 'lowerVirtualSIMDPairs/const' })
      );
      return virt(node.type, ops);
    } else if (types.opsShifts.has(node.op)) {
      const parts = prev[0]!.map((i) => fn.op(nativeType, node.op, [i, args[1]]));
      return virt(node.type, parts);
    } else if (node.op === 'splat') {
      const parts = [];
      for (let i = 0; i < count; i++) {
        parts.push(lanesNative === 1 ? args[0] : fn.op(nativeType, node.op, [args[0]]));
      }
      return virt(node.type, parts);
    } else if (node.op === 'replace_lane' || node.op === 'extract_lane') {
      const { lane, laneArg } = getLane(node.opts.lane);
      if (node.op === 'extract_lane') {
        if (lanesNative === 1) return prev[0]![laneArg];
        return nativeT.extractLane(prev[0]![laneArg], lane);
      }
      if (node.op === 'replace_lane') {
        const parts = Array.from(prev[0]!);
        parts[laneArg] =
          lanesNative === 1 ? args[1] : nativeT.replaceLane(parts[laneArg], lane, args[1]);
        return virt(node.type, parts);
      } else throw new Error('not implemented');
    } else if (node.op === 'shuffle') {
      // Default 16 bytes pattern for swapEndianness, todo: fix
      if (node.opts.pattern.length === 16) return elemwiseVirtual();
      const pattern = node.opts.pattern as number[];
      const laneSize = types.sizeof(types.ScalarOf(node.type));
      const typeSize = types.sizeof(node.type);
      if (pattern.length !== typeSize)
        throw new Error('lowerVirtualSIMDPairs/shuffle: wrong pattern length');
      if (!prev[0] || !prev[1])
        throw new Error('lowerVirtualSIMDPairs/shuffle: expected virtual args');
      const lanePattern = [];
      for (let outLane = 0; outLane < lanes; outLane++) {
        const pos = outLane * laneSize;
        const base = pattern[pos];
        if (!Number.isInteger(base) || base < 0 || base >= typeSize * 2 || base % laneSize)
          throw new Error(
            'lowerVirtualSIMDPairs/shuffle: only lane-aligned patterns are supported'
          );
        for (let i = 1; i < laneSize; i++) {
          if (pattern[pos + i] !== base + i)
            throw new Error(
              'lowerVirtualSIMDPairs/shuffle: only lane-aligned patterns are supported'
            );
        }
        lanePattern.push(base / laneSize);
      }
      const parts = [];
      for (let part = 0; part < count; part++) {
        let out = nativeT.const(0);
        for (let lane = 0; lane < lanesNative; lane++) {
          const srcLane = lanePattern[part * lanesNative + lane];
          const srcArg = srcLane >= lanes ? 1 : 0;
          const srcParts = prev[srcArg]!;
          const src = getLane(srcLane % lanes);
          const srcPart = srcParts[src.laneArg];
          const value = lanesNative === 1 ? srcPart : nativeT.extractLane(srcPart, src.lane);
          out = lanesNative === 1 ? value : nativeT.replaceLane(out, lane, value);
        }
        parts.push(out);
      }
      return virt(node.type, parts);
    } else if (node.op === 'to_i32_low' || node.op === 'to_i32_high') {
      const pattern = node.op === 'to_i32_low' ? [0, 2, 4, 6] : [1, 3, 5, 7];
      const parts = prev[0]!;
      if (!parts || parts.length !== 2) throw new Error('wrap_i64_*: expected 2 parts');
      const toT = fn.types[node.opts.type as TypeName] as GetOpsFnOp<any>;
      return toT.shuffleLanes(
        toT.fromN(nativeType, parts[0]),
        toT.fromN(nativeType, parts[1]),
        pattern
      );
    } else if (node.op === 'interleave' || node.op === 'deinterleave') {
      const pos = node.opts.pos as number;
      const t1 = prev.map((x) => x!).flat();
      let groups;
      if (node.op === 'interleave') {
        // t2 = utils.interleave(...utils.chunks(t1, t1.length / count))
        const t2 = utils.interleave(...utils.chunks(t1, t1.length / count));
        const x = nativeT.interleave(t2 as any); // FnOp[]
        // utils.interleave(...utils.deinterleave(x, inner.lanes).map((i) => utils.chunks(i, count)))
        groups = utils.interleave(
          ...utils.deinterleave(x, lanesNative).map((i: any[]) => utils.chunks(i, count))
        ) as FnOp[][];
      } else {
        const t2 = utils
          .interleave(
            ...utils.deinterleave(t1, count).map((i: any[]) => utils.chunks(i, lanesNative))
          )
          .flat(Infinity) as any[];
        const x = nativeT.deinterleave(t2);
        groups = utils.chunks(
          utils
            .deinterleave(x, count)
            .map((i: any[]) => utils.chunks(i, count * lanesNative))
            .flat(Infinity),
          count
        ) as FnOp[][];
      }
      const outs = groups.map((parts) => virt(node.type, parts));
      return outs[pos];
    } else {
      return elemwiseVirtual();
    }
  };
}
/**
 * Lowers scalar byte-pattern operations into backend-friendly operations.
 *
 * @param fn - Function graph whose pattern nodes may be lowered.
 * @param opts - Compiler options. {@link CompilerOpts}
 * @returns Rewrite callback for `TreeDAG.rewrite`.
 * @example
 * ```js
 * import { Module } from '@awasm/compiler/module.js';
 * import { ModuleGraph } from '@awasm/compiler/codegen.js';
 * import { lowerPattern } from '@awasm/compiler/rewrites.js';
 *
 * lowerPattern(new ModuleGraph('demo', {}, new Module('demo'), {}));
 * ```
 */
export function lowerPattern(fn: ModuleGraph, _opts: CompilerOpts = {}): Rewrite {
  function isswapEndianness(lst: number[]) {
    if (lst[0] !== lst.length - 1) return false;
    for (let i = 1; i < lst.length; i++) {
      if (lst[i] !== lst[i - 1] - 1) return false;
    }
    return true;
  }
  function isDirect(lst: number[]) {
    for (let i = 0; i < lst.length; i++) {
      if (lst[i] !== i) return false;
    }
    return true;
  }
  return (node, args, _idx) => {
    if (node.kind === 'op' && node.op === 'store') {
      const value = as(fn.ops.get(args[1].idx), 'op');
      if (value.op !== 'pattern') return;
      if (value.args.length !== 1) return;
      if (isswapEndianness(value.opts.pattern) && value.args.length === 1) {
        const n = utils.deepClone(node);
        n.args[1] = value.args[0];
        n.opts.swapEndianness = !n.opts.swapEndianness;
        return fn.byIdx(fn.ops.add(n));
      }
    }
    if (node.kind !== 'op' || node.op !== 'pattern') return;
    if (args.length !== 1) return;
    if (isDirect(node.opts.pattern) && args.length === 1) return args[0];
    if (args.length === 1) {
      const arg = as(fn.ops.get(args[0].idx), 'op');
      if (arg.op === 'load') {
        if (arg.type !== node.type) throw new Error('lowerPattern: type mismatch');
        if (isswapEndianness(node.opts.pattern)) {
          const n = utils.deepClone(arg);
          n.opts.swapEndianness = !n.opts.swapEndianness;
          const newIdx = fn.ops.add(n);
          addWeak(fn, args[0].idx, newIdx);
          return fn.byIdx(newIdx);
        }
        return;
      }
    }
    return;
  };
}
/**
 * Lower function arguments/outputs from u64/i64 into two u32/i32
 */
/**
 * Lowers imported and exported 64-bit function ABI values to 32-bit pairs.
 *
 * @param fn - Function graph whose call ABI nodes may be lowered.
 * @param _opts - Compiler options. {@link CompilerOpts}
 * @returns Rewrite callback for `TreeDAG.rewrite`.
 * @example
 * ```js
 * import { Module } from '@awasm/compiler/module.js';
 * import { ModuleGraph } from '@awasm/compiler/codegen.js';
 * import { lowerU64Arg } from '@awasm/compiler/rewrites.js';
 *
 * lowerU64Arg(new ModuleGraph('demo', {}, new Module('demo'), {}));
 * ```
 */
export function lowerU64Arg(fn: ModuleGraph, _opts: CompilerOpts = {}): Rewrite {
  type Remap = Record<number, number | number[]>;
  type FnRemap = {
    inputsRemap?: Remap;
    outputsRemap?: Remap;
    outputTypes?: TypeName[];
  };
  const normType = (inp: TypeName) => (inp === 'i64' ? 'i32' : 'u32');
  const isWide = (inp: TypeName) => inp === 'i64' || inp === 'u64';
  const remapTypes = (lst: TypeName[]) => {
    const newTypes: TypeName[] = [];
    const remap: Remap = {};
    let changed = false;
    for (let i = 0; i < lst.length; i++) {
      const inp = lst[i];
      if (isWide(inp)) {
        const t = normType(inp);
        newTypes.push(t, t);
        remap[i] = [newTypes.length - 2, newTypes.length - 1]; // low, high
        changed = true;
      } else {
        newTypes.push(inp);
        remap[i] = newTypes.length - 1;
      }
    }
    return { changed, newTypes, remap: changed ? remap : undefined };
  };
  const perFn: Record<string, FnRemap> = {};
  const remapped = new Set<object>();
  const callArgs: Record<string, (() => FnOp)[]> = {};
  let scanned = false;
  const ensureScanned = () => {
    if (scanned) return;
    scanned = true;
    for (const rootNode of fn.ops.root.nodes || []) {
      if (!rootNode || rootNode.kind !== 'function') continue;
      const { remap: inputsRemap } = remapTypes(rootNode.inputs);
      const outputTypes: TypeName[] = [];
      for (let i = 0; i < rootNode.outputs.length; i++) {
        outputTypes.push(types.nodeRetType(fn, fn.byIdx(rootNode.outputs[i])));
      }
      const { changed: outputsChanged, remap: outputsRemap } = remapTypes(outputTypes);
      perFn[rootNode.name] = {
        inputsRemap,
        outputsRemap: outputsChanged ? outputsRemap : undefined,
        outputTypes: outputsChanged ? outputTypes : undefined,
      };
    }
  };
  return (node, _args, idx) => {
    ensureScanned();
    if (node.kind === 'function') {
      if (remapped.has(node)) return;
      remapped.add(node);
      const { changed: inputsChanged, newTypes: newInputs } = remapTypes(node.inputs);
      // Fix outputs
      const newOutputs: NodeIdx[] = [];
      let outputsChanged = false;
      for (let i = 0; i < node.outputs.length; i++) {
        const out = node.outputs[i];
        const n = fn.ops.get(out);
        const retType = types.nodeRetType(fn, fn.byIdx(out));
        if (n.kind === 'op' && isWide(retType)) {
          fn.ops.scope(idx, () => {
            const T = fn.types[retType];
            const [l, h] = T.to(normType(retType), fn.byIdx(out));
            newOutputs.push(l.idx);
            newOutputs.push(h.idx);
          });
          outputsChanged = true;
        } else {
          newOutputs.push(out);
        }
      }
      if (inputsChanged) node.inputs = newInputs;
      if (outputsChanged) node.outputs = newOutputs;
      // TODO: this will cause moving node to different idx which will break scoping (?!)
      //if (inputsChanged || outputsChanged) return fn.byIdx(idx);
    }
    if (is(node, 'op')) {
      const fnNode = fn.getCurFn().node;
      if (node.op === 'arg') {
        if (node.opts.scope !== undefined || remapped.has(node)) return;
        const inputRemap = perFn[fnNode.name]?.inputsRemap;
        if (!inputRemap) return;
        const remap = inputRemap[node.opts.pos];
        if (remap === undefined) return;
        remapped.add(node);
        if (Array.isArray(remap)) {
          const args = remap.map((pos) => {
            const arg = fn.op(normType(node.type), 'arg', [], {
              type: normType(node.type),
              pos,
            });
            remapped.add(fn.ops.get(arg.idx));
            return arg;
          });
          const T = fn.types[node.type];
          return T.fromN(normType(node.type), args);
        } else {
          if (node.opts.pos === remap) return;
          node.opts.pos = remap;
          return fn.byIdx(idx);
        }
      } else if (node.op === 'nodeOutput') {
        if (node.opts.loweredU64Arg) return;
        if (remapped.has(node)) return;
        const t = callArgs[node.args[0]];
        if (!t) return;
        if (!t[node.opts.pos]) throw new Error('cannot find call arg');
        remapped.add(node);
        return t[node.opts.pos]();
      } else if (node.op === 'call') {
        if (remapped.has(node)) return;
        const importRemap = (): FnRemap | undefined => {
          if (!node.opts.isImport) return;
          const inputTypes = node.opts.inputTypes as TypeName[] | undefined;
          const outputTypes = node.opts.outputTypes as TypeName[] | undefined;
          const inputsRemap = inputTypes ? remapTypes(inputTypes).remap : undefined;
          const outputsRemap = outputTypes ? remapTypes(outputTypes).remap : undefined;
          if (!inputsRemap && !outputsRemap) return;
          return { inputsRemap, outputsRemap, outputTypes };
        };
        const remapInfo = perFn[node.opts.name] || importRemap();
        if (!remapInfo) return;
        const { inputsRemap, outputsRemap, outputTypes } = remapInfo;
        // Fix call args
        if (inputsRemap) {
          const newArgs = [];
          for (let i = 0; i < node.args.length; i++) {
            const map = inputsRemap[i];
            if (Array.isArray(map)) {
              const prevArg = node.args[i];
              const inputTypes = node.opts.inputTypes as TypeName[] | undefined;
              const prevType = inputTypes
                ? inputTypes[i]
                : types.nodeRetType(fn, fn.byIdx(prevArg));
              const T = fn.types[prevType];
              const newArg = T.to(normType(prevType), fn.byIdx(prevArg));
              newArgs.push(...newArg.map((i: any) => i.idx));
            } else {
              newArgs.push(node.args[i]);
            }
          }
          node.args = newArgs;
          node.opts.inputsCnt = newArgs.length;
        }
        // Fix call outputs
        if (outputsRemap) {
          const newOutTypes = [];
          const newCallArgs = [];
          for (let i = 0; i < node.opts.outTypes.length; i++) {
            const map = outputsRemap[i];
            const curType = outputTypes ? outputTypes[i] : node.opts.outTypes[i];
            if (Array.isArray(map)) {
              newOutTypes.push(normType(curType), normType(curType));
              // Create replacement nodes only when the old nodeOutput is rewritten; cleanup can
              // otherwise remove pre-created nodes before the original output is visited.
              newCallArgs.push(() => {
                const l = fn.op(normType(curType), 'nodeOutput', [fn.byIdx(idx)], {
                  pos: map[0],
                  loweredU64Arg: true,
                });
                const h = fn.op(normType(curType), 'nodeOutput', [fn.byIdx(idx)], {
                  pos: map[1],
                  loweredU64Arg: true,
                });
                const T = (fn.types as any)[curType];
                return T.fromN(normType(curType), [l, h]);
              });
            } else {
              // `map` is the post-split output position; the type still
              // comes from the original slot.
              const type = node.opts.outTypes[i];
              newOutTypes.push(type);
              newCallArgs.push(() =>
                fn.op(type, 'nodeOutput', [fn.byIdx(idx)], { pos: map, loweredU64Arg: true })
              );
            }
          }
          callArgs[idx] = newCallArgs;
          node.opts.outTypes = newOutTypes;
        }
        remapped.add(node);
        if (inputsRemap || outputsRemap) return fn.byIdx(idx);
      }
    }
    return;
  };
}
/**
 * Implement operations not available in wasm (such as 'not')
 */
/**
 * Lowers compiler IR nodes to native Wasm instruction shapes.
 *
 * @param fn - Function graph whose nodes may be lowered.
 * @param _opts - Compiler options. {@link CompilerOpts}
 * @returns Rewrite callback for `TreeDAG.rewrite`.
 * @example
 * ```js
 * import { Module } from '@awasm/compiler/module.js';
 * import { ModuleGraph } from '@awasm/compiler/codegen.js';
 * import { lowerWasm } from '@awasm/compiler/rewrites.js';
 *
 * lowerWasm(new ModuleGraph('demo', {}, new Module('demo'), {}));
 * ```
 */
export function lowerWasm(fn: ModuleGraph, _opts: CompilerOpts = {}): Rewrite {
  // Handle weirdness inside wasm op encoding
  return (node, args, idx) => {
    if (node.kind !== 'op') return;
    const T = fn.types[node.type] as GetOpsFnOp<any>;
    const size = types.sizeof(node.type);
    const lanes = types.lanesOf(node.type);
    if (types.SIMDType.has(node.type)) {
      if (node.op === 'splat' && size === 16) {
        const laneBits = (size / lanes) * 8;
        const srcIdx = args[0].idx;
        const src = fn.ops.get(srcIdx);
        if (
          isOp(src, 'load') &&
          !types.SIMDType.has(src.type) &&
          src.opts.lane === undefined &&
          !src.opts.swapEndianness &&
          !src.opts.splatLoad
        ) {
          const loadBits = src.opts.size ?? types.sizeof(src.type) * 8;
          if (loadBits === laneBits) {
            const users = fn.ops.getUsedBy().get(srcIdx);
            const parent = fn.ops.get(utils.Path.parent(srcIdx).parent);
            const isPinned =
              is(parent, 'function', 'block', 'loop') && parent.outputs.includes(srcIdx);
            if (!isPinned && users && users.size === 1 && users.has(idx)) {
              // Fuse single-use scalar load + splat in place so any weak memory-ordering
              // edges from subsequent stores remain attached to the fused load node.
              const opts: Record<string, any> = { ...src.opts, splatLoad: laneBits };
              delete opts.size;
              fn.ops.set(srcIdx, { ...src, type: node.type, opts });
              return fn.byIdx(srcIdx);
            }
          }
        }
      }
      if (['rotr', 'rotl'].includes(node.op)) {
        const { i32 } = fn.types;
        const [valArg, shiftArg] = args;
        const bitWidth = (size / lanes) * 8;
        const shiftNode = fn.ops.get(shiftArg.idx);
        if (
          shiftNode.kind !== 'op' ||
          (shiftNode.type !== 'i32' && shiftNode.type !== 'u32') ||
          shiftNode.op !== 'const'
        ) {
          // throw new Error('wrong shift node');
          const MASK = bitWidth - 1;
          const s = i32.and(shiftArg, i32.const(MASK));
          // s2 = (-s) & MASK  // == (bitWidth - s) & MASK, avoids special-casing
          const s2 = i32.and(i32.sub(i32.const(0), s), i32.const(MASK));
          const uType = node.type.replace('i', 'u') as any;
          if (node.op === 'rotl') {
            const shr_u = fn.op(uType, 'shr', [valArg, s2]);
            return T.or(T.shl(valArg, s), shr_u);
          } else {
            // rotr
            const shr_u = fn.op(uType, 'shr', [valArg, s]);
            return T.or(T.shl(valArg, s2), shr_u);
          }
        }
        let shift = shiftNode.opts.value;
        if (node.op === 'rotr') shift = bitWidth - shift;
        const MASK = bitWidth - 1;
        shift &= MASK;
        if (!shift) return valArg;
        if (shift % 8 === 0 && (bitWidth === 32 || bitWidth === 64)) {
          const w = bitWidth / 8;
          const rot = shift / 8;
          const pattern = Array.from({ length: 16 }, (_, i) => {
            const base = i - (i % w);
            return base + ((i - base - rot + w) % w);
          });
          return fn.op(node.type, 'shuffle', [valArg, valArg], { pattern });
        }
        // rotation always uses unsigned variant even for signed types
        const shr_u = fn.op(node.type.replace('i', 'u') as any, 'shr', [
          valArg,
          i32.const(bitWidth - shift),
        ]);
        return T.or(T.shl(valArg, shift), shr_u);
      }
      if (
        ['ctz', 'clz', 'div', 'rem', 'copysign'].includes(node.op) ||
        (node.op === 'popcnt' && node.type !== 'i8x16' && node.type !== 'u8x16') ||
        (node.op === 'mul' && (node.type === 'i8x16' || node.type === 'u8x16'))
      ) {
        const laneType = types.ScalarOf(node.type);
        const lanes: number = types.lanesOf(node.type);
        const res: FnOp[] = [];
        for (let i = 0; i < lanes; i++) {
          const laneArgs = args.map((arg) => T.extractLane(arg, i));
          res.push(fn.op(laneType, node.op, laneArgs));
        }
        let v = T.splat(res[0]);
        for (let i = 1; i < lanes; i++) v = T.replaceLane(v, i, res[i]);
        return v;
      }
      // No unsigned comparisons in wasm :(
      if (node.type === 'u64x2' && ['lt', 'gt', 'le', 'ge'].includes(node.op)) {
        const { i64x2 } = fn.types;
        const S = T.const(U64_SIGN_N);
        return i64x2[node.op as 'lt' | 'gt' | 'le' | 'ge'](T.xor(args[0], S), T.xor(args[1], S));
      }
    }
    if (node.op === 'not' && ['i32', 'u32', 'i64', 'u64'].includes(node.type)) {
      return T.xor(args[0], T.const(types.getMask(node.type)));
    }
    if (
      node.op === 'neg' &&
      types.IntType.has(node.type) &&
      types.SignedType.has(node.type) &&
      !types.SIMDType.has(node.type)
    )
      return T.sub(T.const(0), args[0]);
    if (node.op === 'andnot' && !types.SIMDType.has(node.type))
      return T.and(args[0], T.not(args[1]));
    if (node.op === 'abs' && types.IntType.has(node.type) && !types.SIMDType.has(node.type))
      return T.select(T.ge(args[0], T.const(0)), args[0], T.neg(args[0]));
    if (node.op === 'eqz' && (types.FloatType.has(node.type) || types.SIMDType.has(node.type)))
      return T.eq(args[0], T.const(0));
    if (types.FloatType.has(node.type) && node.op === 'isNaN') return T.ne(args[0], args[0]);
    if (node.op === 'rem' && types.FloatType.has(node.type)) {
      const [a, b] = args;
      const { f64 } = fn.types;
      const a64 = node.type === 'f32' ? fn.op('f64', 'promote_f32', [a]) : a;
      const b64 = node.type === 'f32' ? fn.op('f64', 'promote_f32', [b]) : b;
      const q = f64.trunc(f64.div(a64, b64));
      const r64 = f64.sub(a64, fn.op('f64', 'mul', [q, b64]));
      const inf = f64.const(Infinity);
      const bInf = f64.eq(f64.abs(b64), inf);
      const aInf = f64.eq(f64.abs(a64), inf);
      const res64 = f64.select(bInf, f64.select(aInf, f64.const(NaN), a64), r64);
      return node.type === 'f32' ? fn.op('f32', 'demote_f64', [res64]) : res64;
    }
    if (
      types.IntType.has(node.type) &&
      ['min', 'max'].includes(node.op) &&
      (!types.SIMDType.has(node.type) || types.Width64.has(node.type))
    ) {
      return args.reduce((a, b) => T.select(T[node.op === 'min' ? 'le' : 'ge'](a, b), a, b));
    }
    return;
  };
}

/**
 * Implement generic 'shuffle'-like pattern on scalars.  Mostly quick hack for runtime typeMod.
 */
/**
 * Lowers remaining byte-pattern operations for the JavaScript backend.
 *
 * @param fn - Function graph whose pattern nodes may be lowered.
 * @param _opts - Compiler options. {@link CompilerOpts}
 * @returns Rewrite callback for `TreeDAG.rewrite`.
 * @example
 * ```js
 * import { Module } from '@awasm/compiler/module.js';
 * import { ModuleGraph } from '@awasm/compiler/codegen.js';
 * import { lowerPatternJS } from '@awasm/compiler/rewrites.js';
 *
 * lowerPatternJS(new ModuleGraph('demo', {}, new Module('demo'), {}));
 * ```
 */
export function lowerPatternJS(fn: ModuleGraph, _opts: CompilerOpts = {}): Rewrite {
  return (node, args, _idx) => {
    if (node.kind !== 'op') return;
    if (node.op !== 'pattern') return;
    const uType = types.Width64.has(node.type) ? 'u64' : 'u32';
    const iType = types.Width64.has(node.type) ? 'i64' : 'i32';
    const U = fn.types[uType];
    const T = fn.types[node.type];
    const pattern = node.opts.pattern as number[];
    const size = types.sizeof(node.type);
    if (!pattern || pattern.length !== size) throw new Error('pattern: wrong length');
    const values = args.map((arg) => {
      if (types.FloatType.has(node.type))
        return U.fromN(iType, fn.op(iType, `reinterpret_${node.type}`, [arg]));
      if (node.type !== uType) return U.fromN(node.type, arg);
      return arg;
    });
    let acc = U.const(0);
    for (let outByte = 0; outByte < size; outByte++) {
      const pat = pattern[outByte];
      if (!Number.isInteger(pat) || pat < 0 || pat >= args.length * size)
        throw new Error(`pattern: wrong index ${pat}`);
      const value = values[Math.floor(pat / size)];
      const byteIdx = pat % size;
      let b = U.and(U.shr(value, byteIdx * 8), U.const(0xff));
      if (outByte) b = U.shl(b, outByte * 8);
      acc = outByte ? U.or(acc, b) : b;
    }
    if (types.FloatType.has(node.type))
      return fn.op(node.type, `reinterpret_${iType}`, [U.toN(iType, acc)]);
    else if (node.type !== uType) return T.fromN(uType, acc);
    return acc;
  };
}
