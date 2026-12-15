import * as P from 'micro-packed';
import * as js from './js.ts';
import { allocateMemSpec, memOps, memoryProxy } from './memory.ts';
import { Module, array, type Flags, type Scope } from './module.ts';
import * as rewrites from './rewrites.ts';
import type { TypeName } from './types.ts';
import * as types from './types.ts';
import * as utils from './utils.ts';
import * as values from './values.ts';
import * as wasm from './wasm.ts';
import * as workers from './workers.ts';

const _0n = /* @__PURE__ */ BigInt(0);

// Main idea: instead of creating AST from parsing strings (what is real compilers do),
// we just create tree using some DSL-like structure

/** Dotted path token for a node inside a compiler graph. */
export type NodeIdx = string;
type Opts = Record<string, any>;
type Memory = Record<string, ReturnType<typeof allocateMemSpec>>;

/** Concrete payloads stored for every compiler graph node kind. */
export type NodeMap = {
  /** Typed operation node. */
  op: {
    op: string;
    type: TypeName;
    args: NodeIdx[];
    opts: Opts;
    fact?: values.Fact;
    /** Logical integer width before this operation was split into smaller words. */
    wide?: number;
  };
  /** Root module node. */
  module: { name: string; opts: Opts; memory: Memory; nodes: Node[] };
  /** Function body node. */
  function: {
    name: string;
    inputs: TypeName[];
    outputs: NodeIdx[];
    nodes: Node[];
    opts: Opts;
    memOps: Record<string, { write?: NodeIdx; reads: NodeIdx[] }>;
    embedPos: number;
    embedFns: Record<string, any>;
  };
  /** Structured block node. */
  block: {
    name?: string;
    args: NodeIdx[];
    outputs: NodeIdx[];
    opts: Opts;
    shape: any;
    nodes: Node[];
  };
  /** Structured loop node. */
  loop: {
    name?: string;
    args: NodeIdx[];
    outputs: NodeIdx[];
    opts: Opts;
    shape: any;
    nodes: Node[];
  };
};

/** Discriminated union of all compiler graph nodes. */
export type Node = { [K in keyof NodeMap]: { kind: K } & NodeMap[K] }[keyof NodeMap];
/** Compiler graph node narrowed by node kind. */
export type NodeOf<K extends keyof NodeMap> = Extract<Node, { kind: K }>;
type K = keyof NodeMap;
/**
 * Narrows a compiler graph node to one of the requested kinds.
 *
 * @param n - Node to inspect.
 * @param ks - Allowed node kinds.
 * @returns The same node narrowed to the requested kind union.
 * @throws If the node kind is not allowed. {@link Error}
 * @example
 * ```js
 * as({ kind: 'op', op: 'const', type: 'u32', args: [], opts: {} }, 'op');
 * ```
 */
export function as<Ks extends readonly K[]>(n: Node, ...ks: Ks): NodeOf<Ks[number]>;
export function as(n: Node, ...ks: K[]) {
  if (!P.utils.isPlainObject(n)) throw new TypeError(`"n" expected node, got type=${typeof n}`);
  for (const k of ks)
    if (typeof k !== 'string') throw new TypeError(`"ks" expected string, got type=${typeof k}`);
  if (!ks.includes(n.kind as K)) throw new Error(`expected ${ks.join('|')}, got ${n.kind}`);
  return n; // typed via the generic overload
}
/**
 * Checks whether a compiler graph node has one of the requested kinds.
 *
 * @param n - Node to inspect.
 * @param ks - Allowed node kinds.
 * @returns `true` when the node kind matches.
 * @example
 * ```js
 * is({ kind: 'module', name: 'm', opts: {}, memory: {}, nodes: [] }, 'module');
 * ```
 */
export const is = <Ks extends readonly K[]>(n: Node, ...ks: Ks): n is NodeOf<Ks[number]> => {
  if (!P.utils.isPlainObject(n)) throw new TypeError(`"n" expected node, got type=${typeof n}`);
  return ks.includes(n.kind as K);
};
/**
 * Checks whether a node is an operation, optionally restricted to operation names.
 *
 * @param n - Node to inspect.
 * @param ops - Optional allowed operation names.
 * @returns `true` when the node is a matching operation node.
 * @example
 * ```js
 * isOp({ kind: 'op', op: 'const', type: 'u32', args: [], opts: {} }, 'const');
 * ```
 */
export function isOp<const O extends readonly string[], N extends { kind: Node['kind'] }>(
  n: N,
  ...ops: O
): n is N & NodeOf<'op'> & { op: O[number] } {
  // runtime check
  if (!P.utils.isPlainObject(n)) throw new TypeError(`"n" expected node, got type=${typeof n}`);
  if ((n as any).kind !== 'op') return false;
  return ops.length === 0 ? true : (ops as readonly string[]).includes((n as any).op);
}
/**
 * Symbolic compiler value handle.
 *
 * `toString()` returns JSON so handles can be used as dynamic property keys in memory proxies.
 *
 * @param idx - Compiler graph node path.
 * @example
 * ```js
 * new FnOp('0').toString();
 * ```
 */
export class FnOp {
  idx: NodeIdx;
  constructor(idx: NodeIdx) {
    if (typeof idx !== 'string')
      throw new TypeError(`"idx" expected string, got type=${typeof idx}`);
    this.idx = idx;
  }
  toString(): string {
    return JSON.stringify({ idx: this.idx });
  }
}

const optKeyValue = (value: any): string | undefined => {
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return `string:${value}`;
  if (typeof value === 'number') return `number:${value}`;
  if (typeof value === 'boolean') return `boolean:${value}`;
  if (typeof value === 'bigint') return `bigint:${value.toString()}`;
  if (Array.isArray(value)) {
    const vals = [];
    for (const item of value) {
      const key = optKeyValue(item);
      if (key === undefined) return;
      vals.push(key);
    }
    return `array:${vals.join(',')}`;
  }
  return;
};
const optsKey = (opts: Opts): string | undefined => {
  const parts = [];
  for (const key of Object.keys(opts).sort()) {
    const value = optKeyValue(opts[key]);
    if (value === undefined) return;
    parts.push(`${key}=${value}`);
  }
  return parts.join('|');
};
const constructionOpKey = (
  type: TypeName,
  op: string,
  args: NodeIdx[],
  opts: Opts
): string | undefined => {
  const pure = rewrites.pureOpKey(type, op, args, opts);
  if (pure !== undefined) return `pure|${pure}`;
  if (op !== 'load') return;
  const optsRaw = optsKey(opts);
  if (optsRaw === undefined) return;
  return `memory|${type}|${op}|${args.join('|')}|${optsRaw}`;
};
const emptyObject = (opts: Opts) => {
  for (const _ in opts) return false;
  return true;
};
const cacheableConstructionKey = (op: string, opts: Opts) =>
  op !== 'load' && (op === 'const' || emptyObject(opts));
/** Compiler options controlling rewrites and code generation flavors. */
export type CompilerOpts = Flags & {
  /** Debug generated memory accesses against their allocated segments. */
  checkBounds?: boolean;
  lowerU64?: boolean;
  lowerSIMD?: boolean;
  lowerSmallInt?: boolean;
  rawWasmInstr?: boolean;
  optimize?: boolean;
  opt_i32xi32?: boolean;
  optExtMul?: boolean;
  patternMemoryEndianess?: boolean;
  lowerU64Arg?: boolean;
  lowerPattern?: boolean;
  lowerPatternJS?: boolean;
  lowerWasm?: boolean;
  cseOps?: boolean; // Rewrite CSE; set false for graph-shape reducers/bench baselines.
  icseOps?: boolean; // Pressure-gated inverse CSE for tee-less generated code.
  motionOps?: boolean; // Pure-op code motion across block/loop scopes; set false for baselines.
  optBlockState?: boolean; // Block-state passthrough; backend defaults may retain saved state.
  deterministicNaN?: boolean; // Canonicalize NaNs produced by floating-point instructions.

  // wasm low level (both js and wasm)
  wasmBlockType?: boolean;
  wasmTee?: boolean;

  freeze?: boolean; // Object.freeze on module stuff
  reuseModule?: boolean; // Cache module at instantiation for re-use
  importMemory?: boolean;
  noMaximumLimit?: boolean;
  wasmAsHex?: boolean; // Use hex template literal instead of base64+atob for embedded wasm
  // JS only (emitter)
  jsOpsPerFn?: number;
  jsArgPerFn?: number;
  jsOutPerFn?: number;
  jsStateArray?: boolean;
  jsOutObject?: boolean;

  // batch selectors
  useThreads?: boolean;
  useSIMD?: boolean;

  // Threads
  threadLimit?: number;
  customWorkerCode?: string;
  customWorkerCodeInit?: string;
  // Analysis hook for finding repeated final-op sequences across generated modules.
  opNgrams?: OpNgramReport;
  opNgramLabel?: string;
  opNgramExamples?: number;
};
export type OpNgramHit = {
  id: string;
  module: string;
  label: string;
  name: string;
  at: number;
  context: string[];
};
export type OpNgramReport = {
  ops: Record<string, number>;
  ngrams: Record<string, number>;
  functions: { module: string; label: string; name: string; ops: number }[];
  examples?: Record<string, OpNgramHit[]>;
};
/** Lowered backend inputs produced from a high-level module. */
export type LoweredModule = {
  /** Wasm module representation ready for binary encoding or JS lowering. */
  wasmMod: wasm.WasmModule;
  /** Allocated memory layout keyed by module memory segment name. */
  memory: Record<string, any>;
  /** Embedded import values that generated wrappers provide automatically. */
  importEmbed: js.ImportEmbed;
};

const DefaultOpts: CompilerOpts = {
  freeze: true,
  optimize: true,
  lowerSmallInt: true,
  lowerPattern: true,
  cseOps: true,
  motionOps: true,
  optBlockState: true,
  wasmBlockType: true,
  wasmTee: true,
  optExtMul: true,
  deterministicNaN: true,
};
const DefaultOptsJS: CompilerOpts = {
  lowerU64: true,
  lowerSIMD: true,
  patternMemoryEndianess: true,
  wasmTee: false, // useless for js
  icseOps: true,
  opt_i32xi32: true,
};

const DefaultOptsWASM: CompilerOpts = {
  lowerWasm: true,
  useSIMD: true,
  // Void blocks with coalesced mutable state locals and tail-backedge hoisting eliminate
  // multi-value block/loop push-pop shuttling and extra type signatures.
  wasmBlockType: false,
  // Saved block state combines with scalar64 reducer trees into the faster Wasm shape; JS keeps
  // passthrough through DefaultOpts, and callers can still explicitly select either lowering.
  optBlockState: false,
  // Flags
  nativeSIMD: true,
  native64bit: true,
};

/** Nested state shape carried through graph control-flow helpers. */
export type StateShape = FnOp | StateShape[] | { [k: string]: StateShape };
const FnOpShape = /* @__PURE__ */ utils.Shape<FnOp>((x): x is FnOp => x instanceof FnOp);
type NDOp = utils.ND<FnOp>;

function genScope(
  mg: ModuleGraph,
  m: Module<any, any>,
  opts: CompilerOpts
): Scope<any, any> & { rawFn: ModuleGraph } {
  const mgNode = as(mg.ops.root, 'module');
  const memory = mgNode.memory;
  function allMemLinks() {
    const strong = [];
    const weak = [];
    const fnRoot = mg.getCurFn().node;
    for (const k in memory) {
      if (!fnRoot.memOps[k]) fnRoot.memOps[k] = { reads: [] };
      const m = fnRoot.memOps[k];
      if (m.write !== undefined) strong.push(m.write);
      weak.push(...m.reads.map((i) => mg.ops.weak(i)));
    }
    return { strong, weak };
  }
  function injectAllMem(op: FnOp) {
    const fnRoot = mg.getCurFn().node;
    for (const k in memory) {
      const m = fnRoot.memOps[k];
      m.write = op.idx;
      m.reads = [];
    }
  }
  const getType = (t: TypeName, lanes: number = 1) => {
    const type = types.SIMDType.has(t) || lanes === 1 ? t : `${t}x${lanes}`;
    return (mg.types as any)[type];
  };
  const flags: Flags = {
    nativeSIMD: opts.nativeSIMD,
    native64bit: opts.native64bit,
    threads: opts.useThreads,
  };
  const scope = {
    types: mg.types,
    getType,
    getTypeGeneric: getType,
    flags,
    memory: {} as Record<string, any>,
    functions: {} as Record<string, any>,
    rawFn: mg,
    print(...args: (string | NDOp)[]) {
      const { u32 } = this.types;
      const convertRec = (x: NDOp): NDOp => {
        if (Array.isArray(x)) return x.map(convertRec) as any;
        x = x as FnOp;
        const as32 = u32.from(types.nodeRetType(mg, x), x);
        return as32.length == 1 ? as32[0] : as32;
      };
      args = args.map((i) => (typeof i === 'string' ? i : convertRec(i)));
      const varArgs = [];
      const runtimeArgs = [];
      for (const a of args) {
        if (typeof a === 'string') runtimeArgs.push({ type: 'string', a });
        else {
          const shape = FnOpShape.decode(a);
          const argsArg = [];
          for (let i = 0, j = varArgs.length; i < shape.flat.length; i++, j++)
            argsArg.push(`args[${j}]`);
          varArgs.push(...shape.flat);
          runtimeArgs.push(FnOpShape.encode(shape.shape, argsArg as any));
        }
      }
      const toExpr = (v: any): string => {
        if (Array.isArray(v)) return `[${v.map(toExpr).join(',')}]`;
        if (v && typeof v === 'object' && v.type === 'string') return JSON.stringify(v.a);
        if (typeof v === 'string') {
          // v is "args[NN]" (your encode path guarantees this)
          return `(${v}>>>0)`;
        }
        throw new Error('runtimeArgs: unsupported entry');
      };
      const exprList = runtimeArgs.map(toExpr).join(',');
      const cb = `(...args)=>console.log(${exprList})`;
      const fnNode = mg.getCurFn().node;
      const dbgFnName = `_debug_${fnNode.name}_${fnNode.embedPos++}`;
      fnNode.embedFns[dbgFnName] = {
        import: true,
        inputs: varArgs.map((_i) => 'i32'),
        outputs: [],
        cb,
      };
      const { weak, strong } = allMemLinks();
      const call = mg.op('i32', 'call', varArgs, {
        name: dbgFnName,
        weak,
        strong,
        outTypes: [],
        inputsCnt: varArgs.length,
        isMut: true,
      });
      injectAllMem(call);
    },
    namedBlock<State extends StateShape[]>(
      name: string | undefined,
      input: State,
      cb: (...args: State) => State,
      isLoop = false
    ): State {
      const { shape, flat } = FnOpShape.decode(input);
      const blockIdx = mg.ops.add({
        kind: isLoop ? 'loop' : 'block', // same structure, different behavior
        name,
        args: flat.map((i) => i.idx),
        // save shape here too? to check in br/brIf
        shape,
        nodes: [],
        outputs: [],
        opts: {},
      });
      const blockNode = as(mg.ops.get(blockIdx), 'block', 'loop');

      mg.ops.scope(blockIdx, () => {
        // create internal block variables
        const args = flat.map((i, j) => {
          const argType = types.nodeRetType(mg, i);
          return mg.op(argType, 'arg', [], { pos: j, scope: blockIdx });
        });
        blockNode.opts.argIds = args.map((i) => i.idx);
        const out = cb(...(FnOpShape.encode(shape, args || []) as any)) || [];
        if (!FnOpShape.validate(shape, out)) throw new Error('wrong output shape');
        blockNode.outputs = FnOpShape.decode(out).flat.map((i) => i.idx);
        mg.ops.set(blockIdx, { ...blockNode });
      });
      const root = mg.getCurFn().node;
      for (const k in root.memOps) {
        const ms = root.memOps[k];
        if (ms.write !== undefined && utils.Path.isParent(blockIdx, ms.write)) {
          ms.write = blockIdx;
        }
        for (let i = 0; i < ms.reads.length; i++) {
          if (utils.Path.isParent(blockIdx, ms.reads[i])) {
            ms.reads[i] = utils.Path.addFlagsFrom(blockIdx, ms.reads[i]);
          }
        }
      }
      // return outputs
      const res = [];
      for (let i = 0; i < blockNode.outputs!.length; i++) {
        const type = types.nodeRetType(mg, mg.byIdx(blockNode.outputs![i]));
        res.push(mg.op(type, 'nodeOutput', [mg.byIdx(blockIdx)], { pos: i }));
      }
      return FnOpShape.encode(shape, res);
    },
    block<State extends StateShape[]>(
      inputs: State,
      cb: (...args: State) => State,
      isLoop = false
    ): State {
      return this.namedBlock(undefined, inputs, cb, isLoop);
    },
    // Control flow
    brIf<State extends StateShape[]>(
      depth: string | number,
      cond: FnOp | undefined,
      ...outputs: State
    ) {
      const stackBlocks = mg.getStackBlocks();
      if (typeof depth === 'string') {
        for (let i = 0; i < stackBlocks.length; i++) {
          if (stackBlocks[i].node.name === depth) {
            depth = i;
            break;
          }
        }
        if (typeof depth === 'string') {
          throw new Error('cannot find block label');
        }
      }
      if (typeof depth === 'string') throw new Error('labels not implemented');
      // If we break outer block, we need return exact shape of outer block state
      const parent = stackBlocks[depth];
      if (!parent || parent.node.kind === 'function' || parent.node.kind === 'module')
        throw new Error(`br: no parent (depth=${depth})`);
      const { shape } = parent.node;
      if (!FnOpShape.validate(shape, outputs)) {
        throw new Error('wrong output shape for branch');
      }
      const args = FnOpShape.decode(outputs).flat;
      const { strong, weak } = allMemLinks();
      const res = mg.op('i32', cond ? 'br_if' : 'br', cond ? [...args, cond] : [...args], {
        depth,
        strong,
        weak,
      });
      injectAllMem(res);
      return res;
    },
    br<State extends StateShape[]>(depth: string | number, ...outputs: State) {
      return this.brIf(depth, undefined, ...outputs);
    },
    // high level loops
    continueIf(cond: FnOp | undefined, label: string | undefined, ...rest: FnOp[]) {
      return this.brIf(label ? `${label}.loop.body` : 0, cond, ...rest);
    },
    continue(label: string | undefined, ...rest: FnOp[]) {
      return this.continueIf(undefined, label, ...rest);
    },
    breakIf(cond: FnOp | undefined, label: string | undefined, ...rest: FnOp[]) {
      return this.brIf(label ? `${label}` : 2, cond, ...rest);
    },
    break(label: string | undefined, ...rest: FnOp[]) {
      return this.breakIf(undefined, label, ...rest);
    },
    // This is weirder, but easier to implement
    doWhile<State extends StateShape[]>(
      state: State,
      cond: (...s: State) => FnOp, // i32
      body: (...s: State) => State,
      label?: string
    ): State {
      // TODO: make breakIf/continueIf with doWhile too!
      return this.namedBlock(label, state, (...state) => {
        return this.namedBlock(
          label ? `${label}.loop` : undefined,
          state,
          (...st: State) => {
            const afterBody = body(...st) || [];
            const c = cond(...afterBody);
            this.brIf(0, c, ...afterBody); // continue current loop with updated state
            return afterBody; // Fallthrough: loop result is afterBody
          },
          /*isLoop=*/ true
        );
      });
    },
    forLoop<State extends StateShape[]>(
      state: State,
      cond: (...s: State) => FnOp, // i32
      inc: (...s: State) => State,
      body: (...s: State) => State,
      label?: string
    ): State {
      const i32 = this.types.i32;
      // Guard block carries the loop state and returns the final state.
      return this.namedBlock(label, state, (...state: State) => {
        // Loop block: check cond at the very top; if false -> break to guard.
        const c0 = cond(...state);
        this.brIf(0, i32.eqz(c0), ...state);
        return this.doWhile(
          state,
          cond, // cond is evaluated on the state *after* body+inc
          (...s: State) => {
            // guard block, so 'break 0' will do 'continue', 'break 1' will exit
            const afterBody = this.namedBlock(label ? `${label}.loop.body` : undefined, s, body);
            return inc(...afterBody);
          },
          label
        );
      });
    },
    // Same as doN, but does at least once
    doN1<State extends StateShape[]>(
      state: State,
      N: FnOp | number,
      body: (cnt: FnOp, ...s: State) => State,
      label?: string
    ): State {
      const { u32 } = this.types;
      if (typeof N === 'number') N = u32.const(N);
      if (mg.opts.checkBounds) {
        const root = mg.getCurFn().node;
        const memNames = new Set([
          ...Object.keys(as(mg.ops.root, 'module').memory),
          ...Object.keys(root.memOps),
        ]);
        const strong: string[] = [];
        const weak: string[] = [];
        for (const k of memNames) {
          if (!root.memOps[k]) root.memOps[k] = { reads: [] };
          const ms = root.memOps[k];
          if (ms.write !== undefined) strong.push(ms.write);
          for (const r of ms.reads) weak.push(mg.ops.weak(r));
        }
        const guard = mg.op('i32', 'checkBounds', [u32.eqz(N)], {
          name: 'doN1',
          strong,
          weak,
          isMut: true,
        });
        for (const k of memNames) {
          root.memOps[k].write = guard.idx;
          root.memOps[k].reads = [];
        }
      }
      const [_, ...res] = this.doWhile<[FnOp, ...State]>(
        [u32.const(0), ...state], // i = 0
        (i, ..._state) => u32.lt(i, N), // i<N
        (i, ...state) => [u32.add(i, u32.const(1)), ...body(i, ...state)] as [FnOp, ...State],
        label
      );
      return res;
    },
    doN<State extends StateShape[]>(
      state: State,
      N: FnOp | number,
      body: (cnt: FnOp, ...s: State) => State,
      label?: string
    ): State {
      const { u32 } = this.types;
      if (typeof N === 'number') N = u32.const(N);
      const [_, ...res] = this.forLoop<[FnOp, ...State]>(
        [u32.const(0), ...state], // i = 0
        (i, ..._state) => u32.lt(i, N), // i<N
        (i, ...state) => [u32.add(i, u32.const(1)), ...state] as [FnOp, ...State], // i++
        (i, ...state) => [i, ...(body(i, ...state) || [])] as [FnOp, ...State],
        label
      );
      return res;
    },
    ifElse<State extends StateShape[] = []>(
      cond: FnOp,
      state: State,
      ifBody: (...s: State) => State,
      elseBody?: (...s: State) => State
    ): State {
      const { i32 } = this.types;
      if (!elseBody) {
        return scope.block(state, (...s: State) => {
          scope.brIf(0, i32.eqz(cond), ...s);
          return ifBody(...s);
        });
      }
      return scope.block(state, (...s: State) => {
        s = scope.block(s, (...s: State) => {
          scope.brIf(0, i32.eqz(cond), ...s);
          const thenBody = ifBody(...s);
          scope.br(1, ...(thenBody || []));
          return thenBody;
        });
        // cond == 0 -> take ELSE (branch to current block with elseRes)
        return elseBody(...s);
      });
    },
  };
  for (const name in memory) {
    scope.memory[name] = memoryProxy(mg as any, name, memory[name].pre, memOps);
  }
  for (const name in m.functions) {
    scope.functions[name] = {
      call(...args: FnOp[]) {
        const curFn = m.functions[name];
        if (!curFn) throw new Error('unknown function: ' + name);
        const outTypes = types.normRetType(curFn.outputs);
        const declaredOutTypes =
          curFn.outputs === 'void'
            ? []
            : Array.isArray(curFn.outputs)
              ? curFn.outputs
              : [curFn.outputs];
        const nodeOutTypes = curFn.import && curFn.outputs !== 'void' ? declaredOutTypes : outTypes;
        if (args.length !== curFn.inputs.length)
          throw new Error(`wrong args: ${args.length} !== ${curFn.inputs.length}`);
        // Call depends on all memory operations (we have no idea what function will do with memory)
        const { weak, strong } = allMemLinks();
        const call = mg.op('i32', 'call', args, {
          name,
          ...(curFn.import
            ? { isImport: true, inputTypes: curFn.inputs, outputTypes: declaredOutTypes }
            : {}),
          weak,
          strong,
          outTypes,
          inputsCnt: args.length,
          isMut: true,
        });
        injectAllMem(call);
        const res = [];
        for (let i = 0; i < outTypes.length; i++) {
          res.push(mg.op(nodeOutTypes[i] as TypeName, 'nodeOutput', [call], { pos: i }));
        }
        return res;
      },
      // small halper to call only if condition is true
      callIf(cond: FnOp, ...args: FnOp[]) {
        return scope.ifElse<[]>(cond, [], () => {
          this.call(...args);
          return [];
        });
      },
    };
  }
  // Public `Val` is a virtual branded type; raw `FnOp` is the implementation handle here.
  return scope as unknown as Scope<any, any> & { rawFn: ModuleGraph };
}
/**
 * Compiler-specific graph container built on top of `TreeDAG`.
 *
 * @param name - Module name.
 * @param memory - Allocated memory segment metadata.
 * @param mod - Source module definition.
 * @param opts - Compiler options. {@link CompilerOpts}
 * @example
 * ```js
 * import { Module } from '@awasm/compiler/module.js';
 * import { ModuleGraph } from '@awasm/compiler/codegen.js';
 *
 * new ModuleGraph('demo', {}, new Module('demo'), {});
 * ```
 */
export class ModuleGraph {
  ops: utils.TreeDAG<Node>;
  opts: CompilerOpts;
  types: ReturnType<typeof types.genTypes>;
  scope: ReturnType<typeof genScope>;
  constructor(name: string, memory: Memory, mod: Module, opts: CompilerOpts) {
    if (typeof name !== 'string')
      throw new TypeError(`"name" expected string, got type=${typeof name}`);
    if (!P.utils.isPlainObject(memory))
      throw new TypeError(`"memory" expected object, got type=${typeof memory}`);
    if (!(mod instanceof Module))
      throw new TypeError(`"mod" expected Module, got type=${typeof mod}`);
    if (!P.utils.isPlainObject(opts))
      throw new TypeError(`"opts" expected object, got type=${typeof opts}`);
    this.opts = opts;
    const addKeyCache = new WeakMap<NodeOf<'op'>, { args: NodeIdx[]; key: string | undefined }>();
    const getAddKey = (node: Node) => {
      if (node.kind !== 'op') return;
      if (!cacheableConstructionKey(node.op, node.opts))
        return constructionOpKey(node.type, node.op, node.args, node.opts);
      const hit = addKeyCache.get(node);
      if (hit && hit.args === node.args) return hit.key;
      const key = constructionOpKey(node.type, node.op, node.args, node.opts);
      addKeyCache.set(node, { args: node.args, key });
      return key;
    };
    this.ops = new utils.TreeDAG<Node>(
      { kind: 'module', name, nodes: [], memory, opts: {} },
      {
        formatNode: (node) => {
          if (node.kind === 'module') return `module.${node.name}`;
          if (node.kind === 'function')
            return `function.${node.name}(${node.inputs.join(', ')}, outputs=${node.outputs.join(', ')})`;
          if (is(node, 'block', 'loop'))
            return `${node.kind}.${node.name || ''}(${node.args.join(', ')}, outputs=${node.outputs.join(', ')})`;
          if (node.kind === 'op') {
            const opts = Object.entries(node.opts || {}).map(([k, v]) => `${k}=${v}`);
            const args = [...(node.args || []), ...opts];
            return `${node.type}.${node.op}(${args.join(', ')})`;
          }
          throw new Error('unknown node');
        },
        getEdges: (node, idx) => {
          const res = [];
          if (is(node, 'op', 'block', 'loop')) res.push(...node.args);
          if (node.opts) {
            if (node.opts.strong !== undefined) res.push(...node.opts.strong);
            if (node.opts.cond !== undefined) res.push(node.opts.cond);
            if (node.opts.src !== undefined) res.push(node.opts.src);
            if (node.opts.weak !== undefined) res.push(...node.opts.weak);
          }
          if (is(node, 'function', 'loop', 'block'))
            res.push(
              ...node.outputs.filter((i) => {
                // Path ids are dotted numeric segments; raw startsWith
                // misclassifies 0.10 as a child of 0.1.
                const base = utils.Path.stripFlags(i);
                return base !== idx && !base.startsWith(`${idx}.`);
              })
            );
          return res;
        },
        mapEdges: (g, node, mapping, partial) => {
          if (node.kind === 'op') addKeyCache.delete(node);
          if (is(node, 'op', 'block', 'loop'))
            node.args = g.applyMapping(node.args, mapping, partial);
          if (node.opts) {
            if (node.opts.cond)
              node.opts.cond = g.applyMappingSingle(node.opts.cond, mapping, partial);
            if (node.opts.weak) node.opts.weak = g.applyMapping(node.opts.weak, mapping, partial);
            if (node.opts.strong)
              node.opts.strong = g.applyMapping(node.opts.strong, mapping, partial);
            if (node.opts.src)
              node.opts.src = g.applyMappingSingle(node.opts.src, mapping, partial);
            if (node.opts.scope)
              node.opts.scope = g.applyMappingSingle(node.opts.scope, mapping, partial);
          }
          if (is(node, 'function', 'loop', 'block'))
            node.outputs = g.applyMapping(node.outputs, mapping, partial);
          if (is(node, 'function')) {
            for (const k in node.memOps) {
              node.memOps[k].reads = g.applyMapping(node.memOps[k].reads, mapping, partial);
              if (node.memOps[k].write !== undefined)
                node.memOps[k].write = g.applyMappingSingle(node.memOps[k].write, mapping, partial);
            }
          }
          if (
            node.kind === 'op' &&
            node.args.every((a) => g.exists(a)) &&
            (!node.opts?.scope || g.exists(node.opts.scope))
          ) {
            const fact = values.infer(this, node);
            if (fact) node.fact = fact;
            else delete node.fact;
          }
        },
        isUsed: (parent, node, idx, flags) => {
          if (isOp(node, 'br', 'br_if')) return true; // never remove branches
          // Can remove in theory, but need to check if br_if/br inside jumps to parent
          if (is(node, 'block', 'loop', 'function')) return true;
          parent = as(parent, 'loop', 'function', 'block');
          return (parent.outputs || []).includes(idx) || flags.has('isMut');
        },
        getFlags: (node) => {
          return [node.opts?.isMut ? 'isMut' : undefined];
        },
        getAddKey,
      }
    );
    this.types = types.genTypes(this) as any;
    this.scope = genScope(this, mod, opts);
  }
  byIdx(idx: string): FnOp {
    return new FnOp(idx);
  }
  getStackBlocks(): { idx: NodeIdx; node: NodeOf<'module' | 'function' | 'block' | 'loop'> }[] {
    const res = [];
    for (let i = 0; i < this.ops.stack.length; i++) {
      const idx = this.ops.stack[this.ops.stack.length - 1 - i];
      const node = this.ops.get(idx);
      if (!is(node, 'module', 'function', 'block', 'loop'))
        throw new Error(`unknown type on stack: ${node.kind}`);
      res.push({ idx, node });
    }
    return res;
  }
  getCurFn(): { idx: NodeIdx; node: NodeOf<'function'> } {
    const stack = this.getStackBlocks();
    const fns = stack.filter((i) => i.node.kind === 'function');
    if (fns.length !== 1) {
      throw new Error('more than one function on stack');
    }
    return { idx: fns[0].idx, node: as(fns[0].node, 'function') };
  }
  // Ops
  op(type: TypeName, op: string, args: FnOp[], opts: Record<string, any> = {}): FnOp {
    if (typeof type !== 'string')
      throw new TypeError(`"type" expected string, got type=${typeof type}`);
    if (typeof op !== 'string') throw new TypeError(`"op" expected string, got type=${typeof op}`);
    utils.aarray(args, 'args');
    if (!P.utils.isPlainObject(opts))
      throw new TypeError(`"opts" expected object, got type=${typeof opts}`);
    for (const a of args) {
      if (!(a instanceof FnOp)) {
        throw new Error('wrong arg: ' + typeof a);
      }
    }
    const node = { kind: 'op' as const, type, op, args: args.map((i) => i.idx), opts };
    const fact = values.infer(this, node);
    if (fact) (node as NodeOf<'op'>).fact = fact;
    //node.opts.stack = new Error().stack;
    const key = constructionOpKey(type, op, node.args, opts);
    return new FnOp(
      this.ops.add(
        node,
        undefined,
        key,
        (cached) =>
          cached.kind === 'op' &&
          constructionOpKey(cached.type, cached.op, cached.args, cached.opts) === key
      )
    );
  }
  subgraph<K extends 'function' | 'module' | 'block' | 'loop'>(
    kind: K,
    name: string,
    opts: Omit<NodeMap[K], 'name' | 'kind' | 'nodes'>,
    cb: (t: this, idx: NodeIdx) => void
  ): NodeIdx {
    if (typeof kind !== 'string')
      throw new TypeError(`"kind" expected string, got type=${typeof kind}`);
    if (typeof name !== 'string')
      throw new TypeError(`"name" expected string, got type=${typeof name}`);
    if (!P.utils.isPlainObject(opts))
      throw new TypeError(`"opts" expected object, got type=${typeof opts}`);
    if (typeof cb !== 'function')
      throw new TypeError(`"cb" expected function, got type=${typeof cb}`);
    const scopeIdx = this.ops.add({ kind, name, ...opts, nodes: [] } as NodeOf<K>);
    this.ops.scope(scopeIdx, () => cb(this, scopeIdx));
    return scopeIdx;
  }
  // dd
  addFn(name: string, fnDef: any): NodeIdx {
    if (typeof name !== 'string')
      throw new TypeError(`"name" expected string, got type=${typeof name}`);
    if (!P.utils.isPlainObject(fnDef))
      throw new TypeError(`"fnDef" expected object, got type=${typeof fnDef}`);
    utils.aarray(fnDef.inputs, 'fnDef.inputs');
    if (typeof fnDef.cb !== 'function')
      throw new TypeError(`"fnDef.cb" expected function, got type=${typeof fnDef.cb}`);
    return this.subgraph(
      'function',
      name,
      {
        inputs: [],
        outputs: [],
        memOps: {},
        opts: { export: fnDef.export !== false },
        embedFns: {},
        embedPos: 0,
      },
      (_mod, fnIdx) => {
        const fnNode = as(this.ops.get(fnIdx), 'function');
        let out = fnDef.cb(
          this.scope,
          ...fnDef.inputs.map((type: TypeName, pos: number) => {
            fnNode.inputs.push(type);
            return this.op(type, 'arg', [], { pos });
          })
        );
        if (out) {
          if (!Array.isArray(out)) out = [out];
          fnNode.outputs = out.map((i: FnOp) => i.idx);
        }
      }
    );
  }
  rewrite(opts: CompilerOpts) {
    if (!P.utils.isPlainObject(opts))
      throw new TypeError(`"opts" expected object, got type=${typeof opts}`);
    const curRewrites: Record<string, utils.Rewrite<Node>> = {};
    const getRewrite = (x: rewrites.RewriteFn): utils.Rewrite<Node> => {
      const inner = x(this, opts);
      return (node, idx) => {
        if (!is(node, 'op', 'block', 'loop', 'function')) return;
        const args = node.kind === 'function' ? [] : node.args.map((i) => this.byIdx(i));
        const res = inner(node, args, idx);
        if (res === undefined) return;
        if (!res.idx || !(res instanceof FnOp)) {
          throw new Error('wrong rewrite res');
        }
        // Rewrites rebuild equivalent operations through new graph nodes. Preserve lowering
        // provenance only when the operation itself survives; identity folds can return an
        // unrelated shared input that must keep its own provenance.
        const resNode = this.ops.get(res.idx);
        if (
          isOp(node) &&
          node.wide &&
          isOp(resNode) &&
          resNode.type === node.type &&
          resNode.op === node.op
        )
          resNode.wide = Math.max(resNode.wide || 0, node.wide);
        return res.idx;
      };
    };
    if (opts.lowerU64Arg) curRewrites.lowerU64Arg = getRewrite(rewrites.lowerU64Arg);
    // Should be before anything
    curRewrites.lowerVirtualSIMDMask = getRewrite(rewrites.lowerVirtualSIMDMask);
    curRewrites.lowerVirtualSIMDPairs = getRewrite(rewrites.lowerVirtualSIMDPairs);
    curRewrites.lowerBigIntSIMD = getRewrite(rewrites.lowerBigIntSIMD);
    // NOTE: we are adding optimize after each step since it may catch stuff that would be harder to catch after lowering
    if (opts.optimize) curRewrites.optimize = getRewrite(rewrites.optimize);
    if (opts.lowerSIMD) curRewrites.lowerSIMD = getRewrite(rewrites.lowerSIMD);
    if (opts.lowerSmallInt) curRewrites.lowerSmallInt = getRewrite(rewrites.lowerSmallInt);
    if (opts.lowerPattern) curRewrites.lowerPattern = getRewrite(rewrites.lowerPattern);
    if (opts.optimize) curRewrites.optimizeSIMD = getRewrite(rewrites.optimize);

    if (opts.lowerU64) {
      curRewrites.lowerWideInt256 = getRewrite((fn, o) => rewrites.lowerWideInt(fn, o, 256));
      curRewrites.lowerWideInt128 = getRewrite((fn, o) => rewrites.lowerWideInt(fn, o, 128));
      curRewrites.lowerWideInt64 = getRewrite((fn, o) => rewrites.lowerWideInt(fn, o, 64));
    }
    if (opts.optimize) curRewrites.optimizeU64 = getRewrite(rewrites.optimize);

    curRewrites.lowerSmallIntWasm = getRewrite(rewrites.lowerSmallInt);
    if (opts.optimize) curRewrites.optimizeWASM = getRewrite(rewrites.optimize);
    //if (opts.lowerU64Arg)
    if (opts.lowerPatternJS) curRewrites.lowerPatternJS = getRewrite(rewrites.lowerPatternJS);
    if (opts.motionOps) curRewrites.motionOps = getRewrite(rewrites.motion);
    if (opts.cseOps) curRewrites.cseOps = getRewrite(rewrites.cse);
    const DEBUG = false;
    const run = (cbs: Record<string, utils.Rewrite<Node>>) => {
      if (!Object.keys(cbs).length) return;
      this.ops.rewrite(cbs, undefined, DEBUG, DEBUG ? () => checkFn(this) : undefined);
    };
    run(curRewrites);
    if (opts.lowerWasm) {
      // Run Wasm lowering outside the optimizer fixpoint so generic IR canonicalization
      // cannot ping-pong with Wasm-only opcode expansion.
      const lowerWasm = { lowerWasm: getRewrite(rewrites.lowerWasm) };
      const lowerSmallIntWasm = { lowerSmallIntWasm: getRewrite(rewrites.lowerSmallInt) };
      run(lowerWasm);
      // Wasm-only SIMD expansion can create scalar u8/u16 lane ops after the generic pass.
      run(lowerSmallIntWasm);
      if (opts.optimize) run({ optimizeLoweredWASM: getRewrite(rewrites.optimize) });
      run(lowerWasm);
      run(lowerSmallIntWasm);
    }
    // This must run after all backend lowering so it also covers floating-point operations
    // introduced by those passes (for example the expansion of floating-point remainder).
    if (opts.deterministicNaN) run({ deterministicNaN: getRewrite(rewrites.deterministicNaN) });
    // Inverse CSE runs last: earlier CSE/motion passes would re-merge or hoist its clones.
    // Tee-backed Wasm already re-reads shared values cheaply and benchmarked worse with cloning.
    if (opts.icseOps && !opts.wasmTee) run({ icseOps: getRewrite(rewrites.icse) });
    checkFn(this, true);
  }
  toInstrs(opts: CompilerOpts): any[] {
    const fns: any[] = [];
    const modNode = as(this.ops.root, 'module');
    const { memory } = modNode;
    for (let i = 0; i < modNode.nodes!.length; i++) {
      const fnIdx = String(i);
      const node = modNode.nodes[i];
      if (node.kind !== 'function') continue;
      this.ops.scope(fnIdx, () => {
        fns.push({ name: node.name, ...toInstr(this, memory, opts) });
      });
    }
    return fns;
  }
}
/**
 * Converts TreeDAG function into stack based list of instructions
 */
function toInstr(fn: ModuleGraph, memory: Memory, opts: CompilerOpts = {}) {
  const { node: fnNode, idx: fnNodeIdx } = fn.getCurFn();
  const inputIds: Record<string, number> = {};
  let lastIdx = 0;
  const locals: { type: string; count: number }[] = [];
  const getNextId = (type: TypeName, isInput = false) => {
    type = types.normType(type) as TypeName;
    if (!isInput) {
      const lastRun = locals[locals.length - 1];
      if (lastRun && lastRun.type === type) {
        lastRun.count++;
      } else locals.push({ type, count: 1 });
    }
    return lastIdx++;
  };
  for (const i of fnNode.inputs) {
    getNextId(i, true);
    if (inputIds[i] === undefined) inputIds[i] = 0;
    inputIds[i]++;
  }
  const getNodeType = (node: Node): types.WasmType => {
    node = as(node, 'op');
    let type: types.WasmType = node.type as types.WasmType;
    if (node.type === 'u32') type = 'i32';
    if (node.type === 'u64') type = 'i64';
    if (node.type === 'u8x16') type = 'i8x16';
    if (node.type === 'u16x8') type = 'i16x8';
    if (node.type === 'u32x4') type = 'i32x4';
    if (node.type === 'u64x2') type = 'i64x2';
    // some simd instructions are generic, but we want types everywhere to know how to lower instructions:
    // otherwise we will lower stuff to i64 only then to find out it was i32
    if (
      types.SIMDType.has(node.type) &&
      ['store', 'load', 'and', 'xor', 'or', 'andnot', 'const', 'not', 'bitselect'].includes(node.op)
    ) {
      type = 'v128';
    }
    return type;
  };

  const getNodeTag = (node: Node) => {
    if (node.kind !== 'op') return node.kind;
    let type = getNodeType(node);
    let op = node.op;
    if (
      ['shr', 'div', 'rem', 'lt', 'gt', 'le', 'ge', 'min', 'max'].includes(node.op) &&
      types.IntType.has(node.type)
    ) {
      op += node.type.startsWith('i') ? '_s' : '_u';
    }
    return `${type}.${op}`;
  };
  type Instr = any;
  const varIdx: Record<NodeIdx, number> = {};
  const callIdx: Record<NodeIdx, number[]> = {};
  const usedBy = fn.ops.getUsedBy();
  const singleUsed: Record<NodeIdx, Instr[]> = {};
  const singleUserArgs: Record<NodeIdx, number> = {};
  const teeCache: Record<NodeIdx, { varIdx: number; ops: Instr[] }> = {};
  // Tee refs already emitted through a variadic site, in emission order. A tee_cache leaf
  // whose refs are all seen expands to a plain local.get (expandRec first-use rule), so it is
  // availability-free for scheduling; unseen refs still carry their producer's cost.
  const teeSeen = new Set<NodeIdx>();
  const teeType: Record<NodeIdx, string> = {};
  const isUsedByLoop: Record<NodeIdx, number> = {};
  const isUsedByBlock: Record<NodeIdx, number> = {};

  for (const [i, users] of usedBy) {
    let usedInLoop = 0;
    let usedInBlock = 0;
    for (const u of users) {
      // Check if used inside loop that on deeper level than node itself, so we don't
      // re-calculate stuff in loop. NOTE: this affects only inlining here,
      // more generic solution is needed in for of rewrites (in addition, not instead).
      const stack = fn.ops.getStack(u);
      const iParent = utils.Path.parent(i).parent;
      for (let j = stack.length - 1; j >= 0; j--) {
        const cur = stack[j];
        if (!utils.Path.isParent(iParent, cur.idx)) break;
        if (cur.node.kind === 'loop') usedInLoop++;
        if (cur.node.kind === 'block') usedInBlock++;
      }
      const n = fn.ops.get(u);
      if (is(n, 'op', 'block', 'loop')) {
        const maxUses = n.args.filter((j) => j === i).length;
        if (!singleUserArgs[i]) singleUserArgs[i] = 0;
        singleUserArgs[i] = Math.max(singleUserArgs[i], maxUses);
      }
    }
    isUsedByLoop[i] = usedInLoop;
    isUsedByBlock[i] = usedInBlock;
  }
  // TODO: cleanup, very ugly!
  const getRetTypes = (lst: NodeIdx[]) =>
    lst.map((i) => types.normType(types.nodeRetType(fn, fn.byIdx(i))));
  const passthroughOut: Record<NodeIdx, NodeIdx[]> = {};
  const slotPass: Record<NodeIdx, (NodeIdx | undefined)[]> = {};
  const tailLoopBranch = new Map<NodeIdx, NodeIdx>();
  const loopTailSaved = new Set<NodeIdx>();
  const forcedEager = new Set<NodeIdx>();
  const branchValues = (node: NodeOf<'op'>) =>
    node.op === 'br_if' ? node.args.slice(0, -1) : node.args;
  const blockStateArg = (idx: NodeIdx, node: NodeOf<'block'>, arg: NodeIdx) => {
    const state = fn.ops.get(arg);
    if (isOp(state, 'arg') && state.opts.scope === idx) return node.args[state.opts.pos];
    return arg;
  };
  const branchTarget = (idx: NodeIdx, node: NodeOf<'op'> | number) => {
    const depth = typeof node === 'number' ? node : node.opts.depth;
    const parents = fn.ops.getStack(idx).filter((i) => is(i.node, 'loop', 'block'));
    return parents[parents.length - depth - 1];
  };
  const isBlockArg = (idx: NodeIdx | undefined, targetIdx: NodeIdx, pos: number) => {
    if (!idx) return false;
    const base = utils.Path.stripFlags(idx);
    let node: Node;
    try {
      node = fn.ops.get(base);
    } catch {
      return false;
    }
    return isOp(node, 'arg') && node.opts.scope === targetIdx && node.opts.pos === pos;
  };
  const blockArgIds = (targetIdx: NodeIdx, target: Node) => {
    const targetNode = as(target, 'block', 'loop');
    const targetPath = utils.Path.decode(targetIdx).path;
    return targetNode.args.map((_, pos) => {
      // Graph cleanup can remove and renumber scoped arg nodes, so cached paths are not stable.
      for (let i = 0; i < targetNode.nodes!.length; i++) {
        const child = targetNode.nodes![i];
        const idx = utils.Path._encode([...targetPath, i]);
        if (child && isBlockArg(idx, targetIdx, pos)) return idx;
      }
      const cached = targetNode.opts.argIds?.[pos];
      return isBlockArg(cached, targetIdx, pos) ? utils.Path.stripFlags(cached) : undefined;
    });
  };
  const branchChanges = (targetIdx: NodeIdx, target: Node) => {
    const res = as(target, 'block', 'loop').args.map(() => false);
    fn.ops.iter((child, childIdx) => {
      if (
        isOp(child, 'br_if', 'br') &&
        branchTarget(childIdx, child.opts.depth)?.idx === targetIdx
      ) {
        const values = branchValues(child);
        for (let i = 0; i < values.length; i++)
          if (!isBlockArg(values[i], targetIdx, i)) res[i] = true;
      }
    }, targetIdx);
    return res;
  };
  const dependsOn = (idx: NodeIdx, targets: Set<NodeIdx>, seen = new Set<NodeIdx>()): boolean => {
    const base = utils.Path.stripFlags(idx);
    if (targets.has(base)) return true;
    if (seen.has(base)) return false;
    seen.add(base);
    if (!fn.ops.exists(base)) return false;
    const node = fn.ops.get(base);
    if (!node || node.kind !== 'op') return false;
    return node.args.some((arg) => dependsOn(arg, targets, seen));
  };
  const parallelHazard = (
    args: NodeIdx[],
    targetArgIds: (NodeIdx | undefined)[],
    changed: boolean[]
  ) => {
    const overwritten = new Set<NodeIdx>();
    for (let i = args.length - 1; i >= 0; i--) {
      if (changed[i] && overwritten.size && dependsOn(args[i], overwritten)) return true;
      const target = targetArgIds[i];
      if (changed[i] && target) overwritten.add(target);
    }
    return false;
  };
  const controlScopes = (idx: NodeIdx) => {
    const res = new Set<NodeIdx>();
    for (const cur of fn.ops.getStack(idx)) if (is(cur.node, 'block', 'loop')) res.add(cur.idx);
    return res;
  };
  const branchSkipsBefore = (scope: NodeIdx, to: NodeIdx) => {
    let skips = false;
    fn.ops.iter((cur, curIdx) => {
      if (skips || utils.Path.cmp(curIdx, to) >= 0 || !isOp(cur, 'br', 'br_if')) return;
      const target = branchTarget(curIdx, cur);
      if (target && (target.idx === scope || utils.Path.isParent(target.idx, scope))) skips = true;
    }, scope);
    return skips;
  };
  const canMoveTeeIntoControl = (from: NodeIdx, to: NodeIdx) => {
    const fromScopes = controlScopes(from);
    for (const cur of controlScopes(to)) {
      if (fromScopes.has(cur)) continue;
      // Moving a tee write into a skipped block or loop can leave later reads at local defaults.
      if (fn.ops.get(cur).kind !== 'block' || branchSkipsBefore(cur, to)) return false;
    }
    return true;
  };
  const canMoveLoadToConsumer = (from: NodeIdx, to: NodeIdx | undefined) => {
    if (to === undefined) return false;
    const load = as(fn.ops.get(from), 'op');
    // Vector loads often feed lane/shuffle assembly. Inlining them into a reducer shortens
    // source text but creates tee-heavy schedules for generated hash/stream kernels.
    if (types.SIMDType.has(load.type)) return false;
    const owner = fn.ops.exists(to) ? fn.ops.get(to) : undefined;
    const variadic =
      owner &&
      isOp(owner) &&
      types.IntType.has(owner.type) &&
      types.opsVariadic.has(owner.op) &&
      owner.args.length > 2;
    if (!variadic) return false;
    const weakUsers = fn.ops.usedWeak.get(from);
    if (!weakUsers) return true;
    for (const user of weakUsers) {
      if (!fn.ops.exists(user)) continue;
      // Weak memory users are writes that must stay after this read. Inlining moves the read to
      // its consumer, so every dependent write still has to be later than that consumer.
      if (utils.Path.cmp(to, user) >= 0) return false;
    }
    return true;
  };
  const collectTeeCache = (instrs: Instr | Instr[], refs = new Set<NodeIdx>()) => {
    if (Array.isArray(instrs)) for (const instr of instrs) collectTeeCache(instr, refs);
    else if (instrs?.TAG === 'local.tee_cache') refs.add(instrs.idx);
    return refs;
  };
  const forceEagerTee = (instrs: Instr | Instr[]) => {
    if (!opts.wasmTee) return;
    for (const r of collectTeeCache(instrs)) {
      if (forcedEager.has(r)) continue;
      forcedEager.add(r);
      if (teeCache[r]) forceEagerTee(teeCache[r].ops);
    }
  };
  const isSameLocal = (instrs: Instr | Instr[], localId: number) => {
    const list = Array.isArray(instrs) ? instrs : [instrs];
    return list.length === 1 && list[0]?.TAG === 'local.get' && Number(list[0].data) === localId;
  };
  const sameBlockState = (idx: NodeIdx, node: NodeOf<'block'>, state: NodeIdx[]) => {
    if (state.length !== node.args.length) return false;
    for (let i = 0; i < state.length; i++)
      if (blockStateArg(idx, node, state[i]) !== node.args[i]) return false;
    return true;
  };
  const canPassthroughBlock = (idx: NodeIdx, node: NodeOf<'block'>) => {
    if (!opts.optBlockState || !node.args.length || !sameBlockState(idx, node, node.outputs))
      return false;
    let ok = true;
    fn.ops.iter((cur, curIdx) => {
      if (!ok || !isOp(cur, 'br', 'br_if')) return;
      const target = branchTarget(curIdx, cur);
      if (target?.idx === idx) ok = sameBlockState(idx, node, branchValues(cur));
    }, idx);
    return ok;
  };
  const graphWeight = values.weight(fn);
  const processNode = (idx: string) => {
    const getArg = (arg: string, consume: boolean = true) => {
      if (opts.wasmTee && teeCache[arg]) {
        return { TAG: 'local.tee_cache', idx: arg, at: idx };
      }
      const n = fn.ops.get(arg) as Node; // const n: utils.TreeNode<Node>
      if (isOp(n, 'nodeOutput')) {
        const passthrough = passthroughOut[n.args[0]];
        if (passthrough) return getArg(passthrough[n.opts.pos], consume);
        const sPass = slotPass[n.args[0]]?.[n.opts.pos];
        if (sPass !== undefined) return getArg(sPass, false);
        const outs = callIdx[n.args[0]];
        if (!outs) throw new Error('nodeOutput: callIdx missing');
        return { TAG: 'local.get', data: BigInt(outs[n.opts.pos]) };
      }
      if (isOp(n, 'arg') && n.opts.scope) {
        const passthrough = passthroughOut[n.opts.scope];
        if (passthrough) return getArg(passthrough[n.opts.pos], consume);
        const sPass = slotPass[n.opts.scope]?.[n.opts.pos];
        if (sPass !== undefined) return getArg(sPass, false);
        const outs = callIdx[n.opts.scope];
        if (!outs) throw new Error('arg/scope: callIdx missing');
        return { TAG: 'local.get', data: BigInt(outs[n.opts.pos]) };
      }
      if (isOp(n, 'const')) {
        let data = n.opts.value;
        if (utils.isBytes(data)) data = P.I128LE.decode(data);
        if (!types.FloatType.has(n.type)) data = BigInt(data);
        if (n.type === 'u64') data = types.u64ToI64(data);
        if (n.type === 'u32') data = types.u32ToI32(data);
        return { TAG: getNodeTag(n), data };
      }
      if (isOp(n, 'cast')) return getArg(n.args[0], false);
      if (singleUsed[arg] !== undefined) {
        const res = singleUsed[arg];
        if (consume) delete singleUsed[arg]; // will throw if used more than once!
        return res;
      }
      if (varIdx[arg] !== undefined) {
        return { TAG: 'local.get', data: BigInt(varIdx[arg]) };
      }
      throw new Error(`unknown arg=${arg}`);
    };
    const ops: any[] = [];
    const pushOps = (o: any) => {
      if (!Array.isArray(o)) ops.push(o);
      else {
        for (const i of o) ops.push(i);
      }
    };

    const n = fn.ops.get(idx);
    const nPath = utils.Path.decode(idx).path;
    if (n.kind === 'function') {
      for (let i = 0; i < n.nodes!.length; i++) {
        if (!n.nodes![i]) continue;
        pushOps(processNode(utils.Path._encode([...nPath, i])));
      }
      pushOps(n.outputs.flatMap((i) => getArg(i)));
      ops.push({ TAG: 'end' });
      return ops;
    }
    if (isOp(n, 'arg')) {
      const scope = n.opts.scope;
      if (scope === undefined) varIdx[idx] = n.opts.pos; // function param
      return [];
    }
    if (isOp(n, 'nodeOutput')) {
    }
    if (isOp(n, 'const', 'nodeOutput')) return [];
    if (isOp(n, 'cast')) return [];

    const argIdxs: string[] = n.kind === 'module' ? [] : n.args;
    // Non-typed branches may discard this eager arg list and re-emit only guarded state saves.
    const consumeArgs = !(isOp(n, 'br_if', 'br') && !opts.wasmBlockType);
    const argInstrs = argIdxs.map((i) => getArg(i, consumeArgs)); // array of objs OR arrays
    const scoreInstrs = (instrs: any) => {
      const list = Array.isArray(instrs) ? instrs : [instrs];
      let cost = 0;
      let simple = true;
      for (const op of list) {
        if (op.TAG.endsWith('.const')) continue;
        if (op.TAG === 'local.get') {
          cost += 1;
          continue;
        }
        simple = false;
        cost += op.TAG.includes('.load') ? 8 : 4;
      }
      return { constOnly: cost === 0, cost, len: list.length, simple };
    };
    const isAtomicMem =
      n.kind === 'op' &&
      n.op.startsWith('atomic') &&
      !['atomic.fence', 'atomic.pause'].includes(n.op);
    const scheduleVariadic =
      isOp(n) && types.IntType.has(n.type) && types.opsVariadic.has(n.op) && argIdxs.length > 2;
    if (!scheduleVariadic && !isAtomicMem) pushOps(argInstrs.flat());
    let isVoid = false;

    const parentNode = as(fn.ops.get(utils.Path.parent(idx).parent), 'function', 'loop', 'block');
    const owners = usedBy.get(idx);
    const ownerCnt = owners?.size || 0;
    const singleOwner = ownerCnt === 1 ? owners!.values().next().value : undefined;
    const loadMoveOk = isOp(n, 'load') ? canMoveLoadToConsumer(idx, singleOwner) : true;
    const canInline =
      !n.opts.isMut &&
      !parentNode.outputs.includes(idx) &&
      !isOp(n, 'addCarry', 'carry', 'store') &&
      loadMoveOk &&
      !isUsedByLoop[idx];
    // A pending local.tee is a write. Same-scope single-use inlining is fine, but moving it
    // into a nested control scope can hide the write on skipped paths while later reads survive.
    const unsafeTeeControlMove =
      singleOwner !== undefined && collectTeeCache(argInstrs).size > 0
        ? !canMoveTeeIntoControl(idx, singleOwner)
        : false;
    const singleUser =
      ownerCnt === 1 && canInline && singleUserArgs[idx] <= 1 && !unsafeTeeControlMove;

    const getMemArg = (n: Node) => {
      n = as(n, 'op');
      const maxSizeAlign = ({ 8: 0, 16: 1, 32: 2, 64: 3 } as any)[n.opts.size];
      const maxTypeAlign = ({ i32: 2, u32: 2, f32: 2, i64: 3, u64: 3, f64: 3 } as any)[n.type];
      let maxAlign = Math.min(
        maxSizeAlign !== undefined ? maxSizeAlign : 4,
        maxTypeAlign !== undefined ? maxTypeAlign : 4
      );
      if (types.SIMDType.has(n.type) && n.opts.zeroLoad)
        maxAlign = utils.wasmAlign(n.opts.zeroLoad / 8);
      if (types.SIMDType.has(n.type) && n.opts.splatLoad)
        maxAlign = utils.wasmAlign(n.opts.splatLoad / 8);
      if (n.opts.use32x2) maxAlign = 3;
      const isAtomic = n.op.startsWith('atomic');
      let align = n.opts.align || 0;
      {
        const pos = fn.ops.get(n.args[0]);
        if (isOp(pos, 'const')) {
          const staticAlign = utils.wasmAlign((n.opts.offset || 0) + Number(pos.opts.value));
          if (isAtomic && staticAlign < align) throw new Error('unaligned atomic access');
          if (!isAtomic) align = staticAlign;
        }
        // else align = 0;           // reset align if non-constant node
      }
      align = Math.min(align, maxAlign); // clamp
      const offset = n.opts.rawOffset
        ? n.opts.offset || 0
        : memory[n.opts.name].pos + (n.opts.offset || 0);
      return {
        align,
        offset,
        swapEndianness: n.opts.swapEndianness,
        // JS typed-array fast paths may trust align only for compiler-derived memargs.
        trustedAlign: true,
      };
    };

    const TAG = getNodeTag(n);
    const emitVariadicSchedule = () => {
      const items = argIdxs.map((arg, order) => {
        const score = scoreInstrs(argInstrs[order]);
        return {
          instrs: argInstrs[order],
          score,
          order,
          weight: graphWeight(arg),
        };
      });
      const emitLeaf = (item: (typeof items)[number]) => pushOps(item.instrs);
      const emitBalanced = (ordered: typeof items) => {
        const emit = (start: number, end: number) => {
          if (end - start === 1) return emitLeaf(ordered[start]);
          const middle = start + Math.ceil((end - start) / 2);
          emit(start, middle);
          emit(middle, end);
          ops.push({ TAG });
        };
        emit(0, ordered.length);
      };
      const emitChunked = (ordered: typeof items, width: number) => {
        for (let start = 0; start < ordered.length; start += width) {
          const end = Math.min(start + width, ordered.length);
          // Keep each chunk wide: the measured schedule emits all leaves before folding them.
          // Streaming reductions inside a chunk produce a different Wasm tree and lose the
          // cross-platform result even though the source-order partition is the same.
          for (let pos = start; pos < end; pos++) emitLeaf(ordered[pos]);
          for (let pos = start + 1; pos < end; pos++) ops.push({ TAG });
          if (start) ops.push({ TAG });
        }
      };
      // Availability: simple leaves (consts/locals) and bare tee re-reads cost nothing to consume —
      // expandRec turns every non-first tee_cache read into a plain local.get. A computed or load
      // expression that merely references a seen tee inside its operands still carries producer work.
      const avail = items.map((i) => {
        const list = Array.isArray(i.instrs) ? i.instrs : [i.instrs];
        const bareSeenTee =
          list.length === 1 && list[0]?.TAG === 'local.tee_cache' && teeSeen.has(list[0].idx);
        return i.score.simple || bareSeenTee ? 0 : i.weight;
      });
      for (const i of items) for (const r of collectTeeCache(i.instrs)) teeSeen.add(r);
      const sorted = items.slice().sort((a, b) => {
        if (a.score.constOnly !== b.score.constOnly) return a.score.constOnly ? 1 : -1;
        if (a.score.simple !== b.score.simple) return a.score.simple ? 1 : -1;
        if (a.weight !== b.weight) return b.weight - a.weight;
        if (a.score.cost !== b.score.cost) return b.score.cost - a.score.cost;
        if (a.score.len !== b.score.len) return b.score.len - a.score.len;
        return a.order - b.order;
      });
      // JS lowering erases logical integer width before scheduling. Provenance restores the
      // pressure-bounded stream for reducers split from wide values; native-width reducers keep
      // the adaptive policy.
      if (!opts.wasmTee && isOp(n) && n.wide) return emitChunked(sorted, 1);
      // Wide emission (whole leaf block, folds at the end) restores the fast reduction shape
      // for 32-bit rounds: streaming reductions between producer computations was the measured
      // md5/ripemd/sha1 regression (set->tee collapse, +30-40% runtime). Two structural
      // exceptions keep the sorted stream (each leaf folds into the accumulator as produced):
      // - 64-bit elements (u64, u64x2): use a balanced heavy-first expression tree in Wasm.
      //   It shortens simultaneous live ranges without changing leaf selection and is flat on
      //   x86 while materially faster on Apple Silicon. Element width is a type property, not a
      //   kernel gate; JS retains its existing linear schedule.
      // - scalar all-producer sites (CSE-flattened limb sums, table-load reductions): no
      //   available leaf to anchor a block; streaming keeps at most accumulator+leaf live
      //   (this is the shape that fixed AES table loads).
      // Wide SIMD blocks keep SOURCE order: construction order already groups lanes/rounds and
      // resorting scrambles it (keccak/blake3). Wide scalar blocks emit heavy-first, so cheap
      // leaves land on the early reduce edge (fold-at-end reduces the last-pushed first).
      const nType = as(n, 'op').type as string;
      if (nType.includes('64')) {
        if (!opts.lowerWasm) return emitChunked(sorted, 1);
        // Five scalar operands cross the measured register-pressure boundary. Source-order
        // groups of three keep partial reductions short on both tested Wasm backends; smaller
        // scalar trees and 64-bit SIMD retain the balanced heavy-first schedule.
        if (!types.SIMDType.has(nType) && items.length >= 5) return emitChunked(items, 3);
        return emitBalanced(sorted);
      }
      if (!types.SIMDType.has(nType)) {
        if (avail.every((w) => w > 0)) return emitChunked(sorted, 1);
        return emitChunked(sorted, sorted.length);
      }
      emitChunked(items, items.length);
    };
    if (
      isOp(
        n,
        'abs',
        'sqrt',
        'ceil',
        'floor',
        'trunc',
        'nearest',
        'isNaN',
        'isNegZero',
        'rotr',
        'rotl',
        'shr',
        'shl',
        'sub',
        'not',
        'div',
        'rem',
        // comparisons
        'eqz',
        'eq',
        'ne',
        'lt',
        'gt',
        'le',
        'ge',
        'neg',
        'andnot',
        'ctz',
        'clz',
        'popcnt',
        // vectors
        'bitselect',
        //
        'extend_i32',
        'extend_i32_u',
        'extend_i32_s',
        'extend_low_i32x4_s',
        'extend_low_i32x4_u',
        'extend_high_i32x4_s',
        'extend_high_i32x4_u',
        'extend_low_i8x16_s',
        'extend_low_i8x16_u',
        'extend_high_i8x16_s',
        'extend_high_i8x16_u',
        'extend_low_i16x8_s',
        'extend_low_i16x8_u',
        'extend_high_i16x8_s',
        'extend_high_i16x8_u',
        'extmul_low_i8x16_s',
        'extmul_low_i8x16_u',
        'extmul_high_i8x16_s',
        'extmul_high_i8x16_u',
        'extmul_low_i16x8_s',
        'extmul_low_i16x8_u',
        'extmul_high_i16x8_s',
        'extmul_high_i16x8_u',
        'trunc_f32_s',
        'trunc_f32_u',
        'trunc_f64_s',
        'trunc_f64_u',
        'convert_f32_s',
        'convert_f32_u',
        'convert_f64_s',
        'convert_f64_u',
        'convert_i32_s',
        'convert_i32_u',
        'convert_i64_s',
        'convert_i64_u',
        'demote_f64',
        'promote_f32',
        'copysign',
        // js only!
        'low_big',
        'high_big',
        'join_big',
        'splat',
        'reinterpret_f32',
        'reinterpret_i32',
        'reinterpret_f64',
        'reinterpret_f64_low',
        'reinterpret_f64_high',
        'reinterpret_i64'
      )
    )
      ops.push({ TAG });
    else if (isOp(n, 'wrap_i64')) ops.push({ TAG: `i32.wrap_i64` });
    else if (isOp(n, 'shuffle')) ops.push({ TAG: `i8x16.${n.op}`, data: n.opts.pattern });
    else if (isOp(n, 'swizzle')) ops.push({ TAG: `i8x16.${n.op}` });
    else if (
      isOp(
        n,
        'xor',
        'or',
        'and',
        'add',
        'mul',
        'min',
        'max',
        'extmul_low_i32x4_u',
        'extmul_low_i32x4_s',
        'extmul_high_i32x4_u',
        'extmul_high_i32x4_s'
      )
    ) {
      if (scheduleVariadic) emitVariadicSchedule();
      else for (let i = 1; i < argIdxs.length; i++) ops.push({ TAG });
    }
    // TMP
    else if (isOp(n, 'addCarry', 'carry')) ops.push({ TAG });
    else if (isOp(n, 'select')) ops.push({ TAG: 'select' });
    else if (isOp(n, 'load', 'store')) {
      const data = getMemArg(n);
      const isVec = types.SIMDType.has(n.type);
      const getLane = () => {
        const vecLaneBytes = types.sizeof(types.ScalarOf(n.type));
        const factor = vecLaneBytes / (n.opts.size / 8);
        return types.SIMDUtils.checkLane(types.lanesOf(n.type), n.opts.lane) * factor;
      };
      if (isOp(n, 'load')) {
        if (isVec && n.opts.lane !== undefined) {
          if (!n.opts.size) throw new Error('no size on load_lane');
          const src = getArg(n.opts.src);
          pushOps(src);
          ops.push({ TAG: `${TAG}${n.opts.size}_lane`, data: { lane: getLane(), mem: data } });
        } else {
          let tag = TAG;
          if (n.type === 'i32' && n.opts.size === 8) tag = 'i32.load8_s';
          else if (['u32'].includes(n.type) && n.opts.size == 8) tag = 'i32.load8_u';
          else if (['i32', 'u32'].includes(n.type) && n.opts.size == 32) tag = TAG;
          else if (n.type === 'i32' && n.opts.size === 16) tag = 'i32.load16_s';
          else if (n.type === 'u32' && n.opts.size === 16) tag = 'i32.load16_u';
          else if (n.type === 'i64' && n.opts.size == 8) tag = 'i64.load8_s';
          else if (n.type === 'u64' && n.opts.size == 8) tag = 'i64.load8_u';
          else if (n.type === 'i64' && n.opts.size === 16) tag = 'i64.load16_s';
          else if (n.type === 'u64' && n.opts.size === 16) tag = 'i64.load16_u';
          else if (n.type === 'i64' && n.opts.size === 32) tag = 'i64.load32_s';
          else if (n.type === 'u64' && n.opts.size === 32) tag = 'i64.load32_u';
          else if (isVec && n.opts.zeroLoad === 32) tag = 'v128.load32_zero';
          else if (isVec && n.opts.zeroLoad === 64) tag = 'v128.load64_zero';
          else if (isVec && n.opts.splatLoad) tag = `v128.load${n.opts.splatLoad}_splat`;
          else if (n.type.startsWith('i') && n.opts.use32x2) tag = 'v128.load32x2_s';
          else if (n.type.startsWith('u') && n.opts.use32x2) tag = 'v128.load32x2_u';
          else if (n.opts.size !== undefined)
            throw new Error(`unknown size load: ${n.opts.size} (${n.type})`);
          ops.push({ TAG: tag, data: data });
        }
      } else if (n.op === 'store') {
        if (isVec && n.opts.lane !== undefined) {
          if (!n.opts.size) throw new Error('no size on store_lane');
          ops.push({ TAG: `${TAG}${n.opts.size}_lane`, data: { lane: getLane(), mem: data } });
        } else {
          let tag = TAG;
          if (['i32', 'u32'].includes(n.type) && n.opts.size === 8) tag = 'i32.store8';
          else if (['i32', 'u32'].includes(n.type) && n.opts.size === 16) tag = 'i32.store16';
          else if (['i32', 'u32', 'f32'].includes(n.type) && n.opts.size === 32) tag = TAG;
          else if (['i64', 'u64'].includes(n.type) && n.opts.size === 8) tag = 'i64.store8';
          else if (['i64', 'u64'].includes(n.type) && n.opts.size === 16) tag = 'i64.store16';
          else if (['i64', 'u64'].includes(n.type) && n.opts.size === 32) tag = 'i64.store32';
          else if (n.opts.size !== undefined) {
            throw new Error(`unknown size store: ${n.opts.size} (${n.type})`);
          }
          ops.push({ TAG: tag, data: data });
        }
        isVoid = true;
      }
    } else if (n.kind === 'op' && n.op.startsWith('atomic')) {
      if (['atomic.fence', 'atomic.pause'].includes(n.op) || n.op.includes('store')) isVoid = true;
      let data;
      if (isAtomicMem) {
        data = getMemArg(n);
        let addrOps = argInstrs[0];
        if (opts.lowerWasm) {
          // Node 22 V8 Liftoff miscompiles atomic ops (store/and/or/xor) when the effective
          // immediate offset (including a folded i32.const address) is >= 2^31.
          const addrList = Array.isArray(addrOps) ? addrOps : [addrOps];
          const isConstAddr = addrList.length === 1 && addrList[0].TAG === 'i32.const';
          const staticAddr = isConstAddr ? Number(addrList[0].data) >>> 0 : undefined;
          if (staticAddr !== undefined) {
            const eff = staticAddr + data.offset;
            if (eff >= 0x80000000 && eff <= 0xffffffff) {
              // Split into two non-zero i32.consts + i32.add so Liftoff keeps the address in a
              // register instead of folding it back into a >= 2^31 immediate offset.
              const hi = 0x40000000;
              const lo = (eff - hi) | 0;
              addrOps = [
                { TAG: 'i32.const', data: BigInt(hi) },
                { TAG: 'i32.const', data: BigInt(lo) },
                { TAG: 'i32.add' },
              ];
              data = { ...data, offset: 0 };
            }
          } else if (data.offset >= 0x80000000) {
            addrOps = [
              ...addrList,
              { TAG: 'i32.const', data: BigInt(data.offset | 0) },
              { TAG: 'i32.add' },
            ];
            data = { ...data, offset: 0 };
          }
        }
        pushOps(addrOps);
        for (let i = 1; i < argInstrs.length; i++) pushOps(argInstrs[i]);
      }
      if (['atomic.fence', 'atomic.pause', 'atomic.notify'].includes(n.op)) {
        ops.push({ TAG: n.op, data });
      } else {
        ops.push({ TAG, data });
      }
    } else if (isOp(n, 'extract_lane')) {
      let tag = TAG;
      if (n.type === 'i8x16' || n.type === 'u8x16') {
        tag = `i8x16.extract_lane_${n.type.startsWith('i') ? 's' : 'u'}`;
      } else if (n.type === 'i16x8' || n.type === 'u16x8') {
        tag = `i16x8.extract_lane_${n.type.startsWith('i') ? 's' : 'u'}`;
      }
      ops.push({ TAG: tag, data: n.opts.lane });
    } else if (isOp(n, 'replace_lane')) {
      ops.push({ TAG, data: n.opts.lane });
    } else if (isOp(n, 'call')) {
      ops.push({ TAG: 'call', data: n.opts.name, opts: n.opts });
      const outIdx = [];
      for (let i = n.opts.outTypes.length - 1; i >= 0; i--) {
        const type = n.opts.outTypes[i];
        const setId = getNextId(type, false);
        ops.push({ TAG: 'local.set', data: BigInt(setId) });
        outIdx.unshift(setId);
      }
      callIdx[idx] = outIdx;
      isVoid = true;
    } else if (is(n, 'block', 'loop')) {
      const passthrough = n.kind === 'block' && canPassthroughBlock(idx, n);
      if (passthrough) {
        ops.length = 0; // remove unchanged state args pushed before dispatch
        passthroughOut[idx] = n.args;
        callIdx[idx] = [];
        ops.push({ TAG: n.kind, data: 'void', hoist: [] });
        for (let i = 0; i < n.nodes!.length; i++) {
          if (!n.nodes![i]) continue;
          pushOps(processNode(utils.Path._encode([...nPath, i])));
        }
        ops.push({ TAG: 'end' });
        isVoid = true;
      } else {
        const argTypes = getRetTypes(n.args);
        const outTypes = getRetTypes(n.outputs); // same as args
        const blockType = !opts.wasmBlockType ? 'void' : { inputs: argTypes, outputs: outTypes };
        const coalesceWasm = !opts.wasmBlockType && !!opts.lowerWasm;
        const branched = branchChanges(idx, n);
        const outChanged = n.outputs.map((id, i) => !isBlockArg(id, idx, i));
        const passSlots: (NodeIdx | undefined)[] = n.args.map(() => undefined);
        const outIdx: number[] = [];
        const reusedLocals = new Set<number>();
        for (let i = 0; i < n.args?.length; i++) {
          const argId = n.args[i];
          const argNode = fn.ops.get(argId);
          // Per-slot invariant passthrough: immutable inputs (consts / function params) that are
          // never modified by outputs or branches need no local slot at all.
          if (
            coalesceWasm &&
            !outChanged[i] &&
            !branched[i] &&
            (isOp(argNode, 'const') || (isOp(argNode, 'arg') && argNode.opts.scope === undefined))
          ) {
            passSlots[i] = argId;
            outIdx.push(-1);
            continue;
          }
          // Parent-child state coalescing: reuse enclosing block/loop state local when this
          // block/loop consumes that slot as its last use and the parent does not expect the
          // pre-mutation value at its own exit.
          if (
            coalesceWasm &&
            isOp(argNode, 'arg') &&
            argNode.opts.scope &&
            callIdx[argNode.opts.scope]
          ) {
            const pScope = argNode.opts.scope as NodeIdx;
            const pPos = argNode.opts.pos as number;
            const pLocal = callIdx[pScope][pPos];
            const pNode = as(fn.ops.get(pScope), 'block', 'loop');
            const argUsers = usedBy.get(argId);
            const singleSlotUse = n.args.filter((a) => a === argId).length === 1;
            const noLateUsers =
              !argUsers ||
              Array.from(argUsers).every(
                (u) => u === idx || (u !== pScope && utils.Path.cmp(u, idx) < 0)
              );
            const hasInterveningLoop = () => {
              for (const cur of fn.ops.getStack(idx)) {
                if (cur.idx === idx || cur.idx === pScope) continue;
                if (utils.Path.isParent(pScope, cur.idx) && cur.node.kind === 'loop') return true;
              }
              return false;
            };
            const readsLocal = (instrs: Instr | Instr[], localId: number): boolean => {
              if (Array.isArray(instrs)) return instrs.some((op) => readsLocal(op, localId));
              return instrs?.TAG === 'local.get' && Number(instrs.data) === localId;
            };
            const hasDeferredRead = (localId: number): boolean => {
              for (const k in singleUsed) if (readsLocal(singleUsed[k], localId)) return true;
              for (const k in teeCache)
                if (!forcedEager.has(k) && readsLocal(teeCache[k].ops, localId)) return true;
              return false;
            };
            if (
              pLocal >= 0 &&
              !reusedLocals.has(pLocal) &&
              singleSlotUse &&
              noLateUsers &&
              !pNode.outputs.includes(argId) &&
              !hasInterveningLoop() &&
              !hasDeferredRead(pLocal)
            ) {
              reusedLocals.add(pLocal);
              outIdx.push(pLocal);
              continue;
            }
          }
          const setId = getNextId(argTypes[i] as TypeName, false);
          outIdx.push(setId);
        }
        if (passSlots.some((x) => x !== undefined)) slotPass[idx] = passSlots;
        callIdx[idx] = outIdx; // can do this once
        // Detect tail conditional backedge on void Wasm loops (`br_if 0` yielding identical
        // state to fallthrough `outputs`) so both paths share one state save and one branch.
        if (coalesceWasm && n.kind === 'loop' && n.nodes?.length) {
          let lastI = n.nodes.length - 1;
          while (lastI >= 0 && !n.nodes[lastI]) lastI--;
          if (lastI >= 0) {
            const lastNode = n.nodes[lastI];
            if (isOp(lastNode, 'br_if') && lastNode.opts.depth === 0) {
              const bVals = branchValues(lastNode);
              if (bVals.length === n.outputs.length && bVals.every((v, k) => v === n.outputs[k])) {
                const lastIdx = utils.Path._encode([...nPath, lastI]);
                tailLoopBranch.set(lastIdx, idx);
                loopTailSaved.add(idx);
              }
            }
          }
        }
        const saveState = (changed?: boolean[], drop = false) => {
          for (let i = outIdx.length - 1; i >= 0; i--) {
            if (outIdx[i] < 0) continue;
            if (!changed || changed[i]) ops.push({ TAG: 'local.set', data: BigInt(outIdx[i]) });
            else if (drop) ops.push({ TAG: 'drop' });
          }
        };
        // save arguments to state
        if (coalesceWasm) {
          ops.length = 0;
          const entryChanged = outIdx.map((lid, i) => lid >= 0 && !isSameLocal(argInstrs[i], lid));
          for (let i = 0; i < outIdx.length; i++) if (entryChanged[i]) pushOps(argInstrs[i]);
          saveState(entryChanged);
        } else if (!opts.wasmBlockType) {
          saveState();
        }
        ops.push({ TAG: n.kind, data: blockType, hoist: outIdx.filter((id) => id >= 0) });
        if (opts.wasmBlockType) saveState();
        for (let i = 0; i < n.nodes!.length; i++) {
          if (!n.nodes![i]) continue;
          pushOps(processNode(utils.Path._encode([...nPath, i])));
        }
        const returnedChanged = outChanged.map((id, i) => id || branched[i]);
        if (opts.wasmBlockType) {
          pushOps(n.outputs.flatMap((i) => getArg(i)));
        } else if (!loopTailSaved.has(idx)) {
          const exitInstrs = n.outputs.map((id, i) =>
            outIdx[i] >= 0 && outChanged[i] ? getArg(id) : undefined
          );
          const exitChanged = exitInstrs.map(
            (ins, i) => ins !== undefined && !isSameLocal(ins, outIdx[i])
          );
          for (let i = 0; i < n.outputs.length; i++) if (exitChanged[i]) pushOps(exitInstrs[i]!);
          saveState(exitChanged);
        }
        ops.push({ TAG: 'end' });
        // save returned state
        // Identity state slots are already in their locals; reassigning them only grows output.
        if (opts.wasmBlockType) saveState(returnedChanged, true);
        isVoid = true;
      }
    } else if (isOp(n, 'br_if', 'br')) {
      const pDepth = branchTarget(idx, n);
      const pNode = as(pDepth.node, 'block', 'loop');
      const outIdx = callIdx[pDepth.idx];
      const targetArgIds = blockArgIds(pDepth.idx, pNode);
      const len = n.args.length - (n.op === 'br_if' ? 1 : 0);
      // getArg returns either one instruction or an instruction list; normalize before scans.
      const asInstrs = (instrs: Instr | Instr[]) => (Array.isArray(instrs) ? instrs : [instrs]);
      const yieldInstrs = argInstrs.slice(0, len).map(asInstrs);
      const condInstr = n.op === 'br_if' ? asInstrs(argInstrs[argInstrs.length - 1]) : undefined;
      const pureBranchValue = (op: Instr) => op.TAG === 'local.get' || op.TAG.endsWith('.const');
      const guardBranch =
        opts.wasmBlockType &&
        opts.lowerWasm &&
        n.op === 'br_if' &&
        len > 4 &&
        yieldInstrs.every((instrs) => instrs.every(pureBranchValue));
      const changed = n.args
        .slice(0, len)
        .map(
          (id, i) =>
            outIdx[i] >= 0 &&
            !isBlockArg(id, pDepth.idx, i) &&
            !(opts.lowerWasm && !opts.wasmBlockType && isSameLocal(yieldInstrs[i], outIdx[i]))
        );
      const saveBranchState = (values: any[]) => {
        if (!opts.lowerWasm && parallelHazard(n.args.slice(0, len), targetArgIds, changed)) {
          const outTypes = getRetTypes(pNode.args);
          const tmp: number[] = [];
          for (let i = 0; i < outIdx.length; i++) {
            if (!changed[i]) continue;
            pushOps(values[i]);
            tmp[i] = getNextId(outTypes[i] as TypeName, false);
            ops.push({ TAG: 'local.set', data: BigInt(tmp[i]) });
          }
          for (let i = outIdx.length - 1; i >= 0; i--) {
            if (!changed[i]) continue;
            ops.push({ TAG: 'local.get', data: BigInt(tmp[i]) });
            ops.push({ TAG: 'local.set', data: BigInt(outIdx[i]) });
          }
          return;
        }
        for (let i = 0; i < outIdx.length; i++) if (changed[i]) pushOps(values[i]);
        for (let i = outIdx.length - 1; i >= 0; i--)
          if (changed[i]) ops.push({ TAG: 'local.set', data: BigInt(outIdx[i]) });
      };
      const passthrough = pDepth ? passthroughOut[pDepth.idx] : undefined;
      if (passthrough && branchValues(n).length === passthrough.length) {
        ops.length = 0; // remove yielded values; passthrough block has no result stack.
        if (n.op === 'br_if') pushOps(condInstr!);
        ops.push({ TAG: n.op, data: BigInt(n.opts.depth) });
      } else if (tailLoopBranch.has(idx)) {
        // Hoisted tail loop backedge: save state unconditionally (identical to fallthrough)
        // and execute a single conditional `br_if 0` with no guard block.
        ops.length = 0;
        if (!changed.includes(true)) {
          pushOps(condInstr!);
          ops.push({ TAG: 'br_if', data: _0n });
        } else {
          const overwrittenLocals = new Set<number>();
          for (let i = 0; i < len; i++)
            if (changed[i] && outIdx[i] >= 0) overwrittenLocals.add(outIdx[i]);
          const instrReadsOverwritten = (
            instrs: Instr | Instr[],
            seen = new Set<NodeIdx>()
          ): boolean => {
            if (Array.isArray(instrs)) return instrs.some((op) => instrReadsOverwritten(op, seen));
            if (!instrs) return false;
            if (instrs.TAG === 'local.get' && overwrittenLocals.has(Number(instrs.data)))
              return true;
            if (instrs.TAG === 'local.tee_cache' && !seen.has(instrs.idx)) {
              seen.add(instrs.idx);
              if (teeCache[instrs.idx] && !forcedEager.has(instrs.idx))
                return instrReadsOverwritten(teeCache[instrs.idx].ops, seen);
            }
            return false;
          };
          const condHazard = overwrittenLocals.size > 0 && instrReadsOverwritten(condInstr!);
          if (condHazard) {
            const condTmp = getNextId('i32', false);
            pushOps(condInstr!);
            ops.push({ TAG: 'local.set', data: BigInt(condTmp) });
            saveBranchState(yieldInstrs);
            ops.push({ TAG: 'local.get', data: BigInt(condTmp) });
            ops.push({ TAG: 'br_if', data: _0n });
          } else {
            saveBranchState(yieldInstrs);
            pushOps(condInstr!);
            ops.push({ TAG: 'br_if', data: _0n });
          }
        }
      } else if (!opts.wasmBlockType && n.op === 'br_if' && n.args.length > 1) {
        if (opts.wasmTee && !opts.lowerWasm)
          throw new Error('wasmTee not supported in non wasmBlockType');
        ops.length = 0; // remove args
        if (!changed.includes(true)) {
          pushOps(condInstr!);
          ops.push({ TAG: 'br_if', data: BigInt(n.opts.depth) });
          isVoid = true;
          return ops;
        }
        // Any tee_cache used inside the conditional guard must materialize before the guard
        // so later reads after the skipped branch still see an initialized local.
        for (let i = 0; i < len; i++) if (changed[i]) forceEagerTee(yieldInstrs[i]);
        // requires guard block
        ops.push({ TAG: 'block', data: 'void' }); // guard
        pushOps(condInstr!);
        ops.push({ TAG: 'i32.eqz' });
        ops.push({ TAG: 'br_if', data: _0n }); // skip assign+branch if cond==0
        saveBranchState(yieldInstrs);
        ops.push({ TAG: 'br', data: BigInt(n.opts.depth + 1) });
        ops.push({ TAG: 'end' });
      } else if (guardBranch) {
        // Guarding avoids pushing many pure branch values only to drop them when cond is false.
        ops.length = 0;
        ops.push({ TAG: 'block', data: 'void', hoist: [] });
        pushOps(condInstr!);
        ops.push({ TAG: 'i32.eqz' });
        ops.push({ TAG: 'br_if', data: _0n });
        for (const instrs of yieldInstrs) pushOps(instrs);
        ops.push({ TAG: 'br', data: BigInt(n.opts.depth + 1) });
        ops.push({ TAG: 'end' });
      } else {
        if (!opts.wasmBlockType) {
          if (n.op === 'br') {
            ops.length = 0;
            saveBranchState(yieldInstrs);
          } else {
            for (let i = outIdx.length - 1; i >= 0; i--)
              if (outIdx[i] >= 0) ops.push({ TAG: 'local.set', data: BigInt(outIdx[i]) });
          }
        }
        ops.push({ TAG: n.op, data: BigInt(n.opts.depth) });
        // won't eat wholes stack if condition failed: need to drop
        if (opts.wasmBlockType) for (let i = 0; i < len; i++) ops.push({ TAG: 'drop' });
      }
      isVoid = true;
    } else if (isOp(n, 'checkBounds')) {
      if (opts.lowerWasm)
        ops.push({ TAG: 'if', data: 'void' }, { TAG: 'unreachable' }, { TAG: 'end' });
      else ops.push({ TAG: 'checkBounds', data: n.opts.name });
      isVoid = true;
    } else if (isOp(n, 'fill')) {
      ops.push({ TAG: 'memory.fill', data: 0 });
      isVoid = true;
    } else if (isOp(n, 'copy')) {
      ops.push({ TAG: 'memory.copy', data: { src: 0, dst: 0 } });
      isVoid = true;
    } else {
      const fnNode = fn.getCurFn().node;
      console.error(fnNode.name, fn.ops.format());
      console.error('UNKNOWN NODE', idx, n, fn.ops.usedBy.get(idx), fn.ops.usedWeak.get(idx));
      throw new Error('processNode: unknown node');
    }
    if (!isVoid) {
      if (singleUser) {
        singleUsed[idx] = ops.slice();
        return []; // remember stack value, but do nothing
      }
      // NOTE: this is return type!
      let typeName = types.normType(types.nodeRetType(fn, fn.byIdx(idx)));
      const setId = getNextId(typeName as TypeName, false);
      if (
        opts.wasmTee &&
        canInline &&
        !isUsedByBlock[idx] &&
        // Multi-use v128 values materialize as local.set, not tee-cache: they are wide-block
        // members consumed via cheap gets, and inlining their producers into expression streams
        // measurably collapsed every v128-heavy kernel (chacha20 +8%, blake3 +6%, md5/ripemd
        // set->tee signature). 32-bit values keep tee-cache. typeName is post-normType, so
        // SIMD == 'v128' here (types.SIMDType.has(typeName) never matches). A 64-bit-lane
        // exception was probed and measured as noise (blake512/keccak +-0.2%), so the simple
        // rule stays.
        typeName !== 'v128'
      ) {
        // TODO: this is fragile and will break if tee is re-inlined again
        // Also, loops
        if (owners && owners.size && utils.Path.isSiblings(owners)) {
          ops.push({ TAG: 'local.tee', data: BigInt(setId) });
          teeCache[idx] = { varIdx: setId, ops: ops.slice() };
          teeType[idx] = typeName; // placement rule below routes on element width
          // Statement-level source marker: the expansion pass decides PLACEMENT per value —
          // sink the body to its first use (default tee behavior) or emit body+set here at the
          // source, off the consumers' critical path (rule #12 below). Placeholders/scheduling
          // are unaffected; a marker that stays lazy expands to nothing.
          return [{ TAG: 'local.tee_src', idx }];
        }
      }
      varIdx[idx] = setId;
      ops.push({ TAG: 'local.set', data: BigInt(setId) });
    }
    return ops;
  };
  let ops = processNode(fnNodeIdx);
  if (opts.wasmTee) {
    // We cannot know which consumer is first before linearization, so we insert tee here
    const teeUsed = new Set();
    const newOps: any[] = [];
    // Tee placement rule (#12): a NESTED-first-use tee value (first use inside another tee
    // body, invisible to the flat scan) emits eagerly — body+set at the source statement —
    // iff its chain is NOT extract-bottomed AND (it interleaves with an independent chain OR
    // is 64-bit typed). Everything else keeps the sink-to-first-use default. Mechanisms, each
    // measured (task log 2026-07-02):
    // - lazy-in-lazy chains compound the sink: the outer body drags the inner ever deeper
    //   into the consumer's critical path; one level of sinking is the wanted tee behavior.
    // - extract veto: a sunk extract_lane chain peels lanes off ONE live vector on demand;
    //   eager bursts k scalars live at source (sha1 +9.6% without the veto).
    // - interleave: >=2 independent chains serialize into contiguous mega-blocks under the
    //   sink (ripemd -13.9% recovered by eager); a lone serial chain is a fused stack
    //   expression the sink keeps intact (blake3 +1.45% when forced eager).
    // - i64: serial 64-bit chains measure eager-positive (poly1305 carries, blake512 G);
    //   serial i32 want the sink (sha1/md5/blake3). Width routing has v6/v128-tee precedent.
    const eagerIds = new Set<NodeIdx>();
    const src: Record<NodeIdx, number> = {};
    const first: Record<NodeIdx, number> = {};
    // Transitive boundary test: chains can reach extract_lane (vector->scalar) one or more tee
    // levels down (sha1 W-chain: only 16/241 nested bodies hold the extract directly). The sink
    // keeps one vector live instead of materializing the scalar fan-out early.
    const extractMemo: Record<NodeIdx, boolean> = {};
    const extractBottomed = (k: NodeIdx): boolean => {
      if (extractMemo[k] !== undefined) return extractMemo[k];
      extractMemo[k] = false; // cycle guard
      let res = teeCache[k].ops.some((op) => op.TAG.includes('extract_lane'));
      for (const r of collectTeeCache(teeCache[k].ops)) res = res || extractBottomed(r);
      extractMemo[k] = res;
      return res;
    };
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (op.TAG === 'local.tee_src') src[op.idx] = i;
      else if (op.TAG === 'local.tee_cache' && first[op.idx] === undefined) first[op.idx] = i;
    }
    // Interleave test in one interval check: topology puts X's descendants before src[X] and
    // its ancestors at or after src[parent(X)], so ANY marker strictly between the two belongs
    // to an independent chain.
    const chainParents: Record<NodeIdx, NodeIdx[]> = {};
    for (const y in teeCache)
      for (const r of collectTeeCache(teeCache[y].ops)) {
        if (!chainParents[r]) chainParents[r] = [];
        chainParents[r].push(y);
      }
    const markerPos: number[] = Object.values(src).sort((a, b) => a - b);
    const interleaved = (k: NodeIdx) => {
      let near = Infinity;
      for (const p of chainParents[k] || []) {
        const sp = src[p];
        if (sp !== undefined && sp > src[k]) near = Math.min(near, sp);
      }
      if (near === Infinity) return false;
      let a = 0;
      let b = markerPos.length;
      while (a < b) {
        const m = (a + b) >> 1;
        if (markerPos[m] <= src[k]) a = m + 1;
        else b = m;
      }
      return a < markerPos.length && markerPos[a] < near;
    };
    for (const k in src) {
      // Only NESTED-first-use values (first use inside another tee body) are candidates;
      // flat-first-use values keep the sink unconditionally (every eager slice of them
      // measured negative or neutral — see rule #12 header above).
      if (forcedEager.has(k)) {
        eagerIds.add(k);
        continue;
      }
      if (first[k] !== undefined) continue;
      if (!extractBottomed(k) && (teeType[k] === 'i64' || interleaved(k))) eagerIds.add(k);
    }
    const expandRec = (op: any): any[] => {
      if (op.TAG === 'local.tee_src') {
        const { varIdx, ops } = teeCache[op.idx];
        if (!eagerIds.has(op.idx)) return [];
        teeUsed.add(op.idx);
        const body = ops
          .slice(0, -1)
          .map((i) => expandRec(i))
          .flat();
        return [...body, { TAG: 'local.set', data: BigInt(varIdx) }];
      }
      if (op.TAG !== 'local.tee_cache') return [op];
      const { varIdx, ops } = teeCache[op.idx];
      if (teeUsed.has(op.idx)) return [{ TAG: 'local.get', data: BigInt(varIdx), info: 'first' }];
      else {
        teeUsed.add(op.idx);
        return ops.map((i) => expandRec(i)).flat();
      }
    };
    for (const op of ops) newOps.push(...expandRec(op));
    ops = newOps;
  }
  ops = peepholeInstrs(ops);

  const res = {
    inputs: fnNode.inputs.map((i) => types.normType(i)),
    outputs: getRetTypes(fnNode.outputs),
    export: fnNode.opts?.export !== false,
    locals,
    instructions: ops,
  };

  // console.log('------', this.name, res.inputs);
  // console.dir(ops, { depth: null });
  return res;
}
// Remove writes to locals that are never read anywhere in the function (Wasm target).
// Deleting dead local.tee keeps the stack value intact; dead local.set becomes drop;
// pure push+drop pairs (local.get / *.const followed by drop) are also stripped.
const pruneDeadLocals = (fn: any): void => {
  if (!fn.instructions) return;
  let instrs: any[] = fn.instructions;
  for (let pass = 0; pass < 4; pass++) {
    const reads = new Map<number, number>();
    for (const op of instrs) {
      if (op.TAG === 'local.get') {
        const id = Number(op.data);
        reads.set(id, (reads.get(id) || 0) + 1);
      }
    }
    const next: any[] = [];
    let changed = false;
    for (let i = 0; i < instrs.length; i++) {
      const op = instrs[i];
      if (op.TAG === 'local.tee' && !reads.get(Number(op.data))) {
        changed = true;
        continue;
      }
      if (op.TAG === 'local.set' && !reads.get(Number(op.data))) {
        next.push({ TAG: 'drop' });
        changed = true;
        continue;
      }
      if (
        op.TAG === 'drop' &&
        next.length > 0 &&
        (next[next.length - 1].TAG === 'local.get' || next[next.length - 1].TAG.endsWith('.const'))
      ) {
        next.pop();
        changed = true;
        continue;
      }
      next.push(op);
    }
    instrs = next;
    if (!changed) break;
  }
  fn.instructions = instrs;
};
// Share temporary local slots using structured-CFG dominance and loop-aware live intervals.
// Parameters and JS-hoisted block locals stay separate; when a function exceeds 128 locals,
// hot slots are sorted into the lowest indices so LEB128 local operands stay 1 byte.
const reuseLocals = (fn: any, lowerWasm = false): void => {
  if (!fn.instructions || !fn.locals) return;
  const base = fn.inputs.length;
  const types: string[] = fn.locals.flatMap((g: any) => Array(Number(g.count)).fill(g.type));
  if (!types.length) return;
  const instrs: any[] = fn.instructions;
  if (!lowerWasm) {
    // JS backend relies on per-region single-assignment `const` and helper split live sets.
    const spans = types.map((type, i) => ({
      type,
      id: base + i,
      start: -1,
      end: -1,
      region: -1,
      pinned: false,
    }));
    let region = 0;
    for (let i = 0; i < instrs.length; i++) {
      const op = instrs[i];
      for (const id of op.hoist || []) if (id >= base) spans[id - base].pinned = true;
      if (
        [
          'block',
          'loop',
          'if',
          'else',
          'end',
          'br',
          'br_if',
          'br_table',
          'return',
          'unreachable',
        ].includes(op.TAG)
      )
        region++;
      if (!['local.get', 'local.set', 'local.tee'].includes(op.TAG)) continue;
      const id = Number(op.data);
      if (id < base) continue;
      const span = spans[id - base];
      if (span.start < 0) {
        span.start = i;
        span.region = region;
        if (op.TAG === 'local.get') span.pinned = true;
      }
      span.end = i;
      if (span.region !== region) span.pinned = true;
    }
    const map = Array.from({ length: base }, (_, i) => i),
      assigned: string[] = [];
    for (const span of spans)
      if (span.pinned || span.start < 0) {
        map[span.id] = base + assigned.length;
        assigned.push(span.type);
      }
    const pools = new Map<string, { id: number; end: number }[]>();
    for (const span of spans
      .filter((s) => !s.pinned && s.start >= 0)
      .sort((a, b) => a.start - b.start)) {
      const key = `${span.region}:${span.type}`;
      if (!pools.has(key)) pools.set(key, []);
      const pool = pools.get(key)!;
      let slot = pool.find((s) => s.end < span.start);
      if (!slot) {
        slot = { id: base + assigned.length, end: span.end };
        assigned.push(span.type);
        pool.push(slot);
      }
      slot.end = span.end;
      map[span.id] = slot.id;
    }
    if (assigned.length === types.length) return;
    const groups: { type: string; count: number }[] = [];
    for (const type of assigned) {
      if (groups.at(-1)?.type === type) groups.at(-1)!.count++;
      else groups.push({ type, count: 1 });
    }
    fn.instructions = instrs.map((instr: any) => {
      const op = { ...instr };
      if (['local.get', 'local.set', 'local.tee'].includes(op.TAG))
        op.data = BigInt(map[Number(op.data)]);
      if (op.hoist) op.hoist = op.hoist.map((id: number) => map[id]);
      return op;
    });
    fn.locals = groups;
    return;
  }
  // Wasm target: build structured block tree for exact dominance and loop-aware live intervals.
  type BlockInfo = { id: number; parent: number; kind: string; start: number; end: number };
  const blocks: BlockInfo[] = [
    { id: 0, parent: -1, kind: 'root', start: 0, end: instrs.length - 1 },
  ];
  const blockStack: number[] = [0];
  const instrBlock = new Int32Array(instrs.length);
  const loops: BlockInfo[] = [];
  for (let i = 0; i < instrs.length; i++) {
    const tag = instrs[i].TAG;
    if (tag === 'block' || tag === 'loop' || tag === 'if') {
      const parent = blockStack[blockStack.length - 1];
      const b: BlockInfo = {
        id: blocks.length,
        parent,
        kind: tag,
        start: i,
        end: instrs.length - 1,
      };
      blocks.push(b);
      blockStack.push(b.id);
      instrBlock[i] = b.id;
    } else if (tag === 'else') {
      const thenId = blockStack.pop()!;
      blocks[thenId].end = i - 1;
      const b: BlockInfo = {
        id: blocks.length,
        parent: blocks[thenId].parent,
        kind: 'else',
        start: i,
        end: instrs.length - 1,
      };
      blocks.push(b);
      blockStack.push(b.id);
      instrBlock[i] = b.id;
    } else if (tag === 'end') {
      const cur = blockStack[blockStack.length - 1];
      instrBlock[i] = cur;
      if (blockStack.length > 1) {
        blockStack.pop();
        blocks[cur].end = i;
        if (blocks[cur].kind === 'loop') loops.push(blocks[cur]);
      }
    } else {
      instrBlock[i] = blockStack[blockStack.length - 1];
    }
  }
  const isAncestor = (anc: number, node: number) => {
    for (let cur = node; cur >= 0; cur = blocks[cur].parent) if (cur === anc) return true;
    return false;
  };
  const spans = types.map((type, i) => ({
    type,
    id: base + i,
    start: -1,
    end: -1,
    firstBlock: -1,
    dominatesAll: true,
    uses: 0,
  }));
  for (let i = 0; i < instrs.length; i++) {
    const op = instrs[i];
    if (op.TAG !== 'local.get' && op.TAG !== 'local.set' && op.TAG !== 'local.tee') continue;
    const id = Number(op.data);
    if (id < base || id - base >= spans.length) continue;
    const span = spans[id - base];
    const blk = instrBlock[i];
    span.uses++;
    if (span.start < 0) {
      span.start = i;
      span.firstBlock = blk;
      if (op.TAG === 'local.get') span.dominatesAll = false;
    } else if (span.dominatesAll && !isAncestor(span.firstBlock, blk)) {
      span.dominatesAll = false;
    }
    span.end = i;
  }
  // Extend non-dominating intervals to function entry and loop-crossing intervals over full loops.
  loops.sort((a, b) => a.end - a.start - (b.end - b.start));
  for (const span of spans) {
    if (span.start < 0) continue;
    if (!span.dominatesAll) span.start = 0;
    for (const lp of loops) {
      if (span.end < lp.start || span.start > lp.end) continue;
      if (span.start < lp.start || span.end > lp.end) {
        if (span.start < lp.start && span.end < lp.end) span.end = lp.end;
        if (span.start > lp.start && span.end > lp.end) span.start = lp.start;
      }
    }
  }
  const map = Array.from({ length: base }, (_, i) => i);
  const assigned: string[] = [];
  const slotUses: number[] = [];
  const pools = new Map<string, { slot: number; end: number }[]>();
  for (const span of spans) if (span.start < 0) map[span.id] = -1;
  for (const span of spans
    .filter((s) => s.start >= 0)
    .sort((a, b) => a.start - b.start || a.id - b.id)) {
    let pool = pools.get(span.type);
    if (!pool) pools.set(span.type, (pool = []));
    let chosen = pool.find((s) => s.end < span.start);
    if (!chosen) {
      chosen = { slot: assigned.length, end: span.end };
      assigned.push(span.type);
      slotUses.push(0);
      pool.push(chosen);
    }
    chosen.end = span.end;
    slotUses[chosen.slot] += span.uses;
    map[span.id] = base + chosen.slot;
  }
  // When local indices exceed 1-byte LEB128 (<128), put the most frequently referenced
  // locals in the lowest indices to save 1 byte per access and improve gzip compression.
  let finalAssigned = assigned;
  if (base + assigned.length > 128) {
    const order = assigned.map((_, i) => i).sort((a, b) => slotUses[b] - slotUses[a] || a - b);
    const slotRemap = new Array<number>(assigned.length);
    finalAssigned = new Array<string>(assigned.length);
    for (let newSlot = 0; newSlot < order.length; newSlot++) {
      const oldSlot = order[newSlot];
      slotRemap[oldSlot] = newSlot;
      finalAssigned[newSlot] = assigned[oldSlot];
    }
    for (let id = base; id < map.length; id++) {
      if (map[id] >= base) map[id] = base + slotRemap[map[id] - base];
    }
  }
  const unchanged =
    finalAssigned.length === types.length &&
    finalAssigned.every((t, i) => t === types[i]) &&
    map.every((m, id) => m === id);
  if (unchanged) return;
  const groups: { type: string; count: number }[] = [];
  for (const type of finalAssigned) {
    if (groups.at(-1)?.type === type) groups.at(-1)!.count++;
    else groups.push({ type, count: 1 });
  }
  fn.instructions = instrs.map((instr: any) => {
    // Positions can share an instruction object; never remap the same object twice.
    const op = { ...instr };
    if (op.TAG === 'local.get' || op.TAG === 'local.set' || op.TAG === 'local.tee')
      op.data = BigInt(map[Number(op.data)]);
    if (op.hoist) op.hoist = op.hoist.map((id: number) => map[id]).filter((id: number) => id >= 0);
    return op;
  });
  fn.locals = groups;
};

export const __TEST: Readonly<{ reuseLocals: typeof reuseLocals }> = /* @__PURE__ */ Object.freeze({
  reuseLocals,
});

const peepholeInstrs = (ops: any[]) => {
  const res = [];
  const intType = (tag: string) =>
    tag.startsWith('i32.') ? 'i32' : tag.startsWith('i64.') ? 'i64' : undefined;
  const cmpOps = 'eq ne lt_s ge_s lt_u ge_u gt_s le_s gt_u le_u'.split(' ');
  const invertCmp = (tag: string) => {
    const type = intType(tag);
    if (!type) return;
    const pos = cmpOps.indexOf(tag.slice(type.length + 1));
    return pos < 0 ? undefined : `${type}.${cmpOps[pos ^ 1]}`;
  };
  const narrowStoreMask = (tag: string) => {
    const type = intType(tag);
    if (!type) return;
    const op = tag.slice(type.length + 1);
    if (!op.startsWith('store')) return;
    const bits = Number(op.slice('store'.length));
    const width = type === 'i32' ? 32 : 64;
    if (!Number.isSafeInteger(bits) || bits <= 0 || bits >= width) return;
    return (1n << BigInt(bits)) - 1n;
  };
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    const next = ops[i + 1];
    const next2 = ops[i + 2];
    const next3 = ops[i + 3];
    const tag = op.TAG;
    const tag1 = next?.TAG;
    const tag2 = next2?.TAG;
    const tag3 = next3?.TAG;
    const type = intType(tag);
    const cmp = invertCmp(tag);
    const mask = tag2 && narrowStoreMask(tag2);
    const loadSplat =
      (tag === 'i32.load8_u' || tag === 'i32.load8_s') && tag1 === 'i8x16.splat'
        ? 'v128.load8_splat'
        : (tag === 'i32.load16_u' || tag === 'i32.load16_s') && tag1 === 'i16x8.splat'
          ? 'v128.load16_splat'
          : (tag === 'i32.load' && tag1 === 'i32x4.splat') ||
              (tag === 'f32.load' && tag1 === 'f32x4.splat')
            ? 'v128.load32_splat'
            : (tag === 'i64.load' && tag1 === 'i64x2.splat') ||
                (tag === 'f64.load' && tag1 === 'f64x2.splat')
              ? 'v128.load64_splat'
              : undefined;
    if (loadSplat) {
      // Single-use scalar load immediately splatted to a vector fuses into native load*_splat.
      res.push({ TAG: loadSplat, data: op.data });
      i++;
    } else if (type && tag === `${type}.const` && op.data == 0 && tag1 === `${type}.eq`) {
      res.push({ TAG: `${type}.eqz` });
      i++;
    } else if (cmp && tag1 === 'i32.eqz') {
      // Integer comparisons produce 0/1; float comparisons are excluded because NaN breaks inverse ordering.
      res.push({ ...op, TAG: cmp });
      i++;
    } else if (tag === 'i32.eqz' && tag1 === 'i32.eqz' && (tag2 === 'br_if' || tag2 === 'select')) {
      // In condition slots, `eqz(eqz(x))` has the same truthiness as `x` even when `x` is not 0/1.
      res.push(next2);
      i += 2;
    } else if (
      type &&
      tag === `${type}.const` &&
      tag1 === `${type}.and` &&
      tag2 === `${type}.const` &&
      tag3 === tag1
    ) {
      // Adjacent scalar masks compose; keeping both only burns const/and instructions.
      const data = BigInt(op.data) & BigInt(next2.data);
      res.push({ ...op, data: typeof op.data === 'bigint' ? data : Number(data) }, next);
      i += 3;
    } else if (
      type &&
      tag === `${type}.const` &&
      tag1 === `${type}.and` &&
      mask !== undefined &&
      BigInt(op.data) === mask
    ) {
      // Narrow stores already truncate the value, so a matching low-bit mask is dead.
      res.push(next2);
      i += 2;
    } else if (tag === 'local.set' && tag1 === 'local.get' && op.data === next.data) {
      // Final lowering often materializes reusable values as set/get; tee is the Wasm peephole form.
      res.push({ TAG: 'local.tee', data: op.data });
      i++;
    } else res.push(op);
  }
  return res;
};
const recordOpNgrams = (mod: string, fns: any[], opts: CompilerOpts, report: OpNgramReport) => {
  const label = opts.opNgramLabel || mod;
  const limit = opts.opNgramExamples || 0;
  const bump = (obj: Record<string, number>, key: string) => (obj[key] = (obj[key] || 0) + 1);
  const dataLabel = (data: any): string => {
    if (typeof data === 'number') return Object.is(data, -0) ? '-0' : `${data}`;
    if (data instanceof Uint8Array) return `[${Array.from(data).join(',')}]`;
    if (Array.isArray(data)) return `[${data.map(dataLabel).join(',')}]`;
    return `${data}`;
  };
  // Arithmetic peepholes depend on the immediate value, not just the const opcode.
  const opLabel = (op: any) =>
    op.TAG.endsWith('.const') ? `${op.TAG}(${dataLabel(op.data)})` : op.TAG;
  for (const fn of fns) {
    if (!Array.isArray(fn.instructions)) continue;
    const tags = fn.instructions.map(opLabel);
    const site = { module: mod, label, name: fn.name };
    report.functions.push({ ...site, ops: tags.length });
    for (const tag of tags) bump(report.ops, tag);
    for (let n = 2; n <= 4; n++)
      for (let i = 0; i <= tags.length - n; i++) {
        const key = tags.slice(i, i + n).join(' ');
        bump(report.ngrams, key);
        if (!report.examples || !limit) continue;
        const examples = report.examples[key] || (report.examples[key] = []);
        if (examples.length >= limit) continue;
        const context = tags.slice(Math.max(0, i - 2), i + n + 2);
        examples.push({ id: `${label}:${site.name}@${i}`, ...site, at: i, context });
      }
  }
};
/**
 * Validates that function has valid memory structure
 */
function checkFn(fn: ModuleGraph, final = false) {
  fn.ops.check();
  const memOps: Record<string, Record<string, { write?: NodeIdx; reads: NodeIdx[] }>> = {};
  const fmt = (n: Node) => fn.ops.opts.formatNode!(n);
  const getState = (name: string) => {
    const curFnIdx = fn.getCurFn().idx;
    if (!memOps[curFnIdx]) memOps[curFnIdx] = {};
    if (!memOps[curFnIdx][name]) memOps[curFnIdx][name] = { reads: [] };
    return memOps[curFnIdx][name];
  };
  const checkLoad = (node: Node, idx: NodeIdx, name: string) => {
    const ms = getState(name);
    if (ms.write !== undefined) {
      if (!(node.opts.strong || []).includes(utils.Path.normDepth(idx, ms.write))) {
        throw new Error(`check(${fmt(node)}): read without strong link on write`);
      }
      if (ms.reads.length) {
        throw new Error(`check(${fmt(node)}}): ms.write with non-empty reads`);
      }
    }
    ms.write = undefined;
    ms.reads.push(idx);
  };
  const checkStore = (node: Node, idx: NodeIdx, name: string) => {
    const ms = getState(name);
    if (ms.write !== undefined) {
      if (ms.reads.length) {
        throw new Error(`check(${fmt(node)}): ms.write with non-empty reads`);
      }
      if (!(node.opts.strong || []).includes(utils.Path.normDepth(idx, ms.write))) {
        console.error(fn.ops.format());
        console.error('NODE:', idx, node);
        console.error('MS', ms);
        throw new Error(`check(${fmt(node)}): no strong link on previous write`);
      }
    } else {
      for (const r of ms.reads) {
        if (!(node.opts.weak || []).includes(utils.Path.normDepth(idx, fn.ops.weak(r)))) {
          throw new Error(`check(${fmt(node)}): missing link on previous read`);
        }
      }
    }
    ms.write = idx;
    ms.reads = [];
  };
  fn.ops.iter((node, idx) => {
    if (node.kind !== 'op') return;
    if (node.op === 'virtual' && final) {
      //console.error('FORMAT', fn.ops.format());
      const usedBy = fn.ops.getUsedBy();
      console.error('NODE', idx, node);
      const users = Array.from(usedBy.get(idx) || []);
      console.error('USED BY', users);
      for (const u of users) console.error('USER', u, fn.ops.get(u));
      throw new Error('virtual node');
    }
    if (node.op.includes('atomic')) {
      for (const k in as(fn.ops.root, 'module').memory) checkStore(node, idx, k);
      return;
    }
    if (!['load', 'store', 'call', 'checkBounds', 'fill', 'copy', 'br', 'br_if'].includes(node.op))
      return;
    if (node.op === 'load') checkLoad(node, idx, node.opts.name);
    else if (node.op === 'checkBounds' && node.opts.name === 'doN1') {
      for (const k in as(fn.ops.root, 'module').memory) checkStore(node, idx, k);
    } else if (['store', 'fill', 'checkBounds'].includes(node.op))
      checkStore(node, idx, node.opts.name);
    else if (['call', 'br', 'br_if'].includes(node.op)) {
      for (const k in as(fn.ops.root, 'module').memory) checkStore(node, idx, k);
    } else if (node.op === 'copy') {
      checkStore(node, idx, node.opts.name);
      if (node.opts.srcName !== node.opts.name) checkLoad(node, idx, node.opts.srcName);
    }
  });
}
/**
 * Compiles a module into the shared lowered module representation.
 *
 * @param m - Source module definition.
 * @param opts - Compiler options. {@link CompilerOpts}
 * @returns Wasm module data, allocated memory metadata, and embedded imports.
 * @throws If module validation, lowering, or graph construction fails. {@link Error}
 * @example
 * ```js
 * import { Module } from '@awasm/compiler/module.js';
 * import { toMod } from '@awasm/compiler/codegen.js';
 *
 * const mod = new Module('demo')
 *   .fn('zero', [], 'u32', (f) => f.types.u32.const(0));
 * toMod(mod);
 * ```
 */
export function toMod(m: Module<any, any>, opts: CompilerOpts = {}): LoweredModule {
  if (!(m instanceof Module)) throw new TypeError(`"m" expected Module, got type=${typeof m}`);
  if (!P.utils.isPlainObject(opts))
    throw new TypeError(`"opts" expected object, got type=${typeof opts}`);
  let mod = m.clone();

  let maxLanes = 4;
  for (const fn of Object.values(mod.functions) as any) {
    if (fn.batch && fn.opts?.lanes > maxLanes) maxLanes = fn.opts.lanes;
  }
  let BATCH_SIZE = 1;
  if (opts.useSIMD) BATCH_SIZE *= maxLanes;
  if (opts.useThreads) BATCH_SIZE *= 10 * 1024;

  mod = workers.addBatch(mod, opts);
  if (opts.useThreads) mod = workers.addThreads(mod, opts);

  // For each memory segment we have stream of operations:
  // - read has strong link on previous write (if any)
  // - write has weak link on previous reads (all) OR strong link on previous write (if write,write)
  // This should create behavior:
  // - we can re-order reads and remove them
  // - write always exist and won't be removed from graph
  // - write position is always the same
  const layoutMemory = (entries: [string, any][]) => {
    const memory: Record<string, any> = {};
    const data: { offset: number; bytes: Uint8Array }[] = [];
    let memPos = 0;
    for (const [name, def] of entries) {
      if (def.kind) {
        if (memory[name]) throw new Error('memory already defined');
        const spec = def.opts.batch ? (array as any)(def, {}, BATCH_SIZE) : def;
        const { pos, opts, pre } = allocateMemSpec(memPos, spec);
        memory[name] = { ...opts, pre };
        if (def.init !== undefined) {
          if (def.init.length > opts.size)
            throw new RangeError(
              `memory "${name}" init length ${def.init.length} exceeds segment size ${opts.size}`
            );
          if (def.init.length > 0) data.push({ offset: opts.pos, bytes: new Uint8Array(def.init) });
        }
        memPos = pos;
      }
    }
    return { memory, data, memPos };
  };
  const memEntries = Object.entries(mod.memory) as [string, any][];
  let { memory, data, memPos } = layoutMemory(memEntries);
  // Node 22 V8 Liftoff miscompiles atomic ops at offsets >= 2^31.
  // If `_worker` would reach >= 2 GiB, place it first so worker atomics stay at low offsets.
  if (memory._worker && memory._worker.pos + memory._worker.size >= 0x80000000) {
    const workerEntry = memEntries.find(([name]) => name === '_worker')!;
    const reordered = [workerEntry, ...memEntries.filter(([name]) => name !== '_worker')];
    ({ memory, data, memPos } = layoutMemory(reordered));
  }
  const moduleNode = new ModuleGraph(mod.name, memory, mod, opts);
  const normFnTypes = (lst: TypeName[]) => {
    const res: ReturnType<typeof types.normType>[] = [];
    for (const t of lst) {
      if (opts.lowerU64Arg && (t === 'i64' || t === 'u64')) {
        // Imported functions are outside ModuleGraph, so their ABI has to be lowered here too.
        res.push('i32', 'i32');
      } else {
        res.push(types.normType(t));
      }
    }
    return res;
  };
  const normFnRetTypes = (ret: any) => {
    if (ret === 'void') return [];
    return normFnTypes(Array.isArray(ret) ? ret : [ret]);
  };
  const importFns: Record<string, any> = {};
  const importEmbed: js.ImportEmbed = { env: {} };
  for (const [name, fnDef] of Object.entries(mod.functions) as any) {
    if (fnDef.import) {
      importFns[name] = {
        inputs: normFnTypes(fnDef.inputs),
        outputs: normFnRetTypes(fnDef.outputs),
        module: fnDef.module,
      };
      if (fnDef.cb) {
        const mod = fnDef.module || 'env';
        if (!importEmbed[mod]) importEmbed[mod] = {};
        importEmbed[mod][name] = fnDef.cb.toString();
      }
      continue;
    }
    const fnIdx = moduleNode.addFn(name, fnDef);
    const fnNode = as(moduleNode.ops.get(fnIdx), 'function');
    for (const k in fnNode.embedFns) {
      const { inputs, outputs, cb } = fnNode.embedFns[k];
      importFns[k] = { inputs, outputs };
      importEmbed['env'][k] = cb;
    }
  }
  const fns = [];
  if (opts.useThreads)
    fns.push({ name: 'initWorkers', inputs: ['i32'], outputs: [], import: true });
  for (const name in importFns) fns.push({ name, ...importFns[name], import: true });
  moduleNode.rewrite(opts);
  fns.push(...moduleNode.toInstrs(opts));
  // A few lowering paths can leave final store/copy shapes after per-function emission; sweep once here too.
  for (const fn of fns) if (fn.instructions) fn.instructions = peepholeInstrs(fn.instructions);
  if (opts.lowerWasm && opts.optimize) for (const fn of fns) pruneDeadLocals(fn);
  // Always sort functions, so there are minimal changes in generated code
  for (const fn of fns) reuseLocals(fn, !!opts.lowerWasm);
  fns.sort((a, b) => a.name.localeCompare(b.name));
  // Read once because CompilerOpts may be supplied through a getter or Proxy.
  const opNgrams = opts.opNgrams;
  if (opNgrams) recordOpNgrams(mod.name, fns, opts, opNgrams);
  const wasmMod = {
    name: mod.name,
    memory: {
      size: memPos,
      export: true,
      import: opts.importMemory || opts.useThreads,
      maximum: opts.noMaximumLimit && !opts.useThreads ? undefined : memPos,
      shared: opts.useThreads,
    },
    ...(data.length ? { data } : {}),
    functions: fns as any,
  };
  return { wasmMod, memory, importEmbed };
}

/**
 * Compiles a module into a JavaScript wrapper containing embedded Wasm.
 *
 * @param m - Source module definition.
 * @param opts - Compiler options. {@link CompilerOpts}
 * @returns JavaScript source for the Wasm-backed wrapper.
 * @throws If module lowering or Wasm generation fails. {@link Error}
 * @example
 * ```js
 * import { Module } from '@awasm/compiler/module.js';
 * import { toWasm } from '@awasm/compiler/codegen.js';
 *
 * const mod = new Module('demo')
 *   .fn('zero', [], 'u32', (f) => f.types.u32.const(0));
 * toWasm(mod);
 * ```
 */
export function toWasm(m: Module, opts: CompilerOpts = {}): ReturnType<typeof js.wrapModule> {
  if (!(m instanceof Module)) throw new TypeError(`"m" expected Module, got type=${typeof m}`);
  if (!P.utils.isPlainObject(opts))
    throw new TypeError(`"opts" expected object, got type=${typeof opts}`);
  opts = { ...DefaultOpts, ...DefaultOptsWASM, ...opts };
  const { wasmMod, memory, importEmbed } = toMod(m, opts);
  // console.dir(wasmMod.functions, { depth: null, maxArrayLength: null });
  const jsCode = js.wrapWASM(wasmMod, wasm.createWasm(wasmMod), importEmbed, opts);
  return js.wrapModule(wasmMod, jsCode, memory, importEmbed, opts);
}

/**
 * Compiles a module into a pure JavaScript fallback wrapper.
 *
 * @param m - Source module definition.
 * @param opts - Compiler options. {@link CompilerOpts}
 * @returns JavaScript source for the fallback wrapper.
 * @throws If module lowering or JS generation fails. {@link Error}
 * @example
 * ```js
 * import { Module } from '@awasm/compiler/module.js';
 * import { toJs } from '@awasm/compiler/codegen.js';
 *
 * const mod = new Module('demo')
 *   .fn('zero', [], 'u32', (f) => f.types.u32.const(0));
 * toJs(mod);
 * ```
 */
export function toJs(m: Module, opts: CompilerOpts = {}): ReturnType<typeof js.wrapModule> {
  if (!(m instanceof Module)) throw new TypeError(`"m" expected Module, got type=${typeof m}`);
  if (!P.utils.isPlainObject(opts))
    throw new TypeError(`"opts" expected object, got type=${typeof opts}`);
  opts = { ...DefaultOpts, ...DefaultOptsJS, ...opts };
  const { wasmMod, memory, importEmbed } = toMod(m, opts);
  // console.dir(wasmMod.functions, { depth: null, maxArrayLength: null });
  const code = js.createJS(wasmMod, importEmbed, opts);
  return js.wrapModule(wasmMod, code, memory, importEmbed, opts);
}
