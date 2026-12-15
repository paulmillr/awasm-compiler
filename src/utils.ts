import * as P from 'micro-packed';

/** Extracts the element type from a readonly array. */
export type ElementOf<T> = T extends readonly (infer U)[] ? U : never;
/** Recursive nested-data helper used by APIs that accept trees of values. */
export type ND<T> = T | readonly ND<T>[];

export function aarray<T>(
  item: unknown,
  title: string,
  inner: (elm: T, title: string) => void = () => {}
): T[] {
  if (!Array.isArray(item))
    throw new TypeError(`"${title}" expected array, got type=${typeof item}`);
  for (let i = 0; i < item.length; i++) inner(item[i], `${title}[${i}]`);
  return item;
}

/** Generic type encompassing 8/16/32-byte arrays - but not 64-byte. */
// prettier-ignore
export type TypedArray = Int8Array | Uint8ClampedArray | Uint8Array |
  Uint16Array | Int16Array | Uint32Array | Int32Array;

/**
 * Recursively freezes an object graph in place.
 *
 * @param obj - Value to freeze.
 * @returns The same value after freezing every reachable array or object value.
 * @example
 * ```ts
 * deepFreeze({ a: [{ b: 1 }] });
 * ```
 */
export function deepFreeze<T>(obj: T): T {
  if (obj === null || typeof obj !== 'object' || isBytes(obj)) return obj;
  if (Object.isFrozen(obj)) return obj;
  Object.freeze(obj);
  if (Array.isArray(obj)) {
    for (const item of obj) deepFreeze(item);
  } else {
    for (const value of Object.values(obj)) deepFreeze(value);
  }
  return obj;
}

/**
 * Reinterprets a typed array as 32-bit words without copying.
 *
 * @param arr - Typed array whose backing buffer is reused.
 * @returns A `Uint32Array` view over complete 32-bit words in the same backing buffer region.
 * @example
 * ```js
 * u32(new Uint8Array([1, 0, 0, 0]));
 * ```
 */
export function u32(arr: TypedArray): Uint32Array {
  return new Uint32Array(arr.buffer, arr.byteOffset, Math.floor(arr.byteLength / 4));
}

/**
 * Creates a `DataView` over a typed array backing buffer region.
 *
 * @param arr - Typed array whose backing buffer is reused.
 * @returns A `DataView` spanning the same bytes as the input array.
 * @example
 * ```js
 * createView(new Uint8Array([1, 2, 3]));
 * ```
 */
export function createView(arr: TypedArray): DataView {
  return new DataView(arr.buffer, arr.byteOffset, arr.byteLength);
}

/**
 * Converts a byte alignment value into the WebAssembly memarg alignment exponent.
 *
 * @param addr - Power-of-two byte alignment.
 * @returns The base-2 exponent used by Wasm memory immediates.
 * @example
 * ```js
 * wasmAlign(16);
 * ```
 */
export function wasmAlign(addr: number): number {
  const u = addr >>> 0;
  if (u === 0) return addr >= 0 && Number.isSafeInteger(addr) ? 31 : 0;
  const lsb = u & -u;
  return Math.clz32(lsb) ^ 31;
}

/**
 * Clones ordinary data containers used by compiler graphs.
 *
 * @param value - Value to clone.
 * @returns A cloned value preserving the original outer shape.
 * @example
 * ```js
 * deepClone({ items: [1, 2, 3] });
 * ```
 */
export function deepClone<T>(value: T): T {
  // if (Array.isArray(value)) return value.map(deepClone) as T;
  // if (typeof value === 'object' && value !== null)
  //   return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, deepClone(v)])) as T;
  // return value;
  if (isBytes(value)) return value.slice() as T;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const src = value as unknown as any[];
    const n = src.length;
    const out = new Array(n);
    for (let i = 0; i < n; i++) {
      const v = src[i];
      out[i] = v && typeof v === 'object' ? deepClone(v) : v;
    }
    return out as unknown as T;
  }
  if (value instanceof Set) return new Set(value) as T;
  if (value instanceof Map) {
    const out = new Map();
    for (const [k, v] of value) out.set(k, v && typeof v === 'object' ? deepClone(v) : v);
    return out as T;
  }
  // plain object clone
  const src = value as unknown as Record<string, any>;
  const out: Record<string, any> = {};
  for (const k in src) {
    if (Object.prototype.hasOwnProperty.call(src, k)) {
      const v = src[k];
      out[k] = v && typeof v === 'object' ? deepClone(v) : v;
    }
  }
  return out as T;
}

const floatLE = (size: 4 | 8): P.CoderType<number> =>
  P.wrap({
    size,
    encodeStream(w, value) {
      const bytes = new Uint8Array(size);
      const view = P.utils.createView(bytes);
      // DataView is allowed to choose a NaN payload. Emit the WebAssembly
      // positive-canonical representation explicitly so constants are reproducible.
      if (Number.isNaN(value)) {
        if (size === 4) view.setUint32(0, 0x7fc00000, true);
        else {
          view.setUint32(0, 0, true);
          view.setUint32(4, 0x7ff80000, true);
        }
      } else if (size === 4) view.setFloat32(0, value, true);
      else view.setFloat64(0, value, true);
      w.bytes(bytes);
    },
    decodeStream(r) {
      const view = P.utils.createView(r.bytes(size));
      return size === 4 ? view.getFloat32(0, true) : view.getFloat64(0, true);
    },
    validate(value) {
      if (typeof value !== 'number')
        throw new TypeError(`f${size * 8}: expected number, got ${typeof value}`);
      if (size === 4 && Math.fround(value) !== value && !Number.isNaN(value))
        throw new Error(`f32: wrong value=${value}`);
      return value;
    },
  });

/** Little-endian IEEE-754 coder that accepts every binary32 NaN payload. */
export const F32LE: P.CoderType<number> = /* @__PURE__ */ floatLE(4);
/** Little-endian IEEE-754 coder that accepts every binary64 NaN payload. */
export const F64LE: P.CoderType<number> = /* @__PURE__ */ floatLE(8);

/**
 * Splits an array into contiguous chunks.
 *
 * @param a - Array-like input to split.
 * @param size - Positive chunk size.
 * @returns Array of chunks preserving input order.
 * @throws If `size` is not positive. {@link RangeError}
 * @example
 * ```js
 * chunks([1, 2, 3], 2);
 * ```
 */
export const chunks = <T>(a: readonly T[], size: number): T[][] => {
  const n = size | 0;
  if (n <= 0) throw new RangeError('size must be > 0');
  const out: T[][] = [];
  for (let i = 0; i < a.length; i += n) out.push(a.slice(i, i + n));
  return out;
};

/**
 * Splits bytes into full chunks using the historical padded stride rule.
 *
 * @param a - Bytes to split.
 * @param size - Positive byte length for each returned subarray.
 * @returns `Uint8Array` subarrays over the original buffer.
 * @throws If `size` is not positive. {@link RangeError}
 * @example
 * ```js
 * chunkBytes(new Uint8Array([1, 2, 3, 4]), 2);
 * ```
 */
export function chunkBytes(a: Uint8Array, size: number): Uint8Array[] {
  if (!isBytes(a)) throw new TypeError('"a" expected Uint8Array, got type=' + typeof a);
  if (size <= 0) throw new RangeError('size must be > 0');
  const full = Math.floor(a.length / size); // number of full chunks (floor)
  const paddedChunkSize = Math.floor(a.length / full);
  const res = [];
  for (let i = 0, pos = 0; i < full; i++) {
    res.push(a.subarray(pos, pos + size));
    pos += paddedChunkSize;
  }
  return res;
}

/**
 * Creates an integer sequence from `0` to `length - 1`.
 *
 * @param length - Number of entries to create.
 * @returns Sequential zero-based numbers.
 * @example
 * ```js
 * seq(3);
 * ```
 */
export const seq = (length: number): number[] => Array.from({ length }, (_, i) => i);

/**
 * Copies an object while dropping selected keys.
 *
 * @param obj - Source object.
 * @param keys - Keys to remove from the copy.
 * @returns A shallow object copy without the selected keys.
 * @example
 * ```js
 * omit({ a: 1, b: 2 }, 'a');
 * ```
 */
export function omit<T extends object, K extends keyof T>(
  obj: T,
  ...keys: readonly K[]
): Omit<T, K> {
  if (!P.utils.isPlainObject(obj))
    throw new TypeError('"obj" expected object, got type=' + typeof obj);
  return Object.fromEntries(Object.entries(obj).filter(([k]) => !keys.includes(k as K))) as Omit<
    T,
    K
  >;
}

/**
 * Returns the last array element.
 *
 * @param xs - Non-empty array.
 * @returns Final element of `xs`.
 * @throws If the array is empty. {@link Error}
 * @example
 * ```js
 * last([1, 2, 3]);
 * ```
 */
export function last<T>(xs: T[]): T {
  if (xs.length === 0) throw new Error('last(): empty array');
  return xs[xs.length - 1];
}

/** Name-based encoder for fixed-order tuples. */
/**
 * Rounds a byte position up to an alignment boundary.
 *
 * @param pos - Byte position to align.
 * @param alignment - Positive byte alignment, defaulting to the v128-friendly 16-byte boundary.
 * @returns The next byte position divisible by `alignment`.
 * @example
 * ```js
 * align(17, 16);
 * ```
 */
export const align = (pos: number, alignment: number = 16): number =>
  Math.ceil(pos / alignment) * alignment;

function retryIfChanged(fn: () => boolean) {
  let changed = false;
  for (;;) {
    if (fn()) changed = true;
    else break;
  }
  return changed;
}

/** Shape encoder returned by `Shape`. */
export type ShapeCoder<T> = {
  /**
   * Extracts a shape and flat leaf values from nested input.
   *
   * @param input - Nested input value.
   * @returns Shape plus flat leaf values.
   */
  decode<S>(input: S): { shape: unknown; flat: T[] };
  /**
   * Rebuilds nested input from a shape and flat leaf values.
   *
   * @param shape - Shape produced by `decode`.
   * @param flat - Flat leaf values.
   * @returns Rebuilt nested input.
   */
  encode<S>(shape: unknown, flat: readonly T[]): S;
  /**
   * Checks that a candidate value matches a previously decoded shape.
   *
   * @param shape - Shape produced by `decode`.
   * @param candidate - Value to compare against the shape.
   * @returns Whether the candidate has the same shape.
   */
  validate(shape: unknown, candidate: unknown): boolean;
};
/**
 * Encodes nested arrays and plain objects into a reusable shape plus a flat value list.
 *
 * @param isVal - Predicate deciding which values are leaves in the shape.
 * @returns Shape coder with decode, encode, and validation helpers.
 * @example
 * ```js
 * const s = Shape((x): x is number => typeof x === 'number');
 * s.decode([1, { a: 2 }]);
 * ```
 */
export const Shape = <T>(isVal: (val: unknown) => val is T): ShapeCoder<T> => {
  if (typeof isVal !== 'function')
    throw new TypeError(`"isVal" expected function, got type=${typeof isVal}`);
  const isPlain = (o: unknown): o is Record<string, unknown> =>
    !!o && Object.getPrototypeOf(o) === Object.prototype;
  type Flat = T[];
  type Collapsed = { shape: unknown; flat: Flat };
  return {
    decode<S>(input: S): Collapsed {
      const flat: Flat = [];
      const walkShape = (x: unknown): unknown => {
        if (isVal(x)) {
          const i = flat.length;
          flat.push(x);
          return i;
        }
        if (Array.isArray(x)) return x.map(walkShape);
        if (isPlain(x)) {
          const out: Record<string, unknown> = {};
          for (const k of Object.keys(x)) out[k] = walkShape((x as any)[k]);
          return out;
        }
        // Non-plain object that wasn't accepted by isVal -> force explicit decision
        if (x && typeof x === 'object')
          throw new Error(
            `Unsupported container (not plain obj/array) at ${Object.prototype.toString.call(x)}; make isVal accept it to treat as leaf.`
          );
        // Primitives not accepted by isVal
        throw new Error(`Value not accepted by isVal: ${String(x)}`);
      };
      return { shape: walkShape(input), flat };
    },
    encode<S>(shape: unknown, flat: readonly T[]): S {
      aarray(flat, 'flat');
      const walkShape = (s: unknown): unknown => {
        if (typeof s === 'number' && Number.isInteger(s)) {
          if (s < 0 || s >= flat.length) throw new Error(`Index out of range: ${s}`);
          return flat[s];
        }
        if (Array.isArray(s)) return s.map(walkShape);
        if (isPlain(s)) {
          const out: Record<string, unknown> = {};
          for (const k of Object.keys(s)) out[k] = walkShape((s as any)[k]);
          return out;
        }
        throw new Error('Shape contains unsupported node (expect number/array/plain-object).');
      };
      return walkShape(shape) as S;
    },
    validate(shape: unknown, candidate: unknown): boolean {
      const v = (s: unknown, c: unknown): boolean => {
        if (typeof s === 'number' && Number.isInteger(s)) return isVal(c);
        if (Array.isArray(s)) {
          if (!Array.isArray(c) || s.length !== c.length) return false;
          for (let i = 0; i < s.length; i++) if (!v(s[i], c[i])) return false;
          return true;
        }
        if (isPlain(s)) {
          if (!isPlain(c)) return false;
          const ks = Object.keys(s),
            kc = Object.keys(c);
          if (ks.length !== kc.length) return false;
          for (const k of ks) if (!kc.includes(k) || !v((s as any)[k], (c as any)[k])) return false;
          return true;
        }
        return false;
      };
      return v(shape, candidate);
    },
  };
};

type PathDecoded = { path: number[]; mask: number };
type PathParent = { parent: string; current: number; mask: number };
type PathScan = { split: number; mask: number };
type PathAPI = {
  cache: {
    decode: Map<string, PathDecoded>;
    parent: Map<string, PathParent>;
    noFlags: Map<string, string>;
  };
  encode(path: number[], mask?: number): string;
  _encode(path: number[], mask?: number): string;
  _scanSuffix(token: string): PathScan;
  _setFlagsOnBase(base: string, mask: number): string;
  _base(token: string): string;
  _depth(token: string): number;
  _hasFlag(token: string, flag: string): boolean;
  decode(token: string): PathDecoded;
  getFlags(flags: string[]): number;
  addFlags(token: string, toAdd?: number): string;
  stripFlags(token: string, remove?: Iterable<string>): string;
  parent(token: string): PathParent;
  cmp(a: string, b: string): number;
  merge(...args: string[]): Set<string>;
  isParent(parent: string, child: string): boolean;
  mapParent(oldParent: string, newParent: string, child: string): string;
  normDepth(cur: string, n: string): string;
  addFlagsFrom(idx: string, from: string): string;
  cleanCache(): void;
};

/**
 * Utilities for human-readable `TreeDAG` node path strings.
 *
 * @example
 * ```js
 * const token = Path.encode([1, 2], Path.getFlags(['weak']));
 * Path.decode(token);
 * ```
 */
export const Path: PathAPI = /* @__PURE__ */ deepFreeze({
  // TODO: Those are unbound, works for now, worth cleaning after
  cache: {
    decode: /* @__PURE__ */ new Map() as Map<string, PathDecoded>,
    parent: /* @__PURE__ */ new Map() as Map<string, PathParent>,
    noFlags: /* @__PURE__ */ new Map() as Map<string, string>,
  },
  _encode(path: number[], mask: number = 0): string {
    const base = path.join('.');
    return mask & 1 ? `${base}w` : base;
  },
  encode(path: number[], mask: number = 0): string {
    if (!Array.isArray(path)) throw new Error('Path.encode: path must be non-empty number[]');
    for (const n of path)
      if (!Number.isSafeInteger(n) || n < 0) throw new Error('Path.encode: bad segment');
    return this._encode(path, mask);
  },
  _scanSuffix(token: string): { split: number; mask: number } {
    if (token.endsWith('w')) return { split: token.length - 1, mask: 1 };
    return { split: token.length, mask: 0 };
  },
  _setFlagsOnBase(base: string, mask: number): string {
    return mask & 1 ? `${base}w` : base;
  },
  _base(token: string): string {
    return token.endsWith('w') ? token.slice(0, -1) : token;
  },
  _depth(token: string): number {
    const split = token.endsWith('w') ? token.length - 1 : token.length;
    if (!split) return 0;
    let res = 1;
    for (let i = 0; i < split; i++) if (token[i] === '.') res++;
    return res;
  },
  _hasFlag(token: string, flag: string) {
    return flag === 'weak' && token.endsWith('w');
  },
  decode(token: string): { path: number[]; mask: number } {
    if (typeof token !== 'string')
      throw new TypeError(`"token" expected string, got type=${typeof token}`);
    const hit = this.cache.decode.get(token);
    if (hit) return hit;
    const { split, mask } = this._scanSuffix(token);
    const base = token.slice(0, split);
    const path: number[] = [];
    if (base) {
      const parts = base.split('.');
      for (let i = 0; i < parts.length; i++) {
        const s = parts[i],
          n = Number(s);
        if (!Number.isSafeInteger(n) || n < 0 || String(n) !== s)
          throw new Error(`Path.decode: bad segment '${s}'`);
        path.push(n);
      }
    }
    const res = { path, mask };
    this.cache.decode.set(token, res);
    return res;
  },
  getFlags(flags: string[]): number {
    return flags.includes('weak') ? 1 : 0;
  },
  addFlags(token: string, toAdd: number = 0): string {
    return toAdd & 1 ? (token.endsWith('w') ? token : `${token}w`) : token;
  },
  stripFlags(token: string, remove?: Iterable<string>): string {
    if (!remove) {
      let res = this.cache.noFlags.get(token);
      if (res) return res;
      res = this._base(token);
      this.cache.noFlags.set(token, res);
      return res;
    }
    for (const f of remove) if (f === 'weak') return this._base(token);
    return token;
  },
  parent(token: string): { parent: string; current: number; mask: number } {
    const hit = this.cache.parent.get(token);
    if (hit) return hit;
    const { split, mask } = this._scanSuffix(token);
    if (split === 0) throw new Error('Path.parent: root has no parent'); // only '' case
    const dot = token.lastIndexOf('.', split - 1);
    let parent: string, current: number;
    if (dot < 0) {
      parent = '';
      current = Number(token.slice(0, split));
    } else {
      parent = token.slice(0, dot); // exact base substring (no flags)
      current = Number(token.slice(dot + 1, split));
    }
    const res = { parent, current, mask };
    this.cache.parent.set(token, res);
    return res;
  },
  // numeric lexicographic order
  cmp(a: string, b: string): number {
    const pa = this.decode(a).path;
    const pb = this.decode(b).path;
    const n = Math.min(pa.length, pb.length);
    for (let i = 0; i < n; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
    // prefix comes first
    if (pa.length !== pb.length) return pa.length < pb.length ? -1 : 1;
    return 0;
  },
  merge(...args: string[]): Set<string> {
    const buckets: Record<string, number> = Object.create(null);
    for (const tok of args) {
      const { split, mask } = this._scanSuffix(tok);
      const base = tok.slice(0, split);
      buckets[base] = (buckets[base] ?? 1) & mask;
    }
    const out = new Set<string>();
    for (const base in buckets) out.add(this._setFlagsOnBase(base, buckets[base]));
    return out;
  },
  // Returns true if 'child' is inside of 'parent' at any level
  // Self is not parent of itself.
  isParent(parent: string, child: string): boolean {
    const p = this._base(parent);
    const c = this._base(child);
    if (p === '') return c !== '';
    return c.length > p.length && c.startsWith(p) && c[p.length] === '.';
  },
  mapParent(oldParent: string, newParent: string, child: string): string {
    const oldBase = this._base(oldParent);
    const newBase = this._base(newParent);
    const { split, mask } = this._scanSuffix(child);
    const childBase = child.slice(0, split);
    if (oldBase && childBase !== oldBase && !childBase.startsWith(oldBase + '.'))
      throw new Error(`wrong child=${child} (old=${oldParent} new=${newParent})`);
    let suffix = childBase;
    if (oldBase) suffix = childBase === oldBase ? '' : childBase.slice(oldBase.length + 1);
    // Mapping into root must not retain the separator that followed the old parent.
    const base = newBase && suffix ? `${newBase}.${suffix}` : newBase || suffix;
    return this._setFlagsOnBase(base, mask);
  },
  normDepth(cur: string, n: string): string {
    const c = Path.decode(cur);
    const o = Path.decode(n);
    const clen = c.path.length,
      olen = o.path.length;
    let i = 0;
    while (i < clen && i < olen && c.path[i] === o.path[i]) i++;
    if (i === olen) return n; // n is ancestor or same
    if (i === clen && clen < olen)
      // cur is ancestor of n
      return Path._encode(o.path.slice(0, clen), o.mask);
    // diverged somewhere before the end of either path:
    // normalize n to its node just under the divergence (e.g., 55.32 from 55.32.163)
    return Path._encode(o.path.slice(0, i + 1), o.mask);
  },
  addFlagsFrom(idx: string, from: string) {
    return from.endsWith('w') && !idx.endsWith('w') ? `${idx}w` : idx;
  },
  cleanCache() {
    this.cache.decode.clear();
    this.cache.noFlags.clear();
    this.cache.parent.clear();
  },
});

/** Node shape accepted by `TreeDAG`, optionally carrying child nodes. */
export type TreeNode<T> = T & {
  nodes?: (TreeNode<T> | undefined)[];
};
type Subgraph<T> = TreeNode<T> & {
  nodes: (TreeNode<T> | undefined)[];
};
/** Mapping from old path tokens to rewritten path tokens. */
export type TreeMapping = Map<string, string>;
const EMPTY_MAP: TreeMapping = /* @__PURE__ */ new Map();
/** Callback used by graph rewrite passes to replace one node path with another. */
export type Rewrite<T> = (node: TreeNode<T>, idx: string) => string | undefined;
type AddCacheMatch<T> = (node: TreeNode<T>, idx: string) => boolean;
/** Callback bag that tells `TreeDAG` how to inspect and rewrite user node payloads. */
export type TreeDAGOpts<T> = {
  /**
   * Formats a node for debug output and graph snapshots.
   *
   * @param node - Node to render.
   * @returns Human-readable node label.
   */
  formatNode?: (node: TreeNode<T>) => string;
  /**
   * Rewrites node edge references after graph compaction or explicit remapping.
   *
   * @param g - Graph that owns the node.
   * @param node - Node whose edges are rewritten.
   * @param mapping - Old path to new path mapping.
   * @param partial - Whether missing mapping entries may be left unchanged.
   */
  mapEdges: (g: TreeDAG<T>, node: TreeNode<T>, mapping: TreeMapping, partial: boolean) => void;
  /**
   * Decides whether an edge should keep a child node reachable.
   *
   * @param parent - Parent node that owns the edge.
   * @param node - Candidate child node.
   * @param idx - Path of the candidate child.
   * @param flags - Edge flags collected for the path.
   * @returns `true` when the child should be treated as used.
   */
  isUsed?: (parent: TreeNode<T>, node: TreeNode<T>, idx: string, flags: Set<string>) => boolean;
  /**
   * Returns child path references for a node.
   *
   * @param node - Node whose outgoing edges are inspected.
   * @param idx - Path of the inspected node.
   * @returns Child path tokens, with `undefined` for empty edge slots.
   */
  getEdges: (node: TreeNode<T>, idx: string) => (string | undefined)[];
  /**
   * Returns node-local flags that affect rewrite and reachability policy.
   *
   * @param node - Node whose flags are inspected.
   * @returns Flag names or empty slots.
   */
  getFlags: (node: TreeNode<T>) => (string | undefined)[];
  /**
   * Returns a construction-cache key for nodes that should be unique within one subgraph scope.
   *
   * @param node - Node whose construction identity is inspected.
   * @param idx - Current or predicted path of the node.
   * @returns Scope-local construction key or `undefined` when the node is not cacheable.
   */
  getAddKey?: (node: TreeNode<T>, idx: string) => string | undefined;
};
/**
 * Core compiler graph structure for nested directed acyclic graphs.
 *
 * Applies rewrites with reverse edge caches, computes topological order, and removes unreachable
 * nodes.
 *
 * @param root - Root graph node.
 * @param opts - Node inspection and edge rewriting callbacks. {@link TreeDAGOpts}
 * @example
 * ```js
 * const root = { name: 'root', nodes: [{ name: 'leaf' }] };
 * const dag = new TreeDAG(root, {
 *   mapEdges() {},
 *   getEdges: () => [],
 *   getFlags: () => [],
 * });
 * dag.get('');
 * ```
 */
export class TreeDAG<T> {
  opts: TreeDAGOpts<T>;
  root: TreeNode<T>;
  stack: string[]; // we are cursor at same time to simplify '.add'
  private stackNodes: TreeNode<T>[];
  stableId = 0;
  version = 0;
  usedBy: Map<string, Set<string>>;
  usedWeak: Map<string, Set<string>>;
  addCache: Map<string, Map<string, string>>;
  cache: {
    edges: Map<string, Set<string>>;
    edgesRec: Map<string, Set<string>>;
    flags: Map<string, Set<string>>;
  };
  debug: boolean;
  private dirtyScopes: Set<string>;
  private dirtyAddScopes: Set<string>;
  constructor(root: TreeNode<T>, opts: TreeDAGOpts<T>) {
    this.root = root;
    this.opts = opts;
    this.stack = [''];
    this.stackNodes = [this.root];
    this.usedBy = new Map();
    this.usedWeak = new Map();
    this.addCache = new Map();
    this.debug = false;
    this.dirtyScopes = new Set();
    this.dirtyAddScopes = new Set();
    this.cache = {
      edges: new Map(),
      edgesRec: new Map(),
      flags: new Map(),
    };
  }
  private removeCachedAdd(idx: string) {
    for (const scope of this.addCache.values()) {
      for (const [key, val] of scope) if (val === idx) scope.delete(key);
    }
  }
  private dirtyAddScope(idx: string) {
    this.addCache.delete(idx);
    this.dirtyAddScopes.add(idx);
  }
  private dirtyAddParent(idx: string) {
    if (idx === '') return;
    this.dirtyAddScope(Path.parent(idx).parent);
  }
  private rebuildAddCache(parentIdx: string, current?: TreeNode<T>) {
    const sg = current || this.get(parentIdx);
    if (!this.isSubgraph(sg)) throw new Error('add: current path is not a subgraph');
    const scoped = new Map<string, string>();
    if (this.opts.getAddKey) {
      for (let i = 0; i < sg.nodes.length; i++) {
        const child = sg.nodes[i];
        if (child === undefined) continue;
        const idx = parentIdx ? `${parentIdx}.${i}` : `${i}`;
        const key = this.opts.getAddKey(child, idx);
        if (key === undefined || scoped.has(key)) continue;
        scoped.set(key, idx);
      }
    }
    this.addCache.set(parentIdx, scoped);
    return { scoped };
  }
  private isSubgraph(node: TreeNode<T>): node is Subgraph<T> {
    return node.nodes && Array.isArray(node.nodes) ? true : false;
  }
  private assertPath(path: number[], allowRoot = true) {
    if (!Array.isArray(path)) throw 'isPath: not an array';
    if (!allowRoot && path.length === 0) throw new Error('get: empty path');
    for (const i of path) if (!Number.isSafeInteger(i)) throw new Error('isPath: not a number');
  }
  private getPathStack(
    path: number[],
    allowRoot = true,
    allowEmpty = false
  ): { idx: string; node: TreeNode<T> }[] {
    this.assertPath(path, allowRoot);
    const stack = [{ node: this.root, idx: '' }];
    if (path.length === 0) return stack;
    for (let depth = 0; depth < path.length; depth++) {
      let cur = last(stack).node;
      if (!this.isSubgraph(cur))
        throw new Error('non subgraph at ' + path.slice(0, depth).join('/'));
      const i = path[depth];
      cur = cur.nodes![i]!;
      if (cur === undefined && !allowEmpty)
        throw new Error(`get: removed node at ${path.slice(0, depth + 1).join('/')}`);
      stack.push({ idx: Path._encode(path.slice(0, depth + 1)), node: cur });
    }
    return stack;
  }
  private getPath(path: number[], allowRoot = true, allowEmpty = false) {
    // This is slower, but more general:
    // return last(this.getPathStack(path, allowRoot, allowEmpty)).node;
    this.assertPath(path, allowRoot);
    // path = this.resolvePath(idx);
    // synthetic root container as a Node2-like object
    let cur = this.root;
    if (path.length === 0) return cur;
    for (let depth = 0; depth < path.length; depth++) {
      if (!this.isSubgraph(cur))
        throw new Error('non subgraph at ' + path.slice(0, depth).join('/'));
      const i = path[depth];
      cur = cur.nodes![i]!;
      if (cur === undefined && !allowEmpty)
        throw new Error(`get: removed node at ${path.slice(0, depth + 1).join('/')}`);
    }
    return cur!;
  }
  weak(idx: string): string {
    return Path.addFlags(idx, 1);
  }
  exists(idx: string): boolean {
    const { path } = Path.decode(idx);
    const res = this.getPath(path, false, true);
    return res !== undefined;
  }
  private getMaybe(idx: string): TreeNode<T> | undefined {
    return this.getPath(Path.decode(idx).path, false, true);
  }
  get(idx: string): TreeNode<T> {
    const { path } = Path.decode(idx);
    return this.getPath(path);
  }
  getStack(idx: string): { idx: string; node: TreeNode<T> }[] {
    const { path } = Path.decode(idx);
    return this.getPathStack(path);
  }
  enter(idx: string) {
    const node = this.get(idx);
    if (!this.isSubgraph(node)) throw new Error('enter: target is not a subgraph: ' + idx);
    this.stack.push(idx);
    this.stackNodes.push(node);
  }
  exit() {
    this.stack.pop();
    this.stackNodes.pop();
    if (!this.stack.length || !this.stackNodes.length)
      throw new Error('empty stack (already at root)');
  }
  scope(idx: string, cb: () => void) {
    this.enter(idx);
    // If graph construction fails, the tree is not restartable; keep the stack for debugging.
    cb();
    this.exit();
  }
  private scopeKnown(idx: string, node: TreeNode<T>, cb: () => void) {
    if (!this.isSubgraph(node)) throw new Error('enter: target is not a subgraph: ' + idx);
    this.stack.push(idx);
    this.stackNodes.push(node);
    cb();
    this.exit();
  }
  // Cache hooks
  private invalidateEdgeCaches(idx: string) {
    // per-node cache
    this.cache.edges.delete(idx);
    //this.cache.edgesRec.delete(idx);
  }
  private onAdd(idx: string, node?: TreeNode<T>, edges?: (string | undefined)[], markDirty = true) {
    if (!node && !edges) throw new Error('onRemove: need node or edges');
    this.version++;
    const raw = edges ? edges : this.opts.getEdges(node!, idx);
    //console.log('onAdd', idx, node);
    for (const e of raw) {
      if (typeof e !== 'string') continue;
      const isWeak = Path._hasFlag(e, 'weak');
      const edge = Path.stripFlags(e);
      const cache = isWeak ? this.usedWeak : this.usedBy;
      let s = cache.get(edge);
      if (s === undefined) {
        s = new Set();
        cache.set(edge, s);
      }
      s.add(idx);
    }
    this.invalidateEdgeCaches(idx);
    if (!markDirty) return;
    const src = Path.decode(idx).path as number[];
    for (const e of raw) {
      if (typeof e !== 'string') continue;
      const base = Path.stripFlags(e);
      if (Path.cmp(idx, base) > -1) continue;
      const dst = Path.decode(base).path as number[];
      let i = 0;
      const n = Math.min(src.length, dst.length);
      while (i < n && src[i] === dst[i]) i++;
      this.dirtyScopes.add(Path._encode(src.slice(0, i)));
    }
  }
  private onRemove(idx: string, node?: TreeNode<T>, edges?: (string | undefined)[]) {
    if (!node && !edges) throw new Error('onRemove: need node or edges');
    this.version++;
    const raw = edges ? edges : this.opts.getEdges(node!, idx);
    for (const e of raw) {
      if (typeof e !== 'string') continue;
      const isWeak = Path._hasFlag(e, 'weak');
      const edge = Path.stripFlags(e);
      const cache = isWeak ? this.usedWeak : this.usedBy;
      const s = cache.get(edge);
      if (s !== undefined) s.delete(idx);
    }
    this.invalidateEdgeCaches(idx);
  }
  // /Cache hooks
  add(node: TreeNode<T>, parent?: string, key?: string, isMatch?: AddCacheMatch<T>): string {
    const parentIdx = parent ? parent : this.stack[this.stack.length - 1];
    // Hot construction calls add to the current scope; keep the node on the stack to avoid
    // decoding and walking the same parent path for every op in large generated modules.
    const sg = parent
      ? this.getPath(Path.decode(parentIdx).path, true)
      : this.stackNodes[this.stackNodes.length - 1];
    if (!this.isSubgraph(sg)) throw new Error('add: current path is not a subgraph');
    const idx = parentIdx ? `${parentIdx}.${sg.nodes.length}` : `${sg.nodes.length}`;
    // Direct add sites participate in construction CSE too; otherwise rewrite helpers can bypass it.
    const addKey = key === undefined ? this.opts.getAddKey?.(node, idx) : key;
    if (addKey !== undefined) {
      const rebuilt = this.dirtyAddScopes.has(parentIdx)
        ? this.rebuildAddCache(parentIdx, sg)
        : undefined;
      if (rebuilt) this.dirtyAddScopes.delete(parentIdx);
      const scoped = rebuilt?.scoped || this.addCache.get(parentIdx);
      const cached = scoped?.get(addKey);
      const cachedNode = cached === undefined ? undefined : this.getMaybe(cached);
      if (cachedNode !== undefined && (!isMatch || isMatch(cachedNode, cached!))) return cached!;
      if (cached !== undefined) scoped!.delete(addKey);
    }
    //if (node.opts) node.opts.stableId = this.stableId++;
    //    const idx = Path.encode([...path, sg.nodes.push(Object.freeze(node)) - 1]);
    sg.nodes.push(node);
    this.onAdd(idx, node);
    if (addKey !== undefined) {
      let scoped = this.addCache.get(parentIdx);
      if (!scoped) this.addCache.set(parentIdx, (scoped = new Map()));
      scoped.set(addKey, idx);
    }
    return idx;
  }
  set(idx: string, node: TreeNode<T>): void {
    const oldNode = this.get(idx);
    this.onRemove(idx, oldNode);
    this.removeCachedAdd(idx);
    this.onAdd(idx, node);
    if (!idx) {
      Object.assign(this.root, node);
      return;
    }
    const { parent: parentIdx, current } = Path.parent(idx);
    const parent = this.get(parentIdx);
    if (!this.isSubgraph(parent)) throw new Error('set: parent is not a subgraph');
    parent.nodes[current] = node;
  }
  remove(idx: string): void {
    const { parent: parentIdx, current } = Path.parent(idx);
    const parent = this.get(parentIdx);
    if (!this.isSubgraph(parent)) throw new Error('set: parent is not a subgraph');
    const node = this.get(idx);
    this.onRemove(idx, node);
    this.removeCachedAdd(idx);
    this.usedBy.delete(idx);
    this.usedWeak.delete(idx);
    parent.nodes[current] = undefined;
    // remove usedBy?
    // remove from edges?
  }
  clone(): TreeDAG<T> {
    const res = new TreeDAG<T>(deepClone(this.root), this.opts);
    res.usedBy = deepClone(this.usedBy);
    res.usedWeak = deepClone(this.usedWeak);
    res.addCache = deepClone(this.addCache);
    res.dirtyScopes = deepClone(this.dirtyScopes);
    res.dirtyAddScopes = deepClone(this.dirtyAddScopes);
    return res;
  }
  // Iterate from optional start token (absolute). Default = root.
  // Calls cb once per visited node. While in cb:
  //  - if node is subgraph: stack == node's path (add -> inside it)
  //  - else (leaf):         stack == parent path (add -> siblings)
  iter(cb: (node: TreeNode<T>, idx: string) => true | void, idx?: string, recursive = true): void {
    const walk = (node: TreeNode<T>, curPath: string) => {
      const ret = cb(node, curPath);
      if (!ret && recursive && this.isSubgraph(node)) {
        const arr = node.nodes;
        const L = arr.length; // snapshot
        this.scopeKnown(curPath, node, () => {
          for (let i = 0; i < L; i++) {
            const child = arr[i];
            if (!child) continue;
            walk(child, curPath ? `${curPath}.${i}` : `${i}`);
          }
        });
      }
    };
    this.scope(idx ? Path.parent(idx).parent : '', () => {
      const startPath = idx ? Path.decode(idx).path : [];
      const start = this.getPath(startPath, /*allowRoot=*/ true);
      walk(start, idx ? Path.stripFlags(idx) : '');
    });
  }
  format(cb?: (node: TreeNode<T>, idx: string) => boolean): string {
    if (!this.opts.formatNode) throw new Error('no formatNode');
    let res = '';
    this.iter((node, token) => {
      if (cb && !cb(node, token)) return;
      res += `${token}: ${this.opts.formatNode!(node)}\n`;
    });
    return res;
  }
  getEdges(idx: string, recursive = true, includeWeak = true): Set<string> {
    if (!recursive) {
      const cache = this.cache.edges;
      let merged = cache.get(idx);
      if (!merged) {
        const node = this.get(idx);
        const raw = this.opts.getEdges(node, idx);
        // collapse weak/strong on the same base id (prefer strong)
        const byBase: Map<string, number> = new Map(); // 0: none, 1: weak only, 2: strong
        for (let i = 0; i < raw.length; i++) {
          const e = raw[i];
          if (typeof e !== 'string') continue;
          const base = Path.stripFlags(e);
          const isWeak = Path._hasFlag(e, 'weak') ? 1 : 2;
          const prev = byBase.get(base) || 0;
          if (isWeak > prev) byBase.set(base, isWeak); // keep strongest
        }
        // reconstruct tokens deterministically
        const toks: string[] = [];
        for (const [base, strength] of byBase)
          toks.push(strength === 1 ? Path.addFlags(base, 1) : base);
        toks.sort((a, b) => Path.cmp(a, b));
        merged = new Set<string>(toks);
        cache.set(idx, merged);
      }
      if (!includeWeak) {
        const strongOnly = new Set<string>();
        for (const tok of merged) if (!Path._hasFlag(tok, 'weak')) strongOnly.add(tok);
        return strongOnly;
      }
      return merged;
    } else {
      // const cache = this.cache.edgesRec;
      let merged = undefined; //cache.get(idx);
      if (merged === undefined) {
        const res: Set<string> = new Set();
        this.iter(
          (node: TreeNode<T>, idx2) => {
            const raw = this.opts.getEdges(node, idx2);
            for (let k = 0; k < raw.length; k++) {
              const t = raw[k];
              if (typeof t === 'string') res.add(t);
            }
          },
          idx,
          /*recursive=*/ true
        );
        const mergedTmp = Path.merge(...res);
        merged = new Set(Array.from(mergedTmp).sort((a, b) => Path.cmp(a, b)));
        // cache.set(idx, merged); // keep caching single-level; recursive stays computed on demand
      }
      if (!includeWeak) {
        const strongOnly = new Set<string>();
        for (const tok of merged) if (!Path._hasFlag(tok, 'weak')) strongOnly.add(tok);
        return strongOnly;
      }
      return merged;
    }
  }
  getFlags(idx: string, recursive = true): Set<string> {
    const res: Set<string> = new Set();
    this.iter(
      (node: TreeNode<T>) => {
        const raw = this.opts.getFlags(node);
        for (const t of raw) if (typeof t === 'string') res.add(t);
      },
      idx,
      recursive
    );
    this.cache.flags.set(idx, res);
    return res;
  }
  getChildrens(idx: string, recursive = true): Set<string> {
    const res: Set<string> = new Set();
    this.iter(
      (_, nodeIdx) => {
        if (nodeIdx !== idx) res.add(nodeIdx);
      },
      idx,
      recursive
    );
    return res;
  }
  checkUsed() {
    // we always check whole graph, same way as 'remoUnused' and 'toposort' work on whole thing.
    const usedBy: Map<string, Set<string>> = new Map();
    const usedWeak: Map<string, Set<string>> = new Map();
    this.iter((node, idx) => {
      const edges = this.opts.getEdges(node, idx);
      for (const e of edges) {
        if (e === undefined) continue;
        const used = Path._hasFlag(e, 'weak') ? usedWeak : usedBy;
        const edge = Path.stripFlags(e);
        let cur = used.get(edge);
        if (cur === undefined) {
          cur = new Set();
          used.set(edge, cur);
        }
        cur.add(idx);
      }
    });
    for (const [k, s] of this.usedBy) if (s.size === 0) this.usedBy.delete(k);
    for (const [k, s] of this.usedWeak) if (s.size === 0) this.usedWeak.delete(k);
  }
  check() {
    //return
    // we always check whole graph, same way as 'remoUnused' and 'toposort' work on whole thing.
    const map = new Map();
    this.iter((node, idx) => {
      if (map.get(node)) {
        // weird thing will happen if we re-use object
        throw new Error(`TreeDAG.check: re-used node object at ${idx} and ${map.get(node)}`);
      }
      map.set(node, idx);
      if (this.isSubgraph(node)) {
        for (let i = 0; i < node.nodes.length; i++) {
          if (node.nodes[i] === undefined) continue;
        }
      }
      const { path: nodePath } = idx ? Path.decode(idx) : { path: [] };
      // look at edges non-recursively, since we already do check everything recursively
      for (const e of this.getEdges(idx, false, true)) {
        // same node edges also disallowed. ensures acyclicity
        if (Path.cmp(idx, e) < 1) {
          //          console.log('S', this.format());
          throw new Error(`TreeDAG.check: wrong edge=${e} at ${idx}`);
        }
        this.get(e); // will throw on non-existent path
        const { path: edgePath } = Path.decode(e);
        if (edgePath.length > nodePath.length)
          throw new Error(`TreeDAG.check edge(${e}) to child from ${idx}`);
        for (let i = 0; i < edgePath.length - 1; i++) {
          if (edgePath[i] !== nodePath[i])
            throw new Error(`TreeDAG.check edge(${e}) across sibling scopes from ${idx}`);
        }
      }
    });
    if (this.debug) this.checkUsed();
  }
  getUsedBy(idx?: string, recursive = false): Map<string, Set<string>> {
    if (idx === undefined && !recursive) {
      for (let i = this.stack.length - 1; i >= 0; i--) {
        const cur = this.stack[i];
        if (!cur) continue;
        const node = this.get(cur);
        if (this.isSubgraph(node) && (node as any).kind === 'function') {
          idx = cur;
          break;
        }
      }
      if (idx === undefined) return this.usedBy;
    }
    // Fallback (non-empty only)
    const res = new Map<string, Set<string>>();
    this.iter((_node, id) => {
      if (id === '') return;
      for (const e of this.getEdges(id, recursive, false)) {
        let s = res.get(e);
        if (s === undefined) {
          s = new Set<string>();
          res.set(e, s);
        }
        s.add(id);
      }
    }, idx);
    return res;
  }
  removeUnused(): boolean {
    const removed: Set<string> = new Set();
    const toFix: Set<string> = new Set();
    // TODO: queue: currently does multiple ops instead one!
    return retryIfChanged(() => {
      const nodes: string[] = [];
      this.iter((_node, id) => {
        if (id) nodes.push(id);
      });
      let changed = false;
      for (const idx of nodes) {
        const owners = this.usedBy.get(idx);
        if (!idx) continue; // cannot remove root!
        if (removed.has(idx)) continue; // already removed
        if (owners && owners.size) {
          //console.log(`cannot remove ${idx} because owners=${Array.from(owners)}`);
          continue;
        }
        const { parent: parentIdx } = Path.parent(idx);
        if (removed.has(parentIdx)) continue;
        const flags = this.getFlags(idx);
        const parent = !parentIdx ? this.root : this.get(parentIdx);
        const node = this.get(idx);
        if (this.opts.isUsed && this.opts.isUsed(parent, node, idx, flags)) {
          //console.log(`cannot remove ${idx} because isUsed`);
          continue;
        }
        const a = this.usedBy.get(idx);
        if (a) for (const k of a) toFix.add(k);
        const b = this.usedWeak.get(idx);
        if (b) for (const k of b) toFix.add(k);
        this.remove(idx);
        removed.add(idx);
        changed = true;
        //console.log('REMOVED', idx, owners);
      }
      if (!changed && removed.size && toFix.size) {
        for (let idx of toFix) {
          if (removed.has(idx)) continue;
          this.opts.mapEdges(this, this.get(idx), EMPTY_MAP, true);
          this.invalidateEdgeCaches(idx);
        }
      }
      return changed;
    });
  }
  applyMappingSingle(elm: string, mapping: TreeMapping, partial = false): string {
    const m = mapping.get(Path.stripFlags(elm as any));
    if (Array.isArray(m)) throw new Error('Cannot apply multiple mappings to same element');
    if (m === undefined) {
      if (partial) return elm; // not changed
      throw new Error(`applyMapping: single element doesn't exists elm=${elm} m=${m}`);
    }
    return Path.addFlagsFrom(m, elm);
  }
  applyMapping(elm: string[], mapping: TreeMapping, partial = false): string[] {
    if (!Array.isArray(elm)) throw new Error('applyMapping: require array');
    const res: string[] = [];
    for (let ix = 0; ix < elm.length; ix++) {
      const i = elm[ix];
      const d = Path.decode(i);
      const base = Path.stripFlags(i);
      const mask = d.mask;
      const isWeak = Path._hasFlag(i, 'weak');

      let m = mapping.get(base);
      if (m === undefined) {
        if (partial) {
          if (isWeak) {
            const n = this.getPath(d.path, false, true);
            if (n === undefined) continue;
          }
          res.push(i);
          continue;
        }
        if (isWeak) continue;
        throw new Error(`applyMapping (array): element doesn't exists in mapping: ${i}`);
      }
      if (!Array.isArray(m)) {
        res.push(Path.addFlags(m as string, mask));
        continue;
      }
      const mm = m as string[];
      for (let t = 0; t < mm.length; t++) res.push(Path.addFlags(mm[t], mask));
    }
    return res;
  }
  mapEdges(mapping: TreeMapping, partial = true, markDirty = true): TreeMapping {
    const affected = new Set<string>();
    const realKeys: string[] = [];
    for (const from of mapping.keys()) {
      const to = mapping.get(from) as string;
      if (typeof to !== 'string') throw new Error('wrong mapping');
      if (to !== from) realKeys.push(from);
    }
    const inv: Map<string, string> = new Map();
    for (const from of realKeys) inv.set(mapping.get(from) as string, from);
    const addUsers = (bag?: Set<string>) => {
      if (!bag) return;
      for (const u of bag) {
        const mu = mapping.get(u);
        affected.add(mu === undefined ? u : mu);
      }
    };
    for (const k of realKeys) {
      addUsers(this.usedBy.get(k));
      addUsers(this.usedWeak.get(k));
      const cur = mapping.get(k) as string;
      affected.add(cur);
      affected.add(Path.parent(cur).parent);
      this.dirtyAddParent(k);
      this.dirtyAddParent(cur);
    }
    type Op = {
      oldUser: string;
      curIdx: string;
      prev: (string | undefined)[];
      next: (string | undefined)[];
    };
    const ops: Op[] = [];
    for (const idx of affected) {
      this.dirtyAddParent(idx);
      const node = this.get(idx);
      // detect renumber – we must move memberships even if edges are same
      const oldUser = inv.get(idx) || idx;
      // snapshot before mutation
      const prevEdges = this.opts.getEdges(node, idx);
      // ALWAYS mutate (parents/side-effects/outputs)
      this.opts.mapEdges(this, node, mapping, partial);
      // snapshot after mutation
      const nextEdges = this.opts.getEdges(node, idx);
      // cheap equality check (early exit)
      let changed = prevEdges.length !== nextEdges.length;
      for (let i = 0; !changed && i < prevEdges.length; i++) {
        if (prevEdges[i] !== nextEdges[i]) changed = true;
      }
      // enqueue membership move only if edges changed OR id renumbered
      if (changed || oldUser !== idx) {
        ops.push({ oldUser, curIdx: idx, prev: prevEdges, next: nextEdges });
      }
      if (this.debug) {
        const edgesNow = this.getEdges(idx, /*recursive=*/ false, /*includeWeak=*/ true);
        if (edgesNow.has(idx)) throw new Error('mapEdges: node maps to itself');
      }
    }
    // two-phase apply (only for changed nodes)
    for (let i = 0; i < ops.length; i++) {
      const o = ops[i];
      this.onRemove(o.oldUser, undefined, o.prev);
    }
    for (let i = 0; i < ops.length; i++) {
      const o = ops[i];
      this.onAdd(o.curIdx, undefined, o.next, markDirty);
    }
    return mapping;
  }

  // toposort edge cache (single-pass over subtree, then merge+sort per child)
  private edgeCache(node: TreeNode<T>, idx: string) {
    if (!this.isSubgraph(node)) return;
    const parentPath = idx ? Path.decode(idx).path : [];
    // collect raw edges per top child (no merge/sort yet)
    const rawByTop: Map<number, Set<string>> = new Map();
    const walk = (n: TreeNode<T>, path: number[], top: number) => {
      const curPath = Path._encode(path);
      // collect this node's own edges (non-recursive)
      const raw = this.opts.getEdges(n, curPath);
      for (let k = 0; k < raw.length; k++) {
        const e = raw[k];
        if (typeof e !== 'string') continue;
        const p = Path.parent(e);
        if (p.parent !== idx) continue;
        const edgeIdx = p.current;
        if (node.nodes[edgeIdx] === undefined) {
          if (Path._hasFlag(e, 'weak')) continue;
          throw new Error('removed child idx=' + idx + ' child=' + e + ' flags=' + p.mask);
        }
        let cur = rawByTop.get(top);
        if (cur === undefined) {
          cur = new Set<string>();
          rawByTop.set(top, cur);
        }
        cur.add(e);
      }
      // recurse
      if (!this.isSubgraph(n)) return;
      const arr = n.nodes;
      for (let i = 0; i < arr.length; i++) {
        const child = arr[i];
        if (!child) continue;
        const newTop = path.length === parentPath.length ? i : top;
        path.push(i);
        walk(child, path, newTop);
        path.pop();
      }
    };
    // seed from each present top-level child
    for (let i = 0; i < node.nodes.length; i++) {
      const child = node.nodes[i];
      if (!child) continue;
      const path = parentPath.slice(0);
      path.push(i);
      walk(child, path, i);
    }
    // finalize: merge flags and sort per child to match getEdges(..., true)
    const res: Map<number, Set<string>> = new Map();
    for (let i = 0; i < node.nodes.length; i++) {
      if (node.nodes[i] === undefined) continue;
      const bucket = rawByTop.get(i);
      if (!bucket) {
        res.set(i, new Set<string>()); // stable: keep key with empty set
        continue;
      }
      const merged = Path.merge(...bucket); // collapse weak/strong variants
      const sorted = Array.from(merged).sort((a, b) => Path.cmp(a, b));
      res.set(i, new Set<string>(sorted)); // preserve deterministic iteration
    }
    return res;
  }

  toposort(idx?: string, verify = true) {
    if (this.debug) this.checkUsed();
    this.iter((node, idx) => {
      if (!this.isSubgraph(node)) return;
      const { path: parentPath } = idx ? Path.decode(idx) : { path: [] };
      const mapping: TreeMapping = new Map();
      const newNodes = [];
      const q: number[] = [];
      for (let i = 0; i < node.nodes.length; i++) q.push(i);
      q.reverse(); // improves stability of ordering
      const requeued = new Set();
      const adj = this.edgeCache(node, idx)!;
      main: while (q.length) {
        const cur = q.pop()!;
        const curNode = node.nodes[cur];
        if (curNode === undefined) continue; // skip deleted nodes
        const curPath = Path._encode([...parentPath, cur]);
        if (mapping.has(curPath)) continue;
        for (const edge of adj.get(cur)!) {
          if (mapping.has(Path.stripFlags(edge))) continue; // already processed
          const { current: edgeIdx } = Path.parent(edge);
          const pair = `${cur}-${edgeIdx}`;
          if (requeued.has(pair)) {
            console.log('toposort/PAIR', pair);
            throw new Error('toposort: loop detected');
          }
          requeued.add(pair);
          q.push(cur, edgeIdx);
          continue main;
        }
        mapping.set(curPath, Path._encode([...parentPath, newNodes.push(curNode) - 1]));
      }
      if (newNodes.length > node.nodes.length) {
        throw new Error(
          `toposort: something broken. new nodes=${newNodes.length} old nodes=${node.nodes.length}`
        );
      }
      const childMapping: TreeMapping = new Map();
      // Before we set nodes, we need to collect/construct child mappings from old nodes
      for (const [k, v] of mapping) {
        const childrens = this.getChildrens(k);
        for (const c of childrens) {
          childMapping.set(c, Path.mapParent(k, v, c));
        }
      }
      for (const [k, v] of childMapping) mapping.set(k, v);
      node.nodes = newNodes;
      this.mapEdges(mapping, true, verify); // we need to apply mappings here, since next iteration may try to access re-mapped nodes
      //console.log('X', mapping);
    }, idx);
    //    console.log('USED BY (AFTER)', this.usedBy);
    if (this.debug) this.checkUsed();
    // We do this at the end only, since otherwise there would be not-changed parts
    if (verify) this.check();
  }
  cleanup() {
    this.removeUnused();
    while (this.dirtyScopes.size) {
      let cur = '';
      let depth = Infinity;
      for (const s of this.dirtyScopes) {
        const sDepth = Path._depth(s);
        if (sDepth < depth) {
          cur = s;
          depth = sDepth;
        }
      }
      this.dirtyScopes.delete(cur);
      const path = Path.decode(cur).path as number[];
      let n: TreeNode<T> | undefined = this.root;
      let ok = true;
      for (let i = 0; i < path.length; i++) {
        if (!n || !this.isSubgraph(n)) {
          ok = false;
          break;
        }
        n = n.nodes[path[i]];
        if (!n) {
          ok = false;
          break;
        }
      }
      if (!ok || !n) continue;
      if (!this.isSubgraph(n)) continue;
      this.toposort(cur, false);
    }
    this.check();
  }
  // we take multiple rewrites, then apply one by one, if anything changed we re-do all steps.
  // also we cleanup graph after each rewrite.
  rewrite(
    cbs: Record<string, Rewrite<T>>,
    root?: string,
    _debug = false,
    check?: () => void
  ): boolean {
    let overallChanged = false;
    let changed = true;
    while (changed) {
      changed = false;
      for (const k in cbs) {
        const res = retryIfChanged(() => {
          let changed = false;
          if (this.debug) {
            console.error('rewrite/RETRY', k);
            console.error('rewrite/BEFORE REWRITE', k, this.format());
          }
          this.iter((node, idx) => {
            const prevEdges = this.opts.getEdges(node, idx);
            const res = cbs[k](node, idx);
            if (res === undefined) {
              return;
            }
            if (typeof res !== 'string') throw new Error(`rewrite: wrong replace idx=${res}`);
            changed = true;
            //console.log('rewrite/ewritten', idx, '->', res);
            if (res === idx) {
              this.onRemove(idx, undefined, prevEdges);
              this.onAdd(idx, this.get(idx));
              return; // same node, but changed
            }
            const newNode = this.get(res);
            if (this.isSubgraph(newNode) || this.isSubgraph(node))
              throw new Error('rewrite: replace by subgraph not supported');
            this.mapEdges(new Map([[idx, res]])); // in case somebody used that node before (if we returning existing node)
            this.remove(idx);
          }, root);
          if (changed) {
            if (this.debug) {
              console.log('rewrite/AFTER REWRITE (before clean)', k, this.format());
            }
            this.cleanup();
            if (this.debug) {
              console.log('rewrite/AFTER REWRITE', k, this.format());
            }
            if (check) {
              this.checkUsed();
              check();
            }
          }

          return changed;
        });
        if (res) {
          changed = true;
          overallChanged = true;
        }
        if (this.debug) {
          console.log('rewrite/op', k, res);
        }
      }
    }
    this.cleanup();
    return overallChanged;
  }
}

// Misc
/**
 * Computes the greatest common divisor of two numbers.
 *
 * @param a - First integer.
 * @param b - Second integer.
 * @returns Greatest common divisor.
 * @example
 * ```js
 * gcd(12, 18);
 * ```
 */
export const gcd = (a: number, b: number): number => {
  a = Math.abs(a);
  b = Math.abs(b);
  while (b !== 0) {
    const t = b;
    b = a % b;
    a = t;
  }
  return a;
};

/**
 * Computes the least common multiple of two numbers.
 *
 * @param a - First integer.
 * @param b - Second integer.
 * @returns Least common multiple, or `0` when either input is `0`.
 * @example
 * ```js
 * lcm(12, 18);
 * ```
 */
export const lcm = (a: number, b: number): number =>
  a === 0 || b === 0 ? 0 : Math.abs((a / gcd(a, b)) * b);

/**
 * Interleaves equally sized arrays by position.
 *
 * @param xs - Arrays to interleave.
 * @returns Items in `[a0, b0, a1, b1]` order for two inputs.
 * @throws If input arrays have mismatched lengths. {@link Error}
 * @example
 * ```js
 * interleave([1, 2], [3, 4]);
 * ```
 */
export function interleave<T>(...xs: readonly (readonly T[])[]): T[] {
  const k = xs.length;
  if (!k) return [];
  const n = xs[0].length;
  for (let i = 1; i < k; i++) if (xs[i].length !== n) throw new Error('length mismatch');
  const out = new Array<T>(n * k);
  for (let i = 0, p = 0; i < n; i++) for (let j = 0; j < k; j++) out[p++] = xs[j][i];
  return out;
}

/**
 * Splits an interleaved array back into `k` streams.
 *
 * @param arr - Interleaved input array.
 * @param k - Positive number of streams.
 * @returns `k` deinterleaved arrays.
 * @throws If `k` is invalid or does not divide the array length. {@link Error}
 * @example
 * ```js
 * deinterleave([1, 3, 2, 4], 2);
 * ```
 */
export function deinterleave<T>(arr: readonly T[], k: number): T[][] {
  if (k <= 0 || arr.length % k !== 0) throw new Error('bad stride');
  const n = (arr.length / k) | 0;
  const out = Array.from({ length: k }, () => new Array<T>(n));
  for (let i = 0, p = 0; i < n; i++) for (let j = 0; j < k; j++) out[j][i] = arr[p++];
  return out;
}

/**
 * Checks whether a value is a `Uint8Array`, including Node.js `Buffer`.
 *
 * @param a - Value to inspect.
 * @returns `true` when the value is a byte array view.
 * @example
 * ```js
 * isBytes(new Uint8Array([1]));
 * ```
 */
export function isBytes(a: unknown): a is Uint8Array {
  return a instanceof Uint8Array || (ArrayBuffer.isView(a) && a.constructor.name === 'Uint8Array');
}
