import * as P from 'micro-packed';
import { aarray, deepFreeze, F32LE, F64LE } from './utils.ts';

const _0n = /* @__PURE__ */ BigInt(0);
const _7n = /* @__PURE__ */ BigInt(7);
const _8n = /* @__PURE__ */ BigInt(8);
const _0x40n = /* @__PURE__ */ BigInt(0x40);
const _0x7fn = /* @__PURE__ */ BigInt(0x7f);
const _0x80n = /* @__PURE__ */ BigInt(0x80);
const _0xffn = /* @__PURE__ */ BigInt(0xff);
const _neg1n = /* @__PURE__ */ BigInt(-1);
const MAX_U32 = 0xffffffff;

type TypeVal = 'void' | 'i32' | 'i64' | 'f32' | 'f64' | 'v128';
type WasmType = TypeVal | 'funcref' | 'externref';
type LocalType = Exclude<TypeVal, 'void'>;
type WasmFunctionType = { inputs: WasmType[]; outputs: WasmType[] };
type WasmInstruction = { TAG: string; data?: any };

/** Unsigned/signed LEB128 bigint encoder/decoder pair. */
export type LebCoder = {
  /**
   * Encodes a bigint into LEB128 bytes.
   *
   * @param value - Integer value to encode.
   * @returns Encoded LEB128 byte sequence.
   */
  encode(value: bigint): Uint8Array;
  /**
   * Decodes LEB128 bytes into a bigint.
   *
   * @param bytes - LEB128 byte sequence to decode.
   * @returns Decoded bigint value.
   */
  decode(bytes: Uint8Array): bigint;
};

function writeLeb(out: (b: number) => void, value: number | bigint) {
  let n = BigInt(value);
  if (n < _0n) throw new Error('negative integer');
  while (true) {
    let byte = n & _0x7fn;
    n >>= _7n;
    if (n === _0n) {
      out(Number(byte));
      break;
    }
    out(Number(byte | _0x80n));
  }
}

function writeSleb(out: (b: number) => void, value: number | bigint) {
  let n = BigInt(value);
  while (true) {
    let byte = n & _0x7fn;
    n >>= _7n;
    const isLast =
      (n === _0n && (byte & _0x40n) === _0n) || (n === _neg1n && (byte & _0x40n) !== _0n);
    out(Number(isLast ? byte : byte | _0x80n));
    if (isLast) break;
  }
}

/** Unsigned LEB128 bigint coder used by Wasm immediates. */
export const LEB128: LebCoder = /* @__PURE__ */ (() =>
  deepFreeze({
    encode(value: bigint): Uint8Array {
      const out: number[] = [];
      writeLeb((b) => out.push(b), value);
      return new Uint8Array(out);
    },
    decode(bytes: Uint8Array): bigint {
      let result = _0n;
      let shift = _0n;
      for (let i = 0; i < bytes.length; i++) {
        const byte = BigInt(bytes[i]);
        result |= (byte & _0x7fn) << shift;
        if ((byte & _0x80n) === _0n) return result;
        shift += _7n;
      }
      throw new Error('truncated LEB128');
    },
  }))();

/** Signed LEB128 bigint coder used by Wasm immediates. */
export const SLEB128: LebCoder = /* @__PURE__ */ (() =>
  deepFreeze({
    encode(value: bigint): Uint8Array {
      const out: number[] = [];
      writeSleb((b) => out.push(b), value);
      return new Uint8Array(out);
    },
    decode(bytes: Uint8Array): bigint {
      let result = _0n;
      let shift = _0n;
      let byte = _0n;
      for (let i = 0; i < bytes.length; i++) {
        byte = BigInt(bytes[i]);
        result |= (byte & _0x7fn) << shift;
        shift += _7n;
        if ((byte & _0x80n) === _0n) {
          if ((byte & _0x40n) !== _0n) result |= _neg1n << shift;
          return result;
        }
      }
      throw new Error('truncated SLEB128');
    },
  }))();

class WasmWriter {
  private buf = new Uint8Array(256);
  private pos = 0;
  private grow(n: number) {
    if (this.pos + n <= this.buf.length) return;
    let cap = this.buf.length;
    while (cap < this.pos + n) cap <<= 1;
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
  }
  u8(v: number) {
    this.grow(1);
    this.buf[this.pos++] = v & 0xff;
  }
  bytes(b: Uint8Array | number[]) {
    this.grow(b.length);
    this.buf.set(b, this.pos);
    this.pos += b.length;
  }
  leb(value: number | bigint) {
    writeLeb((b) => this.u8(b), value);
  }
  sleb(value: number | bigint) {
    writeSleb((b) => this.u8(b), value);
  }
  str(s: string) {
    const b = new TextEncoder().encode(s);
    this.leb(b.length);
    this.bytes(b);
  }
  vec<T>(items: T[], fn: (item: T) => void) {
    this.leb(items.length);
    for (const item of items) fn(item);
  }
  section(id: number, fn: (w: WasmWriter) => void) {
    const sub = new WasmWriter();
    fn(sub);
    const b = sub.finish();
    this.u8(id);
    this.leb(b.length);
    this.bytes(b);
  }
  memarg(m: { align: number | bigint; offset: number | bigint }) {
    this.leb(m.align);
    this.leb(m.offset);
  }
  lane(lane: number, lanes: number) {
    if (!Number.isSafeInteger(lane) || lane < 0 || lane >= lanes)
      throw new Error(`invalid SIMD lane: ${lane} not in [0, ${lanes})`);
    this.u8(lane);
  }
  finish(): Uint8Array {
    return this.buf.subarray(0, this.pos);
  }
}

const VAL_TYPES: Record<string, number> = {
  void: 0x40,
  i32: 0x7f,
  i64: 0x7e,
  f32: 0x7d,
  f64: 0x7c,
  v128: 0x7b,
  funcref: 0x70,
  externref: 0x6f,
};
const KIND_CODE = { function: 0, table: 1, memory: 2, global: 3 } as const;

const seq = (base: number, names: string, prefix = ''): Record<string, number> => {
  const out: Record<string, number> = {};
  const list = names.trim().split(/\s+/);
  for (let i = 0; i < list.length; i++) out[prefix ? `${prefix}.${list[i]}` : list[i]] = base + i;
  return out;
};

const SIMPLE_OPS: Record<string, number> = /* @__PURE__ */ (() => ({
  unreachable: 0x00,
  nop: 0x01,
  else: 0x05,
  end: 0x0b,
  return: 0x0f,
  drop: 0x1a,
  select: 0x1b,
  is_null: 0xd1,
  ...seq(0x45, 'eqz eq ne lt_s lt_u gt_s gt_u le_s le_u ge_s ge_u', 'i32'),
  ...seq(0x50, 'eqz eq ne lt_s lt_u gt_s gt_u le_s le_u ge_s ge_u', 'i64'),
  ...seq(0x5b, 'eq ne lt gt le ge', 'f32'),
  ...seq(0x61, 'eq ne lt gt le ge', 'f64'),
  ...seq(
    0x67,
    'clz ctz popcnt add sub mul div_s div_u rem_s rem_u and or xor shl shr_s shr_u rotl rotr',
    'i32'
  ),
  ...seq(
    0x79,
    'clz ctz popcnt add sub mul div_s div_u rem_s rem_u and or xor shl shr_s shr_u rotl rotr',
    'i64'
  ),
  ...seq(0x8b, 'abs neg ceil floor trunc nearest sqrt add sub mul div min max copysign', 'f32'),
  ...seq(0x99, 'abs neg ceil floor trunc nearest sqrt add sub mul div min max copysign', 'f64'),
  ...seq(
    0xa7,
    `i32.wrap_i64 i32.trunc_f32_s i32.trunc_f32_u i32.trunc_f64_s i32.trunc_f64_u
     i64.extend_i32_s i64.extend_i32_u i64.trunc_f32_s i64.trunc_f32_u i64.trunc_f64_s i64.trunc_f64_u
     f32.convert_i32_s f32.convert_i32_u f32.convert_i64_s f32.convert_i64_u f32.demote_f64
     f64.convert_i32_s f64.convert_i32_u f64.convert_i64_s f64.convert_i64_u f64.promote_f32
     i32.reinterpret_f32 i64.reinterpret_f64 f32.reinterpret_i32 f64.reinterpret_i64
     i32.extend8_s i32.extend16_s i64.extend8_s i64.extend16_s i64.extend32_s`
  ),
}))();

const IDX_OPS: Record<string, number> = {
  br: 0x0c,
  br_if: 0x0d,
  call: 0x10,
  func: 0xd2,
  'local.get': 0x20,
  'local.set': 0x21,
  'local.tee': 0x22,
  'global.get': 0x23,
  'global.set': 0x24,
  'table.get': 0x25,
  'table.set': 0x26,
};

const MEM_OPS: Record<string, number> = /* @__PURE__ */ (() =>
  seq(
    0x28,
    `i32.load i64.load f32.load f64.load i32.load8_s i32.load8_u i32.load16_s i32.load16_u
     i64.load8_s i64.load8_u i64.load16_s i64.load16_u i64.load32_s i64.load32_u
     i32.store i64.store f32.store f64.store i32.store8 i32.store16 i64.store8 i64.store16 i64.store32`
  ))();

const FC_SIMPLE_OPS: Record<string, number> = /* @__PURE__ */ (() =>
  seq(
    0,
    `i32.trunc_sat_f32_s i32.trunc_sat_f32_u i32.trunc_sat_f64_s i32.trunc_sat_f64_u
     i64.trunc_sat_f32_s i64.trunc_sat_f32_u i64.trunc_sat_f64_s i64.trunc_sat_f64_u`
  ))();

const SIMD_MEM_OPS: Record<string, number> = /* @__PURE__ */ (() => ({
  ...seq(
    0x00,
    `load load8x8_s load8x8_u load16x4_s load16x4_u load32x2_s load32x2_u
     load8_splat load16_splat load32_splat load64_splat store`,
    'v128'
  ),
  'v128.load32_zero': 0x5c,
  'v128.load64_zero': 0x5d,
}))();

const SIMD_MEM_LANE_OPS: Record<string, [number, number]> = {
  'v128.load8_lane': [0x54, 16],
  'v128.load16_lane': [0x55, 8],
  'v128.load32_lane': [0x56, 4],
  'v128.load64_lane': [0x57, 2],
  'v128.store8_lane': [0x58, 16],
  'v128.store16_lane': [0x59, 8],
  'v128.store32_lane': [0x5a, 4],
  'v128.store64_lane': [0x5b, 2],
};

const SIMD_LANE_OPS: Record<string, [number, number]> = {
  'i8x16.extract_lane_s': [0x15, 16],
  'i8x16.extract_lane_u': [0x16, 16],
  'i8x16.replace_lane': [0x17, 16],
  'i16x8.extract_lane_s': [0x18, 8],
  'i16x8.extract_lane_u': [0x19, 8],
  'i16x8.replace_lane': [0x1a, 8],
  'i32x4.extract_lane': [0x1b, 4],
  'i32x4.replace_lane': [0x1c, 4],
  'i64x2.extract_lane': [0x1d, 2],
  'i64x2.replace_lane': [0x1e, 2],
  'f32x4.extract_lane': [0x1f, 4],
  'f32x4.replace_lane': [0x20, 4],
  'f64x2.extract_lane': [0x21, 2],
  'f64x2.replace_lane': [0x22, 2],
};

const SIMD_SIMPLE_OPS: Record<string, number> = /* @__PURE__ */ (() => ({
  'i8x16.swizzle': 0x0e,
  ...seq(0x0f, 'i8x16.splat i16x8.splat i32x4.splat i64x2.splat f32x4.splat f64x2.splat'),
  ...seq(0x23, 'eq ne lt_s lt_u gt_s gt_u le_s le_u ge_s ge_u', 'i8x16'),
  ...seq(0x2d, 'eq ne lt_s lt_u gt_s gt_u le_s le_u ge_s ge_u', 'i16x8'),
  ...seq(0x37, 'eq ne lt_s lt_u gt_s gt_u le_s le_u ge_s ge_u', 'i32x4'),
  ...seq(0x41, 'eq ne lt gt le ge', 'f32x4'),
  ...seq(0x47, 'eq ne lt gt le ge', 'f64x2'),
  ...seq(0x4d, 'not and andnot or xor bitselect any_true', 'v128'),
  'f32x4.demote_f64x2_zero': 0x5e,
  'f64x2.promote_low_f32x4': 0x5f,
  ...seq(0x60, 'abs neg popcnt all_true bitmask narrow_i16x8_s narrow_i16x8_u', 'i8x16'),
  ...seq(0x67, 'ceil floor trunc nearest', 'f32x4'),
  ...seq(0x6b, 'shl shr_s shr_u add add_sat_s add_sat_u sub sub_sat_s sub_sat_u', 'i8x16'),
  ...seq(0x74, 'ceil floor', 'f64x2'),
  ...seq(0x76, 'min_s min_u max_s max_u', 'i8x16'),
  'f64x2.trunc': 0x7a,
  'i8x16.avgr_u': 0x7b,
  ...seq(0x7c, 'extadd_pairwise_i8x16_s extadd_pairwise_i8x16_u', 'i16x8'),
  ...seq(0x7e, 'extadd_pairwise_i16x8_s extadd_pairwise_i16x8_u', 'i32x4'),
  ...seq(
    0x80,
    `abs neg q15mulr_sat_s all_true bitmask narrow_i32x4_s narrow_i32x4_u
     extend_low_i8x16_s extend_high_i8x16_s extend_low_i8x16_u extend_high_i8x16_u
     shl shr_s shr_u add add_sat_s add_sat_u sub sub_sat_s sub_sat_u`,
    'i16x8'
  ),
  'f64x2.nearest': 0x94,
  ...seq(0x95, 'mul min_s min_u max_s max_u', 'i16x8'),
  ...seq(
    0x9b,
    'avgr_u extmul_low_i8x16_s extmul_high_i8x16_s extmul_low_i8x16_u extmul_high_i8x16_u',
    'i16x8'
  ),
  'i32x4.abs': 0xa0,
  'i32x4.neg': 0xa1,
  'i32x4.all_true': 0xa3,
  'i32x4.bitmask': 0xa4,
  ...seq(
    0xa7,
    'extend_low_i16x8_s extend_high_i16x8_s extend_low_i16x8_u extend_high_i16x8_u shl shr_s shr_u add',
    'i32x4'
  ),
  'i32x4.sub': 0xb1,
  ...seq(0xb5, 'mul min_s min_u max_s max_u dot_i16x8_s', 'i32x4'),
  ...seq(
    0xbc,
    'extmul_low_i16x8_s extmul_high_i16x8_s extmul_low_i16x8_u extmul_high_i16x8_u',
    'i32x4'
  ),
  'i64x2.abs': 0xc0,
  'i64x2.neg': 0xc1,
  'i64x2.all_true': 0xc3,
  'i64x2.bitmask': 0xc4,
  ...seq(
    0xc7,
    'extend_low_i32x4_s extend_high_i32x4_s extend_low_i32x4_u extend_high_i32x4_u shl shr_s shr_u add',
    'i64x2'
  ),
  'i64x2.sub': 0xd1,
  ...seq(
    0xd5,
    `mul eq ne lt_s gt_s le_s ge_s
     extmul_low_i32x4_s extmul_high_i32x4_s extmul_low_i32x4_u extmul_high_i32x4_u`,
    'i64x2'
  ),
  'f32x4.abs': 0xe0,
  'f32x4.neg': 0xe1,
  ...seq(0xe3, 'sqrt add sub mul div min max pmin pmax', 'f32x4'),
  'f64x2.abs': 0xec,
  'f64x2.neg': 0xed,
  ...seq(0xef, 'sqrt add sub mul div min max pmin pmax', 'f64x2'),
  ...seq(
    0xf8,
    `i32x4.trunc_sat_f32x4_s i32x4.trunc_sat_f32x4_u f32x4.convert_i32x4_s f32x4.convert_i32x4_u
     i32x4.trunc_sat_f64x2_s_zero i32x4.trunc_sat_f64x2_u_zero
     f64x2.convert_low_i32x4_s f64x2.convert_low_i32x4_u
     i8x16.relaxed_swizzle i32x4.relaxed_trunc_f32x4_s i32x4.relaxed_trunc_f32x4_u
     i32x4.relaxed_trunc_f64x2_s_zero i32x4.relaxed_trunc_f64x2_u_zero
     f32x4.relaxed_madd f32x4.relaxed_nmadd f64x2.relaxed_madd f64x2.relaxed_nmadd
     i8x16.relaxed_laneselect i16x8.relaxed_laneselect i32x4.relaxed_laneselect i64x2.relaxed_laneselect
     f32x4.relaxed_min f32x4.relaxed_max f64x2.relaxed_min f64x2.relaxed_max
     i16x8.relaxed_q15mulr_s i16x8.relaxed_dot_i8x16_i7x16_s i32x4.relaxed_dot_i8x16_i7x16_add_s`
  ),
}))();

const ATOMIC_MEM_OPS: Record<string, number> = /* @__PURE__ */ (() => {
  const out: Record<string, number> = {
    'atomic.notify': 0x00,
    'i32.atomic.wait': 0x01,
    'i64.atomic.wait': 0x02,
  };
  const ops = ['load', 'store', 'add', 'sub', 'and', 'or', 'xor', 'xchg', 'cmpxchg'];
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    const base = 0x10 + i * 7;
    const u = op === 'store' ? '' : '_u';
    out[`i32.atomic.${op}`] = base;
    out[`i64.atomic.${op}`] = base + 1;
    out[`i32.atomic.${op}8${u}`] = base + 2;
    out[`i32.atomic.${op}16${u}`] = base + 3;
    out[`i64.atomic.${op}8${u}`] = base + 4;
    out[`i64.atomic.${op}16${u}`] = base + 5;
    out[`i64.atomic.${op}32${u}`] = base + 6;
  }
  return out;
})();

/** Lowered module description consumed by `createWasm` and `createJS`. */
export type WasmModule = {
  /** Module name used in generated wrappers and exports. */
  name: string;
  /** Optional linear memory configuration. */
  memory?: {
    size: number;
    import?: boolean;
    export?: boolean;
    shared?: boolean;
    maximum?: number;
  };
  /** Optional static data segments copied into linear memory at instantiation. */
  data?: { offset: number; bytes: Uint8Array }[];
  /** Lowered function declarations and bodies. */
  functions: {
    name: string;
    inputs: TypeVal[];
    outputs: TypeVal[];
    export?: boolean;
    import?: boolean;
    module?: string;
    locals?: { count: bigint; type: LocalType }[];
    instructions?: WasmInstruction[];
  }[];
};
/** Encoded memory limits for Wasm memory sections. */
export type WasmMemoryLimits = {
  /** Encoded limit flags used by the Wasm memory type. */
  flags: {
    /** Reserved flag bit 0. */
    r0?: boolean;
    /** Reserved flag bit 1. */
    r1?: boolean;
    /** Reserved flag bit 2. */
    r2?: boolean;
    /** Reserved flag bit 3. */
    r3?: boolean;
    /** Reserved flag bit 4. */
    r4?: boolean;
    /** Reserved flag bit 5. */
    r5?: boolean;
    /** Marks memory as shared. */
    shared?: boolean;
    /** Marks the limit as carrying a maximum page count. */
    maximum?: boolean;
  };
  /** Initial memory size in Wasm pages. */
  initial: bigint;
  /** Optional maximum memory size in Wasm pages. */
  maximum?: bigint;
};
/** Memory settings returned by `wasmMemoryOpts`. */
export type WasmMemoryOpts = {
  /** Source module memory settings in bytes. */
  modMemory: NonNullable<WasmModule['memory']>;
  /** Encoded Wasm page limits. */
  opts: WasmMemoryLimits;
};

/**
 * Validates static data segments against memory size and filters empty segments.
 *
 * @param data - Optional static data segments from a lowered module.
 * @param memSize - Linear memory size in bytes.
 * @returns Validated non-empty data segments.
 * @throws On wrong argument types. {@link TypeError}
 * @throws On out-of-bounds or negative segment offsets. {@link RangeError}
 * @example
 * ```js
 * validateDataSegments([{ offset: 0, bytes: new Uint8Array([1, 2]) }], 16);
 * ```
 */
export function validateDataSegments(
  data: WasmModule['data'],
  memSize: number
): { offset: number; bytes: Uint8Array }[] {
  const res: { offset: number; bytes: Uint8Array }[] = [];
  if (data === undefined) return res;
  aarray(data, 'mod.data');
  for (const seg of data) {
    if (!P.utils.isPlainObject(seg))
      throw new TypeError(`"mod.data[]" expected object, got type=${typeof seg}`);
    if (!Number.isSafeInteger(seg.offset) || seg.offset < 0)
      throw new RangeError(`data segment offset must be non-negative safe integer: ${seg.offset}`);
    if (!(seg.bytes instanceof Uint8Array))
      throw new TypeError(`data segment bytes expected Uint8Array, got type=${typeof seg.bytes}`);
    if (seg.offset + seg.bytes.length > memSize)
      throw new RangeError(
        `data segment [${seg.offset}, ${seg.offset + seg.bytes.length}) exceeds memory size ${memSize}`
      );
    if (seg.bytes.length) res.push(seg);
  }
  return res;
}

/**
 * Converts byte-sized memory settings into Wasm page limits.
 *
 * @param mod - Lowered module containing optional memory settings.
 * @returns Original memory settings and encoded Wasm memory limits.
 * @throws If shared memory lacks a maximum or initial exceeds maximum. {@link Error}
 * @example
 * ```js
 * wasmMemoryOpts({ name: 'demo', memory: { size: 65536 }, functions: [] });
 * ```
 */
export function wasmMemoryOpts(mod: WasmModule): WasmMemoryOpts {
  if (!P.utils.isPlainObject(mod))
    throw new TypeError(`"mod" expected object, got type=${typeof mod}`);
  const toPages = (bytes: number) => BigInt(Math.ceil(bytes / 2 ** 16));
  const modMemory = mod.memory || { size: 0 };
  const opts: WasmMemoryLimits = {
    flags: { shared: !!modMemory.shared },
    initial: toPages(modMemory.size),
  };
  if (modMemory.maximum !== undefined) {
    opts.flags.maximum = true;
    opts.maximum = toPages(modMemory.maximum);
  }
  if (opts.flags.shared && opts.maximum === undefined)
    throw new Error('shared memory without maximum limit');
  if (opts.maximum !== undefined && opts.initial > opts.maximum)
    throw new Error(
      `memory initial pages ${opts.initial} greater than maximum pages ${opts.maximum}`
    );
  return { modMemory, opts };
}

function encodeValType(type: string, err?: string): number {
  const code = VAL_TYPES[type];
  if (code === undefined) throw new Error(err || `unknown valtype: ${type}`);
  return code;
}

function encodeMemLimits(w: WasmWriter, m: WasmMemoryLimits) {
  w.u8((m.flags.maximum ? 1 : 0) | (m.flags.shared ? 2 : 0));
  w.leb(m.initial);
  if (m.flags.maximum) w.leb(m.maximum!);
}

/**
 * Converts compiler-lowered stack instructions into a Wasm binary.
 *
 * @param mod - Lowered module description.
 * @returns Encoded Wasm binary bytes.
 * @throws If memory limits, signatures, or immediates are invalid. {@link Error}
 * @example
 * ```js
 * createWasm({ name: 'demo', memory: { size: 0 }, functions: [] });
 * ```
 */
export function createWasm(mod: WasmModule): Uint8Array {
  if (!P.utils.isPlainObject(mod))
    throw new TypeError(`"mod" expected object, got type=${typeof mod}`);
  aarray(mod.functions, 'mod.functions');
  const { modMemory, opts: mem } = wasmMemoryOpts(mod);
  const envModule = 'env';
  const types: WasmFunctionType[] = [];
  const typeCache: Record<string, number> = {};
  const addType = (t: WasmFunctionType) => {
    if (t.inputs.includes('void') || t.outputs.includes('void'))
      throw new Error('void is not a valid function signature valtype');
    const omit = { inputs: t.inputs, outputs: t.outputs };
    const key = JSON.stringify(omit);
    if (typeCache[key] !== undefined) return typeCache[key];
    return (typeCache[key] = types.push(omit) - 1);
  };

  const memory: WasmMemoryLimits[] = [];
  const imports: {
    module: string;
    name: string;
    kind: 'function' | 'memory';
    fnType?: number;
    mem?: WasmMemoryLimits;
  }[] = [];
  const exports: { name: string; kind: 'function' | 'memory'; index: number }[] = [];
  if (modMemory.import) {
    imports.push({ module: envModule, name: '_memory', kind: 'memory', mem });
  } else if (modMemory.size !== 0 || modMemory.export) {
    memory.push(mem);
  }
  if (modMemory.export) exports.push({ name: 'memory', kind: 'memory', index: 0 });

  const functionIdx: Record<string, number> = {};
  let functionPos = 0;
  for (const fn of mod.functions) {
    if (!fn.import) continue;
    if (fn.locals || fn.instructions)
      throw new Error('imported function with locals or instructions');
    imports.push({
      module: fn.module || envModule,
      name: fn.name,
      kind: 'function',
      fnType: addType(fn),
    });
    if (functionIdx[fn.name] !== undefined)
      throw new Error(`function ${fn.name} (import) re-declared`);
    const unified = functionPos++;
    functionIdx[fn.name] = unified;
    if (fn.export) exports.push({ name: fn.name, kind: 'function', index: unified });
  }
  const functions: number[] = [];
  const definedFns: WasmModule['functions'] = [];
  for (const fn of mod.functions) {
    if (fn.import) continue;
    functions.push(addType(fn));
    if (functionIdx[fn.name] !== undefined) throw new Error(`function ${fn.name} re-declared`);
    const unified = functionPos++;
    functionIdx[fn.name] = unified;
    if (fn.export) exports.push({ name: fn.name, kind: 'function', index: unified });
    definedFns.push(fn);
  }

  const emitInstr = (w: WasmWriter, instr: WasmInstruction): void => {
    const { TAG: tag, data } = instr;
    if (tag === 'SIMD' || tag === 'THREADS' || tag === 'FC') return emitInstr(w, data);
    if (SIMPLE_OPS[tag] !== undefined) return w.u8(SIMPLE_OPS[tag]);
    if (tag === 'block' || tag === 'loop' || tag === 'if') {
      w.u8(tag === 'block' ? 0x02 : tag === 'loop' ? 0x03 : 0x04);
      if (typeof data === 'string') return w.u8(encodeValType(data));
      const idx = addType({ inputs: data.inputs, outputs: data.outputs });
      if (!Number.isSafeInteger(idx) || idx < 0 || idx > MAX_U32)
        throw new Error(`invalid block type index: ${idx}`);
      // Block typeidx uses signed LEB33 so 64 does not alias empty blocktype 0x40.
      return w.sleb(idx);
    }
    if (tag === 'call') {
      let idx = data;
      if (typeof idx === 'string') {
        if (functionIdx[idx] === undefined) throw new Error(`call: unknown function ${idx}`);
        idx = functionIdx[idx];
      }
      w.u8(0x10);
      return w.leb(idx);
    }
    if (IDX_OPS[tag] !== undefined) {
      w.u8(IDX_OPS[tag]);
      return w.leb(data);
    }
    if (MEM_OPS[tag] !== undefined) {
      w.u8(MEM_OPS[tag]);
      return w.memarg(data);
    }
    if (tag === 'i32.const' || tag === 'i64.const') {
      w.u8(tag === 'i32.const' ? 0x41 : 0x42);
      return w.sleb(data);
    }
    if (tag === 'f32.const') {
      w.u8(0x43);
      return w.bytes(F32LE.encode(data));
    }
    if (tag === 'f64.const') {
      w.u8(0x44);
      return w.bytes(F64LE.encode(data));
    }
    if (tag === 'memory.size' || tag === 'memory.grow') {
      w.u8(tag === 'memory.size' ? 0x3f : 0x40);
      return w.u8(0x00);
    }
    if (tag === 'br_table') {
      w.u8(0x0e);
      w.vec(data.targets, (t: number | bigint) => w.leb(t));
      return w.leb(data.default);
    }
    if (tag === 'call_indirect') {
      w.u8(0x11);
      w.leb(data.type);
      return w.leb(data.table);
    }
    if (tag === 'null') {
      if (data !== 'funcref' && data !== 'externref')
        throw new Error('ref.null immediate must be a reference type');
      w.u8(0xd0);
      return w.u8(VAL_TYPES[data]);
    }
    if (FC_SIMPLE_OPS[tag] !== undefined) {
      w.u8(0xfc);
      return w.leb(FC_SIMPLE_OPS[tag]);
    }
    if (tag === 'memory.copy') {
      w.u8(0xfc);
      w.leb(10);
      w.leb(data.dst);
      return w.leb(data.src);
    }
    if (tag === 'memory.fill') {
      w.u8(0xfc);
      w.leb(11);
      return w.leb(data);
    }
    if (SIMD_SIMPLE_OPS[tag] !== undefined) {
      w.u8(0xfd);
      return w.leb(SIMD_SIMPLE_OPS[tag]);
    }
    if (SIMD_MEM_OPS[tag] !== undefined) {
      w.u8(0xfd);
      w.leb(SIMD_MEM_OPS[tag]);
      return w.memarg(data);
    }
    if (SIMD_MEM_LANE_OPS[tag] !== undefined) {
      const [op, lanes] = SIMD_MEM_LANE_OPS[tag];
      w.u8(0xfd);
      w.leb(op);
      w.memarg(data.mem);
      return w.lane(data.lane, lanes);
    }
    if (SIMD_LANE_OPS[tag] !== undefined) {
      const [op, lanes] = SIMD_LANE_OPS[tag];
      w.u8(0xfd);
      w.leb(op);
      return w.lane(data, lanes);
    }
    if (tag === 'v128.const') {
      w.u8(0xfd);
      w.leb(0x0c);
      let v = BigInt.asUintN(128, BigInt(data));
      for (let i = 0; i < 16; i++) {
        w.u8(Number(v & _0xffn));
        v >>= _8n;
      }
      return;
    }
    if (tag === 'i8x16.shuffle') {
      w.u8(0xfd);
      w.leb(0x0d);
      if (!Array.isArray(data) || data.length !== 16)
        throw new Error('i8x16.shuffle expects 16 lane indices');
      for (let i = 0; i < 16; i++) w.lane(data[i], 32);
      return;
    }
    if (tag === 'atomic.fence') {
      w.u8(0xfe);
      w.leb(0x03);
      return w.u8(0x00);
    }
    if (ATOMIC_MEM_OPS[tag] !== undefined) {
      w.u8(0xfe);
      w.leb(ATOMIC_MEM_OPS[tag]);
      return w.memarg(data);
    }
    throw new Error(`unknown wasm instruction: ${tag}`);
  };

  // Encode code bodies first so any block/loop/if multi-value typeidx is added to `types`.
  const bodies: Uint8Array[] = [];
  for (const fn of definedFns) {
    if (!fn.locals || !fn.instructions)
      throw new Error(`function ${fn.name} without locals or instructions`);
    const body = new WasmWriter();
    body.vec(fn.locals, (l) => {
      if ((l.type as string) === 'void') throw new Error('void is not a valid local valtype');
      body.leb(l.count);
      body.u8(encodeValType(l.type));
    });
    for (const instr of fn.instructions) emitInstr(body, instr);
    bodies.push(body.finish());
  }

  const data = validateDataSegments(mod.data, modMemory.size);

  const out = new WasmWriter();
  out.bytes([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]); // \0asm v1
  if (types.length) {
    out.section(1, (s) =>
      s.vec(types, (t) => {
        s.u8(0x60);
        s.vec(t.inputs, (v) => s.u8(encodeValType(v)));
        s.vec(t.outputs, (v) => s.u8(encodeValType(v)));
      })
    );
  }
  if (imports.length) {
    out.section(2, (s) =>
      s.vec(imports, (imp) => {
        s.str(imp.module);
        s.str(imp.name);
        s.u8(KIND_CODE[imp.kind]);
        if (imp.kind === 'function') s.leb(imp.fnType!);
        else encodeMemLimits(s, imp.mem!);
      })
    );
  }
  if (functions.length) out.section(3, (s) => s.vec(functions, (t) => s.leb(t)));
  if (memory.length) out.section(5, (s) => s.vec(memory, (m) => encodeMemLimits(s, m)));
  if (exports.length) {
    out.section(7, (s) =>
      s.vec(exports, (exp) => {
        s.str(exp.name);
        s.u8(KIND_CODE[exp.kind]);
        s.leb(exp.index);
      })
    );
  }
  if (bodies.length) {
    out.section(10, (s) =>
      s.vec(bodies, (b) => {
        s.leb(b.length);
        s.bytes(b);
      })
    );
  }
  if (data.length) {
    out.section(11, (s) =>
      s.vec(data, (seg) => {
        s.leb(0); // active segment in memory 0
        s.u8(0x41); // i32.const
        s.sleb(BigInt.asIntN(32, BigInt(seg.offset)));
        s.u8(0x0b); // end
        s.leb(seg.bytes.length);
        s.bytes(seg.bytes);
      })
    );
  }
  return out.finish();
}
