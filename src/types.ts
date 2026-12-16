import * as P from 'micro-packed';
import { as, FnOp, type CompilerOpts, type ModuleGraph } from './codegen.ts';
import type { GetOps, Val } from './module.ts'; // Circular type-definitions, yay!
import { Module, type RetType } from './module.ts';
import * as utils from './utils.ts';

const _0n = /* @__PURE__ */ BigInt(0);
const _1n = /* @__PURE__ */ BigInt(1);
const I64_MASK_N: bigint = /* @__PURE__ */ BigInt(-1);
const U64_MASK_N: bigint = /* @__PURE__ */ BigInt('0xffffffffffffffff');
const U128_MASK_N: bigint = /* @__PURE__ */ (_1n << BigInt(128)) - _1n;
const U256_MASK_N: bigint = /* @__PURE__ */ (_1n << BigInt(256)) - _1n;
const I_MASK = -1;
const U32_MASK = 0xffff_ffff;
const U16_MASK = 0xffff;
const U8_MASK = 0xff;

// NOTE: separate from type metadata for tree-shaking in runtime.
/** Binary coders for every scalar and SIMD compiler type. */
export const TypeCoders: Record<TypeName, P.CoderType<any>> = /* @__PURE__ */ (() => {
  const scalars: Record<string, P.CoderType<any>> = {
    i8: P.I8,
    u8: P.U8,
    i16: P.I16LE,
    u16: P.U16LE,
    i32: P.I32LE,
    u32: P.U32LE,
    f32: utils.F32LE,
    i64: P.I64LE,
    u64: P.U64LE,
    f64: utils.F64LE,
    i128: P.I128LE,
    u128: P.U128LE,
    i256: P.I256LE,
    u256: P.U256LE,
  };
  const coders: Record<string, P.CoderType<any>> = { ...scalars };
  for (const [k, c] of Object.entries(scalars))
    for (const n of [2, 4, 8, 16]) coders[`${k}x${n}`] = P.array(n, c);
  return utils.deepFreeze(coders) as Record<TypeName, P.CoderType<any>>;
})();

// prettier-ignore
const TYPES = {
  i8:    { signed: true,  float: false, width: 8,  lanes: 1 },
  u8:    { signed: false, float: false, width: 8,  lanes: 1 },
  i16:   { signed: true,  float: false, width: 16, lanes: 1 },
  u16:   { signed: false, float: false, width: 16, lanes: 1 },
  i32:   { signed: true,  float: false, width: 32, lanes: 1 },
  u32:   { signed: false, float: false, width: 32, lanes: 1 },
  f32:   { signed: true,  float: true,  width: 32, lanes: 1 },
  i64:   { signed: true,  float: false, width: 64, lanes: 1 },
  u64:   { signed: false, float: false, width: 64, lanes: 1 },
  f64:   { signed: true,  float: true,  width: 64, lanes: 1 },
  i128:  { signed: true,  float: false, width: 128, lanes: 1 },
  u128:  { signed: false, float: false, width: 128, lanes: 1 },
  i256:  { signed: true,  float: false, width: 256, lanes: 1 },
  u256:  { signed: false, float: false, width: 256, lanes: 1 },
  // SIMD 8-bit
  i8x16: { signed: true,  float: false, width: 8,  lanes: 16 },
  u8x16: { signed: false, float: false, width: 8,  lanes: 16 },
  // SIMD 16-bit
  i16x8: { signed: true,  float: false, width: 16, lanes: 8 },
  u16x8: { signed: false, float: false, width: 16, lanes: 8 },
  i16x16:{ signed: true,  float: false, width: 16, lanes: 16 },
  u16x16:{ signed: false, float: false, width: 16, lanes: 16 },
  // SIMD 32-bit
  i32x4: { signed: true,  float: false, width: 32, lanes: 4 },
  u32x4: { signed: false, float: false, width: 32, lanes: 4 },
  f32x4: { signed: true,  float: true,  width: 32, lanes: 4 },
  i32x8: { signed: true,  float: false, width: 32, lanes: 8 },
  u32x8: { signed: false, float: false, width: 32, lanes: 8 },
  f32x8: { signed: true,  float: true,  width: 32, lanes: 8 },
  i32x16:{ signed: true,  float: false, width: 32, lanes: 16 },
  u32x16:{ signed: false, float: false, width: 32, lanes: 16 },
  f32x16:{ signed: true,  float: true,  width: 32, lanes: 16 },
  // SIMD 64-bit
  i64x2: { signed: true,  float: false, width: 64, lanes: 2 },
  u64x2: { signed: false, float: false, width: 64, lanes: 2 },
  f64x2: { signed: true,  float: true,  width: 64, lanes: 2 },
  i64x4: { signed: true,  float: false, width: 64, lanes: 4 },
  u64x4: { signed: false, float: false, width: 64, lanes: 4 },
  f64x4: { signed: true,  float: true,  width: 64, lanes: 4 },
  i64x8: { signed: true,  float: false, width: 64, lanes: 8 },
  u64x8: { signed: false, float: false, width: 64, lanes: 8 },
  f64x8: { signed: true,  float: true,  width: 64, lanes: 8 },
  i64x16:{ signed: true,  float: false, width: 64, lanes: 16 },
  u64x16:{ signed: false, float: false, width: 64, lanes: 16 },
  f64x16:{ signed: true,  float: true,  width: 64, lanes: 16 },
  // SIMD 128-bit
  i128x2:  { signed: true,  float: false, width: 128, lanes: 2 },
  u128x2:  { signed: false, float: false, width: 128, lanes: 2 },
  i128x4:  { signed: true,  float: false, width: 128, lanes: 4 },
  u128x4:  { signed: false, float: false, width: 128, lanes: 4 },
  i128x8:  { signed: true,  float: false, width: 128, lanes: 8 },
  u128x8:  { signed: false, float: false, width: 128, lanes: 8 },
  i128x16: { signed: true,  float: false, width: 128, lanes: 16 },
  u128x16: { signed: false, float: false, width: 128, lanes: 16 },
  // SIMD 256-bit
  i256x2:  { signed: true,  float: false, width: 256, lanes: 2 },
  u256x2:  { signed: false, float: false, width: 256, lanes: 2 },
  i256x4:  { signed: true,  float: false, width: 256, lanes: 4 },
  u256x4:  { signed: false, float: false, width: 256, lanes: 4 },
  i256x8:  { signed: true,  float: false, width: 256, lanes: 8 },
  u256x8:  { signed: false, float: false, width: 256, lanes: 8 },
  i256x16: { signed: true,  float: false, width: 256, lanes: 16 },
  u256x16: { signed: false, float: false, width: 256, lanes: 16 },
} as const;

/** Open interface backing the public `TypeName` string union. */
export interface TypeDict extends Record<keyof typeof TYPES, unknown> {}
/** Every known compiler type name. */
export type TypeName = keyof TypeDict;
// Derive sets from predicates
type LooseSet<T extends string> = Set<T> & { has(v: string): v is T };
type ArrVal<T extends readonly unknown[]> = T[number];
const opsCompareFloatItems = ['isNaN'] as const;
const opsCompareBaseItems = ['eq', 'ne', 'lt', 'gt', 'le', 'ge', 'eqz'] as const;
const opsBasicItems = [
  'swapEndianness',
  'add',
  'mul',
  'sub',
  'div',
  'rem',
  'min',
  'max',
  'eq',
  'ne',
  'lt',
  'gt',
  'le',
  'ge',
  'eqz',
] as const;
const opsShiftsItems = ['shr', 'shl', 'rotr', 'rotl'] as const;
const opsIntItems = [
  'and',
  'or',
  'xor',
  'andnot',
  'not',
  'clz',
  'ctz',
  'popcnt',
  'shr',
  'shl',
  'rotr',
  'rotl',
] as const;
const opsSignedItems = ['abs', 'neg'] as const;
const opsCompareItems = ['eq', 'ne', 'lt', 'gt', 'le', 'ge', 'eqz', 'isNaN'] as const;
const opsFloatItems = ['sqrt', 'ceil', 'floor', 'trunc', 'nearest', 'copysign', 'isNaN'] as const;
const opsAtomicsItems = ['add', 'sub', 'and', 'or', 'xor'] as const;
const opsVariadicItems = ['add', 'mul', 'and', 'xor', 'or', 'min', 'max'] as const;
const ops1ArgItems = [
  'swapEndianness',
  'not',
  'clz',
  'ctz',
  'popcnt',
  'abs',
  'neg',
  'sqrt',
  'ceil',
  'floor',
  'trunc',
  'nearest',
  'eqz',
  'isNaN',
] as const;
const ops2ArgItems = [
  'and',
  'or',
  'xor',
  'andnot',
  'add',
  'mul',
  'sub',
  'div',
  'rem',
  'min',
  'max',
  'copysign',
  'eq',
  'ne',
  'lt',
  'gt',
  'le',
  'ge',
] as const;
type OpsCompareFloatName = ArrVal<typeof opsCompareFloatItems>;
type OpsCompareBaseName = ArrVal<typeof opsCompareBaseItems>;
/** Basic arithmetic and comparison operation name union. */
export type OpsBasic = ArrVal<typeof opsBasicItems>;
/** Shift and rotate operation name union. */
export type OpsShifts = ArrVal<typeof opsShiftsItems>;
/** Integer-only operation name union. */
export type OpsInt = ArrVal<typeof opsIntItems>;
/** Signed-number operation name union. */
export type OpsSigned = ArrVal<typeof opsSignedItems>;
/** Comparison operation name union. */
export type OpsCompare = ArrVal<typeof opsCompareItems>;
/** Floating-point-only operation name union. */
export type OpsFloat = ArrVal<typeof opsFloatItems>;
/** Atomic read-modify-write operation name union. */
export type OpsAtomics = ArrVal<typeof opsAtomicsItems>;
/** Variadic operation name union. */
export type OpsVariadic = ArrVal<typeof opsVariadicItems>;
/** Unary operation name union. */
export type Ops1Arg = ArrVal<typeof ops1ArgItems>;
/** Binary operation name union. */
export type Ops2Arg = ArrVal<typeof ops2ArgItems>;
const filter = <K extends TypeName>(pred: (d: (typeof TYPES)[K]) => boolean): LooseSet<K> =>
  utils.deepFreeze(
    new Set(
      Object.entries(TYPES)
        .filter(([_, d]) => pred(d as any))
        .map(([k]) => k)
    )
  ) as any;
type FilterKeys<T, P> = { [K in keyof T]: T[K] extends P ? K : never }[keyof T];
/** Type names whose lane width is 32 bits. */
export type Width32 = FilterKeys<typeof TYPES, { width: 32 }>;
/** Type names whose lane width is 32 bits. */
export const Width32 = /* @__PURE__ */ filter((d) => d.width === 32) as LooseSet<Width32>;
/** Type names whose lane width is 16 bits. */
export type Width16 = FilterKeys<typeof TYPES, { width: 16 }>;
/** Type names whose lane width is 16 bits. */
export const Width16 = /* @__PURE__ */ filter((d) => d.width === 16) as LooseSet<Width16>;
/** Type names whose lane width is 8 bits. */
export type Width8 = FilterKeys<typeof TYPES, { width: 8 }>;
/** Type names whose lane width is 8 bits. */
export const Width8 = /* @__PURE__ */ filter((d) => d.width === 8) as LooseSet<Width8>;
/** Type names whose lane width is 64 bits. */
export type Width64 = FilterKeys<typeof TYPES, { width: 64 }>;

/** Type names whose lane width is 64 bits. */
export const Width64 = /* @__PURE__ */ filter((d) => d.width === 64) as LooseSet<Width64>;
/** Scalar type names with exactly one lane. */
export type ScalarType = FilterKeys<typeof TYPES, { lanes: 1 }>;
/** Scalar type names with exactly one lane. */
export const ScalarType = /* @__PURE__ */ filter((d) => d.lanes === 1) as LooseSet<ScalarType>;
/** SIMD type names with more than one lane. */
export type SIMDType = Exclude<TypeName, ScalarType>;
/** SIMD type names with more than one lane. */
export const SIMDType = /* @__PURE__ */ filter((d) => d.lanes > 1) as LooseSet<SIMDType>;
/** Floating-point type names. */
export type FloatType = FilterKeys<typeof TYPES, { float: true }>;
/** Floating-point type names. */
export const FloatType = /* @__PURE__ */ filter((d) => d.float) as LooseSet<FloatType>;
/** Integer type names. */
export type IntType = FilterKeys<typeof TYPES, { float: false }>;
/** Integer type names. */
export const IntType = /* @__PURE__ */ filter((d) => !d.float) as LooseSet<IntType>;
/** Signed type names. */
export type SignedType = FilterKeys<typeof TYPES, { signed: true }>;
/** Signed type names. */
export const SignedType = /* @__PURE__ */ filter((d) => d.signed) as LooseSet<SignedType>;
/** Unsigned type names. */
export type UnsignedType = FilterKeys<typeof TYPES, { signed: false }>;
/** Unsigned type names. */
export const UnsignedType = /* @__PURE__ */ filter((d) => !d.signed) as LooseSet<UnsignedType>;
/** 128-bit and 256-bit integer type names. */
export type BigIntType = FilterKeys<typeof TYPES, { float: false; width: 128 | 256 }>;
/** 128-bit and 256-bit integer type names. */
export const BigIntType = /* @__PURE__ */ filter(
  (d) => !d.float && (d.width === 128 || d.width === 256)
) as LooseSet<BigIntType>;
/** Scalar 128-bit and 256-bit integer type names. */
export type BigIntScalarType = Extract<BigIntType, ScalarType>;
/** Scalar 128-bit and 256-bit integer type names. */
export const BigIntScalarType = /* @__PURE__ */ filter(
  (d) => d.lanes === 1 && !d.float && (d.width === 128 || d.width === 256)
) as LooseSet<BigIntScalarType>;
/** Scalar and SIMD integer type names narrower than 32 bits. */
export type SmallIntType = FilterKeys<typeof TYPES, { float: false; width: 8 | 16 }>;
/** Scalar and SIMD integer type names narrower than 32 bits. */
export const SmallIntType = /* @__PURE__ */ filter(
  (d) => !d.float && (d.width === 8 || d.width === 16)
) as LooseSet<SmallIntType>;
// Build the public name list through a pure call so single-export bundles can drop it when unused.
/** Runtime list of non-bigint type names used by generators. */
export const TypeName: TypeName[] = /* @__PURE__ */ (() =>
  utils.deepFreeze(
    Object.keys(TYPES).filter((k) => !BigIntType.has(k as TypeName)) as TypeName[]
  ))();

/** Scalar lane type extracted from a scalar or SIMD type name. */
export type ScalarOf<N extends TypeName> = N extends `${infer P}x${number}`
  ? Extract<P, TypeName>
  : N;
/**
 * Returns the scalar lane type for a scalar or SIMD type name.
 *
 * @param t - Type name to inspect.
 * @returns Scalar lane type name.
 * @example
 * ```js
 * ScalarOf('u32x4');
 * ```
 */
export const ScalarOf = <T extends TypeName>(t: T): ScalarOf<T> => {
  if (typeof t !== 'string') throw new TypeError(`"t" expected string, got type=${typeof t}`);
  return t.split('x')[0] as ScalarOf<T>;
};

/** SIMD lane count extracted from a type name. */
export type LanesOf<N extends TypeName> = N extends `${string}x${infer L extends number}`
  ? L extends number
    ? L
    : never
  : 1;

/**
 * Returns the lane count for a scalar or SIMD type name.
 *
 * @param type - Type name to inspect.
 * @returns Number of lanes, with scalars returning `1`.
 * @example
 * ```js
 * lanesOf('u32x4');
 * ```
 */
export function lanesOf(type: TypeName): 1 | 2 | 4 | 8 | 16 {
  if (typeof type !== 'string')
    throw new TypeError(`"type" expected string, got type=${typeof type}`);
  if (type.endsWith('x16')) return 16;
  if (type.endsWith('x8')) return 8;
  if (type.endsWith('x4')) return 4;
  if (type.endsWith('x2')) return 2;
  return 1;
}

/**
 * Returns the byte size of one value of a type.
 *
 * @param type - Type name to inspect.
 * @returns Byte size including all lanes for SIMD types.
 * @example
 * ```js
 * sizeof('u32x4');
 * ```
 */
export const sizeof = (type: TypeName): number => {
  if (typeof type !== 'string')
    throw new TypeError(`"type" expected string, got type=${typeof type}`);
  // Required in runtime, otherwise would be: return TypeCoders[type].size!;
  return (TYPES[type].width / 8) * lanesOf(type);
};

/**
 * Adds a lane suffix to a scalar type, leaving SIMD types unchanged.
 *
 * @param type - Scalar or SIMD type name.
 * @param lanes - Lane count to add to scalar types.
 * @returns SIMD type name.
 * @example
 * ```js
 * addLanes('u32', 4);
 * ```
 */
export const addLanes = (type: TypeName, lanes: number): SIMDType =>
  (ScalarType.has(type) ? `${type}x${lanes}` : type) as SIMDType;

/**
 * Returns the smallest native-width SIMD type for a scalar lane type.
 *
 * @param type - Scalar or SIMD type name.
 * @returns SIMD type with at least 128-bit total width.
 * @example
 * ```js
 * minSimdType('u32');
 * ```
 */
export const minSimdType = (type: TypeName): SIMDType => {
  if (typeof type !== 'string')
    throw new TypeError(`"type" expected string, got type=${typeof type}`);
  const w = TYPES[type].width;
  return addLanes(type, w >= 64 ? 2 : w === 32 ? 4 : w === 16 ? 8 : 16) as SIMDType;
};

/**
 * Normalizes unsigned integer type names to their signed-width equivalent.
 *
 * @param t - Type name to normalize.
 * @returns Type name with an `i` prefix for integer widths.
 * @example
 * ```js
 * normSignedness('u32x4');
 * ```
 */
export const normSignedness = (t: TypeName): TypeName => {
  if (typeof t !== 'string') throw new TypeError(`"t" expected string, got type=${typeof t}`);
  return t.replace('u', 'i') as TypeName;
};

/** Mask result type for comparisons over a source type. */
export type MaskType<T extends TypeName> = T extends SIMDType
  ? Extract<
      `${T extends BigIntType
        ? T extends `${'i' | 'u'}256x${number}`
          ? 'u256'
          : 'u128'
        : T extends Width64
          ? 'u64'
          : T extends Width32
            ? 'u32'
            : T extends Width16
              ? 'u16'
              : 'u8'}x${LanesOf<T>}`,
      TypeName
    >
  : 'u32';

/**
 * Returns the comparison mask type for a source type.
 *
 * @param type - Source type name.
 * @returns `u32` for scalars or lane-matched unsigned SIMD mask type.
 * @example
 * ```js
 * maskType('i16x8');
 * ```
 */
export const maskType = <T extends TypeName>(type: T): MaskType<T> => {
  if (!SIMDType.has(type)) return 'u32' as MaskType<T>;
  const w = TYPES[type].width;
  const scalar =
    w === 256 ? 'u256' : w === 128 ? 'u128' : w === 64 ? 'u64' : w === 32 ? 'u32' : w === 16 ? 'u16' : 'u8';
  return addLanes(scalar, lanesOf(type)) as MaskType<T>;
};

const defSet = <const T extends readonly string[]>(arr: T): LooseSet<T[number]> =>
  utils.deepFreeze(new Set(arr)) as LooseSet<T[number]>;
const opsCompareFloat: LooseSet<OpsCompareFloatName> = /* @__PURE__ */ defSet(opsCompareFloatItems);
const opsCompareBase: LooseSet<OpsCompareBaseName> = /* @__PURE__ */ defSet(opsCompareBaseItems);
/** Basic arithmetic and comparison operation names. */
export const opsBasic: LooseSet<OpsBasic> = /* @__PURE__ */ defSet(opsBasicItems);
/** Shift and rotate operation names. */
export const opsShifts: LooseSet<OpsShifts> = /* @__PURE__ */ defSet(opsShiftsItems);
/** Integer-only operation names. */
export const opsInt: LooseSet<OpsInt> = /* @__PURE__ */ defSet(opsIntItems);
/** Signed-number operation names. */
export const opsSigned: LooseSet<OpsSigned> = /* @__PURE__ */ defSet(opsSignedItems);
/** Comparison operation names. */
export const opsCompare: LooseSet<OpsCompare> = /* @__PURE__ */ defSet(opsCompareItems);
/** Floating-point-only operation names. */
export const opsFloat: LooseSet<OpsFloat> = /* @__PURE__ */ defSet(opsFloatItems);
/** Atomic read-modify-write operation names. */
export const opsAtomics: LooseSet<OpsAtomics> = /* @__PURE__ */ defSet(opsAtomicsItems);
/** Variadic operation names. */
export const opsVariadic: LooseSet<OpsVariadic> = /* @__PURE__ */ defSet(opsVariadicItems);
/** Unary operation names. */
export const ops1Arg: LooseSet<Ops1Arg> = /* @__PURE__ */ defSet(ops1ArgItems);
/** Binary operation names. */
export const ops2Arg: LooseSet<Ops2Arg> = /* @__PURE__ */ defSet(ops2ArgItems);

/** Any supported non-atomic operation name. */
export type OpName = OpsBasic | OpsShifts | OpsInt | OpsSigned | OpsCompare | OpsFloat;

type OpsForType<T extends TypeName> =
  | OpsBasic
  | (T extends FloatType ? OpsFloat : never)
  | (T extends SignedType ? OpsSigned : never)
  | (T extends IntType ? OpsInt : never);

/**
 * Returns operation names valid for a type.
 *
 * @param type - Type whose operation set is requested.
 * @returns Set of valid operation names for that type.
 * @example
 * ```js
 * opsForType('u32');
 * ```
 */
export function opsForType<T extends TypeName>(type: T): LooseSet<OpsForType<T>> {
  const sets: LooseSet<string>[] = [opsBasic, opsCompareBase];
  if (FloatType.has(type)) sets.push(opsFloat, opsCompareFloat);
  if (SignedType.has(type)) sets.push(opsSigned);
  if (IntType.has(type)) sets.push(opsInt, opsShifts);
  return new Set(sets.flatMap((s) => [...s])) as LooseSet<OpsForType<T>>;
}

type SigRetForOp<O extends OpName, V, Mask> = O extends OpsCompare ? Mask : V;
// prettier-ignore
type SigForOp<O extends OpName, V, Shift, Mask> =
  O extends OpsShifts ? (value: V, shift: Shift) => SigRetForOp<O, V, Mask> :
  O extends OpsVariadic ? (...args: V[]) => SigRetForOp<O, V, Mask> :
  O extends Ops2Arg ? (a: V, b: V) => SigRetForOp<O, V, Mask> :
  O extends Ops1Arg ? (a: V) => SigRetForOp<O, V, Mask> :
  never;

/** Operation function signatures specialized for a value representation. */
export type OpsFnForType<T extends TypeName, V, Shift, Mask> = {
  [K in OpsForType<T>]: SigForOp<K, V, Shift, Mask>;
};

function checkType(fn: ModuleGraph, type: TypeName, op: FnOp) {
  const nodeType = nodeRetType(fn, op);
  if (normSignedness(nodeType) !== normSignedness(type)) {
    console.error('NODE', fn.ops.get(op.idx));
    throw new Error(`wrong type: ${nodeType}, expected: ${type}`);
  }
}

type SIMDZip = { encode(values: FnOp[]): FnOp[]; decode(values: FnOp[]): FnOp[] };
type SIMDMasks = {
  '64x2': { reverseBytes: number[] };
  '32x4': { reverseBytes: number[] };
  '16x8': { reverse: number[] };
};
type SIMDUtilsAPI = {
  checkLane(lanes: number, lane: number): number;
  checkShufflePattern(bytes: number, pattern: number[]): number[];
  shuffleLanes(laneSize: number, pattern: number[], bytes?: number): number[];
  MASKS: SIMDMasks;
  getZip(f: GetOpsFnOp<SIMDType>): SIMDZip;
  interleaveStream(f: GetOpsFnOp<SIMDType>): SIMDZip;
};
/** Shared SIMD lane, shuffle, and interleave helpers used by codegen and rewrites. */
export const SIMDUtils: SIMDUtilsAPI = /* @__PURE__ */ utils.deepFreeze({
  checkLane: (lanes: number, lane: number) => {
    if (!Number.isSafeInteger(lane) || lane < 0 || lane >= lanes)
      throw new Error(`invalid SIMD lane: ${lane} not in [0, ${lanes})`);
    return lane;
  },
  checkShufflePattern: (bytes: number, pattern: number[]) => {
    utils.aarray(pattern, 'pattern');
    if (pattern.length !== bytes)
      throw new Error(`invalid SIMD shuffle pattern length: ${pattern.length}, expected ${bytes}`);
    for (const i of pattern) SIMDUtils.checkLane(bytes * 2, i);
    return pattern;
  },
  // Convert lane pattern to byte pattern
  shuffleLanes: (laneSize: number, pattern: number[], bytes = 32) => {
    utils.aarray(pattern, 'pattern');
    // Default is two v128 inputs: 2 * v128.size = 2 * 16 = 32 bytes.
    const x = utils.chunks(utils.seq(bytes), laneSize);
    return pattern.flatMap((i) => {
      SIMDUtils.checkLane(x.length, i);
      return x[i];
    });
  },
  MASKS: {
    '64x2': { reverseBytes: [7, 6, 5, 4, 3, 2, 1, 0, 15, 14, 13, 12, 11, 10, 9, 8] },
    '32x4': { reverseBytes: [3, 2, 1, 0, 7, 6, 5, 4, 11, 10, 9, 8, 15, 14, 13, 12] },
    '16x8': { reverse: [7, 6, 5, 4, 3, 2, 1, 0] },
  },
  getZip: (f: GetOpsFnOp<SIMDType>) => {
    const n = lanesOf(f.name);
    if (![2, 4, 8, 16].includes(n))
      throw new Error('wrong number of lanes (only 2, 4, 8, 16 supported)');
    const lo = Array.from({ length: n }, (_, i) => (i >> 1) + (i & 1 ? n : 0));
    const hi = lo.map((x) => x + (n >> 1));
    const transpose = (values: FnOp[]) => {
      let cur = values.slice();
      for (let step = cur.length >> 1; step >= 1; step >>= 1) {
        const next = cur.slice();
        for (let i = 0; i < cur.length; i += step * 2) {
          for (let j = 0; j < step; j++) {
            const a = i + j;
            const b = a + step;
            next[a] = f.shuffleLanes(cur[a], cur[b], lo);
            next[b] = f.shuffleLanes(cur[a], cur[b], hi);
          }
        }
        cur = next;
      }
      return cur;
    };
    return { encode: transpose, decode: transpose };
  },
  interleaveStream: (f: GetOpsFnOp<SIMDType>) => ({
    // Encodes sequantial chunks of data into SIMD friendly format: [chunk0, chunk1] -> [chunk0[0], chunk1[1], ...]
    // simd version to raw bytes
    encode(values: FnOp[]) {
      checkInterleave(f.name, values);
      const lanes = lanesOf(f.name);
      const perStream = (values.length / lanes) | 0;
      const out: FnOp[] = [];
      for (let t = 0; t < perStream; t++) {
        // load one vector from each stream block
        const A: FnOp[] = [];
        for (let s = 0; s < lanes; s++) A.push(values[s * perStream + t]);
        const zip = SIMDUtils.getZip(f as any);
        out.push(...zip.encode(A));
      }
      return out;
    },
    // raw bytes to simd version
    decode(values: FnOp[]) {
      checkInterleave(f.name, values);
      const lanes = lanesOf(f.name);
      const perStream = (values.length / lanes) | 0;
      // process tiles of `lanes` interleaved vectors
      const out = values.slice();
      for (let t = 0; t < perStream; t++) {
        const base = t * lanes;
        const zip = SIMDUtils.getZip(f as any);
        const r = zip.decode(values.slice(base, base + lanes));
        for (let i = 0; i < r.length; i++) out[i * perStream + t] = r[i];
      }
      return out;
    },
  }),
});

/**
 * Reinterprets a signed 32-bit value as unsigned.
 *
 * @param x - Number or bigint to wrap to 32 bits.
 * @returns Unsigned 32-bit bigint.
 * @example
 * ```js
 * i32ToU32(-1);
 * ```
 */
export const i32ToU32 = (x: number | bigint): bigint => {
  if (typeof x !== 'number' && typeof x !== 'bigint')
    throw new TypeError(`"x" expected number or bigint, got type=${typeof x}`);
  return BigInt.asUintN(32, BigInt(x));
};
/**
 * Reinterprets a signed 64-bit value as unsigned.
 *
 * @param x - Number or bigint to wrap to 64 bits.
 * @returns Unsigned 64-bit bigint.
 * @example
 * ```js
 * i64ToU64(-1n);
 * ```
 */
export const i64ToU64 = (x: number | bigint): bigint => BigInt.asUintN(64, BigInt(x));
/**
 * Reinterprets an unsigned 32-bit value as signed.
 *
 * @param x - Number or bigint to wrap to 32 bits.
 * @returns Signed 32-bit bigint.
 * @example
 * ```js
 * u32ToI32(0xffff_ffff);
 * ```
 */
export const u32ToI32 = (x: number | bigint): bigint => {
  if (typeof x !== 'number' && typeof x !== 'bigint')
    throw new TypeError(`"x" expected number or bigint, got type=${typeof x}`);
  return BigInt.asIntN(32, BigInt(x));
};
/**
 * Reinterprets an unsigned 64-bit value as signed.
 *
 * @param x - Number or bigint to wrap to 64 bits.
 * @returns Signed 64-bit bigint.
 * @example
 * ```js
 * u64ToI64(0xffff_ffff_ffff_ffffn);
 * ```
 */
export const u64ToI64 = (x: number | bigint): bigint => BigInt.asIntN(64, BigInt(x));

function checkInterleave(type: TypeName, values: FnOp[]) {
  const lanes = lanesOf(type);
  if (!Array.isArray(values)) throw new Error('interleave: expected array');
  if (values.length % lanes !== 0)
    throw new Error('interleave: values.length not multiple of lanes');
  return values;
}

type MapVals<A extends readonly unknown[], To> = { [I in keyof A]: ReplaceVal<A[I], To> };

// prettier-ignore
/** Replaces branded compiler values inside a type with another representation. */
export type ReplaceVal<T, To> =
  T extends Val<any, any> ? To :   // replace branded value type
  T extends (...args: infer A) => infer R ? (...args: MapVals<A, To>) => ReplaceVal<R, To> : // functions
  // T extends readonly (infer U)[] ? readonly ReplaceVal<U, To>[] : // tuples
  T extends (infer U)[] ? ReplaceVal<U, To>[] : // arrays
  T extends object ? { [K in keyof T]: ReplaceVal<T[K], To> } : // objects
  T; // primitives

/** Operation helper surface specialized to raw `FnOp` values. */
export type GetOpsFnOp<T extends TypeName> = ReplaceVal<GetOps<T>, FnOp>;
function genType<T extends TypeName>(fn: ModuleGraph, name: T): GetOpsFnOp<T> {
  const lanes = lanesOf(name);
  const coder = TypeCoders[name];
  const isBig = BigIntType.has(name);
  const res: Record<string, any> = {
    name,
    const: (value: number | bigint) => {
      if ((Width64.has(name) && IntType.has(name)) || isBig) value = BigInt(value);
      else {
        value = Number(value);
        // Keep f64 constants at JS double precision; only f32 lanes are rounded before encoding.
        if (FloatType.has(name) && Width32.has(name)) value = Math.fround(value);
      }
      const bytes = coder.encode(SIMDType.has(name) ? new Array(lanes).fill(value) : value);
      return fn.op(name, 'const', [], { value: SIMDType.has(name) ? bytes : value, type: name });
    },
    laneOffsets: (offset?: number) => res['const'](0 + (offset || 0)),
    select: (cond: FnOp, a: FnOp, b: FnOp) => {
      const condType = nodeRetType(fn, cond);
      if (
        SIMDType.has(name) &&
        SIMDType.has(condType) &&
        (condType === maskType(name) ||
          (lanesOf(name) === lanesOf(condType) && sizeof(name) === sizeof(condType)))
      ) {
        return fn.op(name, 'bitselect', [a, b, cond]);
      }
      // these will be like u64.eq(something), which returns i32 which we can use in normal select
      return fn.op(name, 'select', [a, b, cond]);
    },
    swapEndianness: (lhs: FnOp) => {
      if (BigIntType.has(name)) return fn.op(name, 'swapEndianness', [lhs]);
      if (SIMDType.has(name)) {
        if (Width8.has(name)) return lhs;
        if (Width16.has(name))
          return fn.op(name, 'shuffle', [lhs, lhs], { pattern: utils.seq(16).map((i) => i ^ 1) });
        return fn.op(name, 'shuffle', [lhs, lhs], {
          pattern: SIMDUtils.MASKS[Width32.has(name) ? '32x4' : '64x2'].reverseBytes,
        });
      }
      if (name === 'i8' || name === 'u8' || name === 'i16' || name === 'u16')
        return fn.op(name, 'swapEndianness', [lhs]);
      // arm/x86 asm has nice instructions for bswap, but v8 won't create them from code (only dataview stuff).
      // byteswap for u64 is 8 shifts + 8 ands (mask), then something like 4 or, which is a lot.
      // fortunately we have SIMD where we can do this in 1 instrct (swizzle would be rev32/rev64 on vector)
      const vTypeName = minSimdType(name);
      const vT = fn.types[vTypeName];
      const a = convert(fn, name, vTypeName, lhs)[0]; // splat
      const b = vT.swapEndianness(a);
      return convert(fn, vTypeName, name, b)[0]; // extract lanes
    },
    // Conversion
    to: (tType: TypeName, value: FnOp | FnOp[]) => convert(fn, name, tType, value),
    from: (fType: TypeName, value: FnOp | FnOp[]) => convert(fn, fType, name, value),
    toN: (tType: TypeName, value: FnOp | FnOp[]) => convert(fn, name, tType, value)[0],
    fromN: (fType: TypeName, value: FnOp | FnOp[]) => convert(fn, fType, name, value)[0],
    castFrom: (fType: TypeName, value: FnOp) => cast(fn, fType, name, value)[0],
    castTo: (tType: TypeName, value: FnOp) => cast(fn, name, tType, value)[0],
  };

  for (const op of opsForType(name)) {
    if (res[op]) continue;
    if (opsShifts.has(op)) {
      res[op] = (value: FnOp, shift: number | FnOp) => {
        const { i32 } = fn.types;
        const bigScalarShift = isBig && !SIMDType.has(name);
        if (typeof shift === 'number') shift = bigScalarShift ? res.const(shift) : i32.const(shift);
        checkType(fn, name, value);
        if (!bigScalarShift) {
          checkType(fn, 'i32', shift as FnOp);
          if (
            !SIMDType.has(name) &&
            name !== 'i8' &&
            name !== 'u8' &&
            name !== 'i16' &&
            name !== 'u16'
          )
            shift = res.fromN('i32', shift);
        } else {
          checkType(fn, name, shift as FnOp);
        }
        return fn.op(name, op, [value, shift as FnOp]);
      };
    } else if (ops1Arg.has(op) || ops2Arg.has(op)) {
      res[op] = (...args: FnOp[]) => {
        if (!opsVariadic.has(op)) {
          if (ops1Arg.has(op) && args.length !== 1)
            throw new Error(`wrong argument length: ${args.length}, expected 1`);
          if (ops2Arg.has(op) && args.length !== 2)
            throw new Error(`wrong argument length: ${args.length}, expected 2`);
        }
        for (const a of args) checkType(fn, name, a);
        return fn.op(name, op, args);
      };
    }
  }
  if (SIMDType.has(name)) {
    const interleave = SIMDUtils.interleaveStream(res as any);
    const laneCoder = TypeCoders[ScalarOf(name)];
    Object.assign(res, {
      laneOffsets: (offset?: number) => {
        let vals = utils.seq(lanes);
        if (offset !== undefined) vals = vals.map((i) => i + offset);
        if (name.includes('i64') || name.includes('u64') || isBig) vals = vals.map(BigInt) as any;
        const value = coder.encode(vals);
        return fn.op(name, 'const', [], { value, type: name });
      },
      splat: (lhs: FnOp) => {
        checkType(fn, ScalarOf(name), lhs);
        return fn.op(name, 'splat', [lhs]);
      },
      shuffle: (lhs: FnOp, rhs: FnOp, pattern: number[]) =>
        fn.op(name, 'shuffle', [lhs, rhs], {
          pattern: SIMDUtils.checkShufflePattern(sizeof(name), pattern),
        }),
      // per lane shuffle (easier to read)
      shuffleLanes: (lhs: FnOp, rhs: FnOp, pattern: number[]) =>
        res.shuffle(lhs, rhs, SIMDUtils.shuffleLanes(laneCoder.size!, pattern, sizeof(name) * 2)),
      swizzle: (lhs: FnOp, mask: FnOp) => {
        checkType(fn, name, lhs);
        checkType(fn, name, mask);
        return fn.op(name, 'swizzle', [lhs, mask]);
      },
      interleave: (values: FnOp[]) => interleave.encode(checkInterleave(name, values)),
      deinterleave: (values: FnOp[]) => interleave.decode(checkInterleave(name, values)),
      rol: (v: FnOp, k: number) =>
        res.shuffleLanes(
          v,
          v,
          Array.from({ length: lanes }, (_, i) => (i + (((k % lanes) + lanes) % lanes)) % lanes)
        ),
      ror: (v: FnOp, k: number) => res['rol'](v, (lanes - (k % lanes)) % lanes),
      extractLane: (lhs: FnOp, lane: number) =>
        fn.op(name, 'extract_lane', [lhs], { lane: SIMDUtils.checkLane(lanes, lane) }),
      replaceLane: (lhs: FnOp, lane: number, laneValue: FnOp) => {
        checkType(fn, name, lhs);
        checkType(fn, ScalarOf(name), laneValue);
        return fn.op(name, 'replace_lane', [lhs, laneValue], {
          lane: SIMDUtils.checkLane(lanes, lane),
        });
      },
      /*
Pairwise reductions:
t1 = shuffle1([a,b,c,d])         // [b,*,d,*]
t2 = op([a,b,c,d], t1)           // [a⊕b,*,c⊕d,*]
t3 = shuffle2(t2)                // [c⊕d,*,*,*]  (lane2 -> 0)
final = op(t2, t3)               // (a⊕b) ⊕ (c⊕d)
  */
    });
  }
  return res as GetOpsFnOp<T>;
}

const TYPE_MASKS: Partial<Record<TypeName, number | bigint>> = {
  i256: I64_MASK_N,
  u256: U256_MASK_N,
  i128: I64_MASK_N,
  u128: U128_MASK_N,
  i64: I64_MASK_N,
  u64: U64_MASK_N,
  i32: I_MASK,
  u32: U32_MASK,
  i16: I_MASK,
  u16: U16_MASK,
  i8: I_MASK,
  u8: U8_MASK,
};
/**
 * Returns an all-ones scalar mask for integer scalar types.
 *
 * @param type - Integer scalar type name.
 * @returns JavaScript number or bigint mask matching the type width.
 * @throws If the type is not an implemented integer scalar. {@link Error}
 * @example
 * ```js
 * getMask('u32');
 * ```
 */
export function getMask(
  type: TypeName
):
  | typeof I64_MASK_N
  | typeof U64_MASK_N
  | typeof I_MASK
  | typeof U32_MASK
  | typeof U16_MASK
  | typeof U8_MASK {
  const mask = TYPE_MASKS[type];
  if (mask === undefined) throw new Error('not implemented');
  return mask as any;
}

const EXTEND_SIMD_PAIRS: Record<string, string> = {
  i8x16: 'i16x8',
  i16x8: 'i32x4',
  i32x4: 'i64x2',
};

const canCastScalar = (fromType: TypeName, toType: TypeName): boolean => {
  if (fromType === toType) return true;
  const isSmall = (t: TypeName) => SmallIntType.has(t) && ScalarType.has(t);
  if (FloatType.has(fromType) || FloatType.has(toType)) {
    return (
      (fromType === 'f32' && (toType === 'i32' || toType === 'u32')) ||
      ((fromType === 'i32' || fromType === 'u32') && toType === 'f32') ||
      (fromType === 'f64' && (toType === 'i64' || toType === 'u64')) ||
      ((fromType === 'i64' || fromType === 'u64') && toType === 'f64')
    );
  }
  if (sizeof(fromType) === sizeof(toType)) return true;
  return (
    (isSmall(fromType) && (toType === 'i32' || toType === 'u32')) ||
    (isSmall(toType) && (fromType === 'i32' || fromType === 'u32'))
  );
};

function convert(
  f: ModuleGraph,
  fromType: TypeName,
  toType: TypeName,
  value: FnOp | FnOp[]
): FnOp[] {
  if (typeof fromType !== 'string') throw new Error(`wrong type: ${fromType}`);
  if (typeof toType !== 'string') throw new Error(`wrong type: ${toType}`);
  const T = f.types[toType] as GetOpsFnOp<any>;
  const F = f.types[fromType] as GetOpsFnOp<any>;
  const smallScalar = (t: TypeName) => SmallIntType.has(t) && ScalarType.has(t);
  const bigScalar = (t: TypeName) => BigIntScalarType.has(t);
  const bigParts = (t: TypeName) => sizeof(t) / 8;
  const bigPartType = (t: TypeName) => (t.startsWith('i') ? 'i64' : 'u64') as TypeName;
  const packLanes = (toOps: GetOpsFnOp<any>, vals: FnOp[]) => {
    let acc = toOps.const(0);
    for (let i = 0; i < vals.length; i++) acc = toOps.replaceLane(acc, i, vals[i]);
    return acc;
  };
  if (bigScalar(fromType) || bigScalar(toType)) {
    if (SIMDType.has(fromType) || SIMDType.has(toType))
      throw new Error('big-int SIMD not supported');
    if (fromType.startsWith('i') !== toType.startsWith('i'))
      throw new Error(`convert(${fromType} -> ${toType}): signedness mismatch`);
    if (bigScalar(toType)) {
      const partType = bigPartType(toType);
      const parts = bigParts(toType);
      const partOps = f.types[partType] as GetOpsFnOp<any>;
      const makeVirtual = (vals: FnOp[]) => [f.op(toType, 'virtual', vals)];
      if (Array.isArray(value)) {
        if (fromType === partType && value.length === parts) return makeVirtual(value);
        if ((fromType === 'u32' || fromType === 'i32') && value.length === parts * 2) {
          return makeVirtual(
            Array.from(
              { length: parts },
              (_, i) => convert(f, fromType, partType, [value[i * 2], value[i * 2 + 1]])[0]
            )
          );
        }
        throw new Error(`convert(${fromType} -> ${toType}): wrong length`);
      }
      if (fromType === 'u32' || fromType === 'i32' || fromType === 'u64' || fromType === 'i64') {
        const lo = convert(f, fromType, partType, value)[0];
        const hi = partType.startsWith('i')
          ? f.op(partType, 'shr', [lo, partOps.const(63)])
          : partOps.const(0);
        return makeVirtual([lo, ...new Array(parts - 1).fill(hi)]);
      }
      throw new Error(`convert(${fromType} -> ${toType}): not implemented`);
    }
    const partType = bigPartType(fromType);
    const parts = bigParts(fromType);
    let vals = Array.isArray(value) ? value : undefined;
    if (!vals) {
      const node = as(f.ops.get((value as FnOp).idx), 'op');
      if (node.op === 'virtual') vals = node.args.map((i) => f.byIdx(i));
    }
    if (!vals || vals.length !== parts)
      throw new Error(`convert(${fromType} -> ${toType}): wrong length`);
    if (toType === partType) return vals;
    if (toType === 'u32' || toType === 'i32')
      return vals.flatMap((part) => convert(f, partType, toType, part));
    throw new Error(`convert(${fromType} -> ${toType}): not implemented`);
  }
  const fromSimd = SIMDType.has(fromType);
  const toSimd = SIMDType.has(toType);
  if (!fromSimd && !toSimd) {
    if (IntType.has(fromType) && IntType.has(toType)) {
      const sizeFrom = sizeof(fromType);
      const sizeTo = sizeof(toType);
      if (sizeFrom > sizeTo && sizeFrom % sizeTo === 0) {
        if (Array.isArray(value)) throw new Error('not implemented');
        return Array.from({ length: sizeFrom / sizeTo }, (_, i) => {
          const shift = i * sizeTo * 8;
          return f.op(toType, 'smallCast', [shift === 0 ? value : F.shr(value, shift)], {
            from: fromType,
          });
        });
      }
    }
    if (smallScalar(fromType) || smallScalar(toType)) {
      if (Array.isArray(value)) throw new Error('not implemented');
      return [f.op(toType, 'smallCast', [value], { from: fromType })];
    }
  }
  if (toSimd && BigIntType.has(ScalarOf(toType)) && !fromSimd) {
    if (Array.isArray(value)) {
      if (value.length !== lanesOf(toType)) throw new Error('lanes!==value.length');
      return [packLanes(T, value)];
    }
    const laneType = ScalarOf(toType) as TypeName;
    return convert(f, laneType, toType, convert(f, fromType, laneType, value)[0]);
  }
  const normFrom = normSignedness(fromType);
  const normTo = normSignedness(toType);
  // Basic scalar float/int conversions
  if (fromType === 'f32' && toType === 'f64') {
    if (Array.isArray(value)) throw new Error('not implemented');
    return [f.op(toType, 'promote_f32', [value])];
  } else if (fromType === 'f64' && toType === 'f32') {
    if (Array.isArray(value)) throw new Error('not implemented');
    return [f.op(toType, 'demote_f64', [value])];
  } else if ((fromType === 'f32' || fromType === 'f64') && !toSimd && IntType.has(toType)) {
    if (Array.isArray(value)) throw new Error('not implemented');
    return [f.op(toType, `trunc_${fromType}_${toType[0] === 'i' ? 's' : 'u'}`, [value])];
  } else if (!fromSimd && IntType.has(fromType) && (toType === 'f32' || toType === 'f64')) {
    if (Array.isArray(value)) throw new Error('not implemented');
    const srcType = fromType.includes('64') ? 'i64' : 'i32';
    return [f.op(toType, `convert_${srcType}_${fromType[0] === 'i' ? 's' : 'u'}`, [value])];
  } else if (EXTEND_SIMD_PAIRS[normFrom] === normTo) {
    if (Array.isArray(value)) throw new Error('non implemented');
    const sign = fromType[0] === 'i' ? '_s' : '_u';
    return [
      f.op(toType, `extend_low_${normFrom}${sign}`, [value]),
      f.op(toType, `extend_high_${normFrom}${sign}`, [value]),
    ];
  } else if (normFrom === 'i64x4' && normTo === 'i32x4') {
    if (Array.isArray(value)) throw new Error('not supported');
    return [
      f.op(fromType, 'to_i32_low', [value], { type: toType }),
      f.op(fromType, 'to_i32_high', [value], { type: toType }),
    ];
  } else if (normFrom === 'i32' && normTo === 'i64') {
    // 2-arg [lo, hi] packs raw bits without sign-extending lo; 1-arg extends by source signedness.
    if (Array.isArray(value)) {
      if (value.length !== 2) throw new Error('wrong length');
      const lo = f.op(toType, 'extend_i32_u', [value[0]]);
      const hi = f.op(toType, 'extend_i32_u', [value[1]]);
      return [T.or(T.shl(hi, 32), lo)];
    }
    return [f.op(toType, `extend_i32_${fromType[0] === 'i' ? 's' : 'u'}`, [value])];
  } else if (normFrom === 'i64' && normTo === 'i32') {
    if (Array.isArray(value) && value.length !== 1) throw new Error('wrong length');
    const val = Array.isArray(value) ? value[0] : value;
    return [f.op(toType, 'wrap_i64', [val]), f.op(toType, 'wrap_i64', [F.shr(val, 32)])];
  } else if (fromType === toType || (!fromSimd && !toSimd && normFrom === normTo)) {
    return Array.isArray(value) ? value : [value];
  } else if (normFrom === 'i32' && ['i64x2', 'i64x4', 'i64x8', 'i64x16'].includes(normTo)) {
    const laneType = ScalarOf(toType) as TypeName;
    if (Array.isArray(value)) {
      if (value.length !== lanesOf(toType)) throw new Error('lanes!==value.length');
      return convert(
        f,
        laneType,
        toType,
        value.map((v) => convert(f, fromType, laneType, v)[0])
      );
    }
    return convert(f, laneType, toType, convert(f, fromType, laneType, value)[0]);
  } else if (normFrom === 'i64' && normTo === 'i32x4') {
    const sType = ScalarOf(toType);
    return convert(f, fromType, sType, value).map((i) => convert(f, sType, toType, i)[0]);
  } else if (
    (normFrom === 'i32' && normTo === 'i32x4') ||
    (normFrom === 'i64' && normTo === 'i64x2')
  ) {
    const sType = ScalarOf(toType);
    if (fromType !== sType) {
      const x = convert(f, fromType, sType, value);
      return convert(f, sType, toType, Array.isArray(value) ? x : x[0]);
    }
  }
  if (
    fromSimd &&
    toSimd &&
    lanesOf(fromType) === lanesOf(toType) &&
    (sizeof(fromType) !== sizeof(toType) || FloatType.has(fromType) !== FloatType.has(toType))
  ) {
    const lanes = lanesOf(fromType);
    const fromLane = ScalarOf(fromType) as TypeName;
    const toLane = ScalarOf(toType) as TypeName;
    const srcLanes = Array.isArray(value)
      ? value
      : utils.seq(lanes).map((i) => (F as any).extractLane(value, i));
    if (srcLanes.length !== lanes) throw new Error('lanes!==value.length');
    const convs = srcLanes.map((v) => convert(f, fromLane, toLane, v));
    const parts = convs[0]?.length || 0;
    if (!parts) throw new Error('empty conversion');
    for (const c of convs) if (c.length !== parts) throw new Error('conversion arity mismatch');
    return Array.from({ length: parts }, (_, p) =>
      packLanes(
        T,
        Array.from({ length: lanes }, (_, i) => convs[i][p])
      )
    );
  } else if (
    fromSimd &&
    toSimd &&
    sizeof(fromType) === sizeof(toType) &&
    BigIntType.has(fromType) === BigIntType.has(toType)
  ) {
    if (Array.isArray(value)) throw new Error('not supported');
    return [f.op(toType, 'cast', [value], { from: fromType })];
  } else if (normTo.startsWith(`${normFrom}x`)) {
    const toLane = ScalarOf(toType) as TypeName;
    const fixLane = (v: FnOp) =>
      fromType !== toLane && smallScalar(fromType) && smallScalar(toLane)
        ? f.op(toLane, 'smallCast', [v], { from: fromType })
        : v;
    if (Array.isArray(value)) {
      if (value.length !== lanesOf(toType)) throw new Error('lanes!==value.length');
      return [packLanes(T, value.map(fixLane))];
    }
    return [(T as any).splat(fixLane(value))];
  } else if (normFrom.startsWith(`${normTo}x`)) {
    if (Array.isArray(value)) return value.flatMap((i) => convert(f, fromType, toType, i));
    const fromLane = ScalarOf(fromType) as TypeName;
    const fixLane = (v: FnOp) =>
      fromLane !== toType && smallScalar(fromLane) && smallScalar(toType)
        ? f.op(toType, 'smallCast', [v], { from: fromLane })
        : v;
    return utils.seq(lanesOf(fromType)).map((i) => fixLane(F.extractLane(value, i)));
  }
  throw new Error(`convert(${fromType} -> ${toType}): not implemented`);
}

function cast(f: ModuleGraph, fromType: TypeName, toType: TypeName, value: FnOp): FnOp[] {
  if (fromType === toType) return [value];
  if (Array.isArray(value)) throw new Error('cast: arrays not supported');
  const fromSimd = SIMDType.has(fromType);
  const toSimd = SIMDType.has(toType);
  if (!fromSimd && !toSimd) {
    if (!canCastScalar(fromType, toType))
      throw new Error(`cast(${fromType} -> ${toType}): size mismatch`);
    if (FloatType.has(fromType)) {
      const intT = fromType === 'f32' ? 'i32' : 'i64';
      const bits = f.op(intT, `reinterpret_${fromType}`, [value]);
      return [f.op(toType, 'cast', [bits], { from: intT })];
    }
    if (FloatType.has(toType))
      return [f.op(toType, `reinterpret_${toType === 'f32' ? 'i32' : 'i64'}`, [value])];
    return [f.op(toType, 'cast', [value], { from: fromType })];
  }
  if (fromSimd && toSimd) {
    if (
      sizeof(ScalarOf(fromType)) !== sizeof(ScalarOf(toType)) ||
      lanesOf(fromType) !== lanesOf(toType) ||
      sizeof(fromType) !== sizeof(toType)
    )
      throw new Error(`cast(${fromType} -> ${toType}): size mismatch`);
    return [f.op(toType, 'cast', [value], { from: fromType })];
  }
  throw new Error(`cast(${fromType} -> ${toType}): not implemented`);
}

function genSIMDPairs<T extends TypeName>(f: ModuleGraph, typeName: T): GetOpsFnOp<T> {
  const nativeType = minSimdType(ScalarOf(typeName));
  const count = lanesOf(typeName) / lanesOf(nativeType);
  const res = genType(f, typeName);
  Object.assign(res, {
    pairCount: count,
    // Actual logic inside lowering
    interleave: (values: FnOp[]) =>
      values.map((_v, pos) =>
        f.op(typeName, 'interleave', checkInterleave(typeName, values), { pos })
      ),
    deinterleave: (values: FnOp[]) =>
      values.map((_v, pos) =>
        f.op(typeName, 'deinterleave', checkInterleave(typeName, values), { pos })
      ),
  });

  return res as GetOpsFnOp<T>;
}

function genSIMDBigInt<T extends TypeName>(f: ModuleGraph, typeName: T): GetOpsFnOp<T> {
  return genType(f, typeName) as GetOpsFnOp<T>;
}
type AllTypes = { [K in TypeName]: GetOpsFnOp<K> };
/**
 * Creates operation helpers for every compiler type in one function graph.
 *
 * @param fn - Function graph that receives generated operations.
 * @returns Operation helper table by type name.
 * @example
 * ```js
 * import { Module } from '@awasm/compiler/module.js';
 * import { ModuleGraph } from '@awasm/compiler/codegen.js';
 * import { genTypes } from '@awasm/compiler/types.js';
 *
 * genTypes(new ModuleGraph('demo', {}, new Module('demo'), {}));
 * ```
 */
export function genTypes(fn: ModuleGraph): AllTypes {
  const res: Record<string, any> = {};
  for (const type of ScalarType) {
    res[type] = genType(fn, type);
    if (BigIntScalarType.has(type)) {
      const laneList = [2, 4, 8, 16];
      for (const lanes of laneList) {
        const simdType = addLanes(type, lanes);
        res[simdType] = genSIMDBigInt(fn, simdType);
      }
      continue;
    }
    const nativeLanes = lanesOf(minSimdType(type));
    const laneList = [2, 4, 8, 16];
    for (const lanes of laneList) {
      if (lanes < nativeLanes) continue;
      const simdType = addLanes(type, lanes);
      res[simdType] = nativeLanes < lanes ? genSIMDPairs(fn, simdType) : genType(fn, simdType);
    }
  }
  return res as AllTypes;
}

/** Value types supported by the raw Wasm backend. */
export type WasmType =
  | 'i32'
  | 'i64'
  | 'f32'
  | 'f64'
  | 'v128'
  | 'i32x4'
  | 'i64x2'
  | 'f32x4'
  | 'f64x2'
  | 'i8x16'
  | 'i16x8';
/** Core Wasm value type used after compiler type normalization. */
export type WasmValueType = 'i32' | 'i64' | 'f32' | 'f64' | 'v128';

/**
 * Normalizes compiler type names to core Wasm value types.
 *
 * @param type - Compiler type name.
 * @returns Wasm value type name used in function signatures.
 * @throws If a bigint-only type cannot be represented by this backend. {@link Error}
 * @example
 * ```js
 * normType('u32');
 * ```
 */
export function normType(type: TypeName): WasmValueType {
  if (SIMDType.has(type)) {
    if (sizeof(type) !== 16)
      throw new Error(`normType(${type}): wide SIMD not supported directly in codegen`);
    return 'v128';
  }
  if (BigIntType.has(type)) throw new Error(`normType(${type}): big-int not supported in codegen`);
  if (['i8', 'u8', 'i16', 'u16'].includes(type)) return 'i32';
  if (type === 'u32') return 'i32';
  if (type === 'u64') return 'i64';
  return type as WasmValueType;
}

/**
 * Normalizes a public return type specifier into Wasm result types.
 *
 * @param type - Return type specifier.
 * @returns Zero or more Wasm result type names.
 * @example
 * ```js
 * normRetType(['u32', 'f64']);
 * ```
 */
export function normRetType(type: RetType): WasmValueType[] {
  if (type === 'void') return [];
  return (Array.isArray(type) ? type : [type]).map((i) => normType(i));
}

/**
 * Computes the compiler type returned by an operation node.
 *
 * @param f - Function graph that owns the operation.
 * @param op - Operation handle whose return type is inspected.
 * @returns Compiler type name returned by the operation.
 * @example
 * ```js
 * import { Module } from '@awasm/compiler/module.js';
 * import { ModuleGraph } from '@awasm/compiler/codegen.js';
 * import { nodeRetType } from '@awasm/compiler/types.js';
 *
 * const graph = new ModuleGraph('demo', {}, new Module('demo'), {});
 * const op = graph.op('u32', 'const', [], { value: 0, type: 'u32' });
 * nodeRetType(graph, op);
 * ```
 */
export function nodeRetType(f: ModuleGraph, op: FnOp): TypeName {
  if (!P.utils.isPlainObject(f) || !('ops' in f))
    throw new TypeError(`"f" expected ModuleGraph, got type=${typeof f}`);
  if (!(op instanceof FnOp)) throw new TypeError(`"op" expected FnOp, got type=${typeof op}`);
  const node = as(f.ops.get(op.idx), 'op');
  let res = node.type;
  if (opsCompare.has(node.op)) return maskType(node.type);
  if (node.op === 'extract_lane') return ScalarOf(res);
  if (node.op === 'reinterpret_f32' || node.op === 'reinterpret_f64') return node.type;
  if (node.op === 'reinterpret_i32') return 'f32';
  if (node.op === 'reinterpret_i64') return 'f64';
  if (node.op === 'to_i32_low' || node.op === 'to_i32_high') return node.opts.type as TypeName;
  //console.log('NODE RET TYPE', node, res);
  return res;
}

/**
 * Builds the helper module used by runtime type operations.
 *
 * @param opts - Options controlling conversion and cast helper generation.
 * @returns Module containing per-operation runtime helper functions.
 * @example
 * ```js
 * genRuntimeTypeMod({ conversions: false });
 * ```
 */
export function genRuntimeTypeMod(opts: { conversions?: boolean; casts?: boolean } = {}): Module {
  if (!P.utils.isPlainObject(opts))
    throw new TypeError(`"opts" expected object, got type=${typeof opts}`);
  const conversions = opts.conversions !== false;
  const casts = opts.casts !== false;
  const mod = new Module('runtimeTypes');
  for (const typeName of ScalarType) {
    if (BigIntType.has(typeName)) continue;
    for (const op of opsForType(typeName)) {
      const outType = opsCompare.has(op) ? 'u32' : typeName;
      const inTypes: TypeName[] = opsShifts.has(op)
        ? [typeName, 'i32']
        : ops1Arg.has(op)
          ? [typeName]
          : [typeName, typeName];
      mod.fn(`${typeName}_${op}`, inTypes, outType, (f, ...args) => [
        (f.types[typeName] as any)[op](...args),
      ]);
    }
    for (const oType of ScalarType) {
      if (oType === typeName || BigIntType.has(oType)) continue;
      if (conversions)
        mod.fn(`${typeName}_from_${oType}`, [oType], typeName, (f, A) =>
          f.types[typeName].from(oType, A)
        );
      if (casts && canCastScalar(oType, typeName))
        mod.fn(`${typeName}_cast_${oType}`, [oType], typeName, (f, A) => [
          f.types[typeName].castFrom(oType, A),
        ]);
    }
  }
  return mod;
}

/** Compiler options used for the runtime type helper module. */
export const TYPE_MOD_OPTS: CompilerOpts = /* @__PURE__ */ utils.deepFreeze({
  lowerPatternJS: true,
  lowerU64Arg: true,
  jsOutObject: true,
});

// Pure-JS constant folder matching Wasm scalar & SIMD semantics (no Wasm compilation needed).
let runtimeTypesCache: any;
/**
 * Generates executable runtime type helpers for optimizer constant folding.
 *
 * @returns Cached runtime type helper object.
 * @example
 * ```js
 * genRuntimeTypes();
 * ```
 */
export function genRuntimeTypes(): any {
  if (runtimeTypesCache) return runtimeTypesCache;
  const f64Buf = new Float64Array(1);
  const u32Buf = new Uint32Array(f64Buf.buffer);
  const CMP_OPS: Record<string, (a: any, b: any) => boolean> = {
    eq: (a, b) => a === b,
    ne: (a, b) => a !== b,
    lt: (a, b) => a < b,
    gt: (a, b) => a > b,
    le: (a, b) => a <= b,
    ge: (a, b) => a >= b,
  };
  const evalInt = (bits: number, signed: boolean, op: string, a: bigint, b: bigint = _0n): any => {
    const bitsN = BigInt(bits);
    const mask = (_1n << bitsN) - _1n;
    const uA = BigInt.asUintN(bits, a);
    const uB = BigInt.asUintN(bits, b);
    const sA = BigInt.asIntN(bits, a);
    const A = signed ? sA : uA;
    const B = signed ? BigInt.asIntN(bits, b) : uB;
    if (CMP_OPS[op]) return CMP_OPS[op](A, B);
    const sh = uB & (bitsN - _1n);
    if (op === 'add') return A + B;
    if (op === 'sub') return A - B;
    if (op === 'mul') return A * B;
    if (op === 'div' || op === 'rem') {
      if (B === _0n) throw new Error('integer divide by zero');
      if (signed && op === 'div' && sA === -(_1n << (bitsN - _1n)) && B === -_1n)
        throw new Error('integer overflow');
      return op === 'div' ? A / B : A % B;
    }
    if (op === 'and') return uA & uB;
    if (op === 'or') return uA | uB;
    if (op === 'xor') return uA ^ uB;
    if (op === 'andnot') return uA & (~uB & mask);
    if (op === 'not') return ~uA & mask;
    if (op === 'neg') return -sA;
    if (op === 'abs') return sA < _0n ? -sA : sA;
    if (op === 'min') return A < B ? A : B;
    if (op === 'max') return A > B ? A : B;
    if (op === 'shl') return (uA << sh) & mask;
    if (op === 'shr') return signed ? sA >> sh : uA >> sh;
    if (op === 'rotl') return sh === _0n ? uA : ((uA << sh) | (uA >> (bitsN - sh))) & mask;
    if (op === 'rotr') return sh === _0n ? uA : ((uA >> sh) | (uA << (bitsN - sh))) & mask;
    if (op === 'eqz') return uA === _0n;
    if (op === 'clz' || op === 'ctz' || op === 'popcnt') {
      let n = 0;
      if (op === 'clz') for (let i = bitsN - _1n; i >= _0n && !((uA >> i) & _1n); i -= _1n) n++;
      else if (op === 'ctz') for (let i = _0n; i < bitsN && !((uA >> i) & _1n); i += _1n) n++;
      else for (let x = uA; x > _0n; x &= x - _1n) n++;
      return BigInt(n);
    }
    throw new Error(`runtimeTypes: unknown int op ${op}`);
  };
  const FLOAT_UNARY: Record<string, (a: number) => number> = {
    neg: (a) => -a,
    abs: Math.abs,
    ceil: Math.ceil,
    floor: Math.floor,
    trunc: Math.trunc,
    sqrt: Math.sqrt,
  };
  const evalFloat = (is32: boolean, op: string, a: number, b = 0): any => {
    if (CMP_OPS[op]) return CMP_OPS[op](a, b);
    if (op === 'eqz') return a === 0;
    if (op === 'isNaN') return Number.isNaN(a);
    const f = is32 ? Math.fround : (x: number) => x;
    if (op === 'abs') return Math.abs(a);
    if (FLOAT_UNARY[op]) return f(FLOAT_UNARY[op](a));
    if (op === 'add') return f(a + b);
    if (op === 'sub') return f(a - b);
    if (op === 'mul') return f(a * b);
    if (op === 'div') return f(a / b);
    if (op === 'rem')
      return Math.abs(b) === Infinity
        ? Math.abs(a) === Infinity
          ? Number.NaN
          : a
        : f(a - Math.trunc(a / b) * b);
    if (op === 'nearest') {
      if (!Number.isFinite(a) || a === 0) return a;
      const r = Math.round(a);
      if (Math.abs(a - Math.trunc(a)) === 0.5) return f(r % 2 === 0 ? r : r - 1);
      return f(r === 0 && a < 0 ? -0 : r);
    }
    if (op === 'copysign') {
      f64Buf[0] = b;
      return f(u32Buf[1] >>> 31 !== 0 ? -Math.abs(a) : Math.abs(a));
    }
    if (op === 'min' || op === 'max') {
      if (Number.isNaN(a) || Number.isNaN(b)) return Number.NaN;
      if (a === 0 && b === 0)
        return op === 'min'
          ? Object.is(a, -0) || Object.is(b, -0)
            ? -0
            : 0
          : Object.is(a, 0) || Object.is(b, 0)
            ? 0
            : -0;
      return f(op === 'min' ? Math.min(a, b) : Math.max(a, b));
    }
    throw new Error(`runtimeTypes: unknown float op ${op}`);
  };
  const res: any = {};
  const scalarBinOps = 'add mul and xor or div sub rotl rotr shl shr eq ne lt gt le ge'.split(' ');
  const scalarUnOps = ['not', 'eqz', 'ctz', 'clz', 'popcnt'] as const;
  for (const typeName of ['i32', 'u32', 'i64', 'u64'] as const) {
    const bits = typeName.endsWith('64') ? 64 : 32;
    const signed = typeName.startsWith('i');
    const wrap = (v: any) =>
      typeof v === 'boolean'
        ? Number(v)
        : bits === 64
          ? BigInt.asIntN(64, v)
          : Number(BigInt.asIntN(32, v));
    const tRes: any = {};
    for (const op of scalarBinOps)
      tRes[op] = (...args: any[]) =>
        args.reduce((a, b) => wrap(evalInt(bits, signed, op, BigInt(a), BigInt(b))));
    for (const op of scalarUnOps) tRes[op] = (a: any) => wrap(evalInt(bits, signed, op, BigInt(a)));
    if (bits === 32) tRes.wrap_i64 = (a: any) => Number(BigInt.asIntN(32, BigInt(a)));
    else {
      tRes.extend_i32_u = (a: any) => BigInt.asIntN(64, BigInt(Number(a) >>> 0));
      tRes.extend_i32_s = (a: any) => BigInt.asIntN(64, BigInt(Number(a) | 0));
    }
    res[typeName] = tRes;
  }
  const buildSimd = (typeName: SIMDType) => {
    const laneType = ScalarOf(typeName);
    const { width, signed, float } = TYPES[laneType];
    const laneBytes = width >> 3;
    const inC = TypeCoders[typeName];
    const maskC = TypeCoders[maskType(typeName)];
    const allOnes = width === 64 ? U64_MASK_N : 2 ** width - 1;
    const zeroLane = width === 64 ? _0n : 0;
    const normLane = (v: any, isCmp: boolean) => {
      if (isCmp) return v ? allOnes : zeroLane;
      if (float) return v;
      const n = signed ? BigInt.asIntN(width, v) : BigInt.asUintN(width, v);
      return width === 64 ? n : Number(n);
    };
    const run = (op: string, a: Uint8Array, b?: Uint8Array, shift?: number): Uint8Array => {
      if (op === 'swapEndianness') {
        const out = new Uint8Array(a.length);
        for (let i = 0; i < a.length; i += laneBytes)
          for (let j = 0; j < laneBytes; j++) out[i + j] = a[i + laneBytes - 1 - j];
        return out;
      }
      const isCmp = opsCompare.has(op);
      const la = inC.decode(a);
      const lb = b ? inC.decode(b) : undefined;
      const out = la.map((va: any, i: number) => {
        const v = float
          ? evalFloat(width === 32, op, va, lb ? lb[i] : 0)
          : evalInt(
              width,
              signed,
              op,
              BigInt(va),
              BigInt(shift !== undefined ? shift : lb ? lb[i] : 0)
            );
        return normLane(v, isCmp);
      });
      return (isCmp ? maskC : inC).encode(out);
    };
    const tRes: any = {
      swizzle: (a: Uint8Array, b: Uint8Array) => {
        const out = new Uint8Array(a.length);
        for (let i = 0; i < out.length; i++) {
          const m = b[i];
          if (m < 16) {
            const src = (i & ~15) + m;
            if (src < a.length) out[i] = a[src];
          }
        }
        return out;
      },
    };
    for (const op of opsForType(typeName)) {
      if (opsShifts.has(op)) tRes[op] = (v: Uint8Array, s: number) => run(op, v, undefined, s);
      else if (opsVariadic.has(op))
        tRes[op] = (...args: Uint8Array[]) => args.reduceRight((acc, cur) => run(op, cur, acc));
      else if (ops2Arg.has(op)) tRes[op] = (a: Uint8Array, b: Uint8Array) => run(op, a, b);
      else if (ops1Arg.has(op)) tRes[op] = (v: Uint8Array) => run(op, v);
    }
    return tRes;
  };
  const simdCache = new Map<SIMDType, any>();
  const out = new Proxy(res, {
    get(target, prop) {
      if (typeof prop !== 'string' || prop in target || !SIMDType.has(prop as TypeName))
        return (target as any)[prop];
      const typeName = prop as SIMDType;
      if (BigIntType.has(typeName)) return;
      let cached = simdCache.get(typeName);
      if (!cached) {
        cached = buildSimd(typeName);
        simdCache.set(typeName, cached);
        (target as any)[prop] = cached;
      }
      return cached;
    },
  });
  runtimeTypesCache = out;
  return out;
}
