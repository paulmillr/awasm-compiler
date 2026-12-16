// Small runtime executor
// Runs stuff in runtime instead of compilation. Useful for debug and if
// you want to run module in very slow mode without compilation
import * as P from 'micro-packed';
import type { CompilerOpts, ModuleGraph } from './codegen.ts';
import { layoutMemory, memoryProxy } from './memory.ts';
import { Module } from './module.ts';
import type { TypeName } from './types.ts';
import * as types from './types.ts';
import { IntType, ScalarType, SignedType, Width64, opsForType } from './types.ts';
import { createView } from './utils.ts';

const _32n = /* @__PURE__ */ BigInt(32);
const U32_MASK_N = /* @__PURE__ */ BigInt(0xffffffff);

const split64 = (signed: boolean, x: bigint): { r0: number; r1: number } => {
  const u = BigInt.asUintN(64, x);
  const lo = Number(u & U32_MASK_N) >>> 0;
  const hiU = Number((u >> _32n) & U32_MASK_N) >>> 0;
  return { r0: lo, r1: signed ? hiU | 0 : hiU };
};

const encodeLaneBytes = (vTypeName: TypeName, vals: any[]): Uint8Array => {
  const isI64 = Width64.has(vTypeName) && IntType.has(vTypeName);
  if (!isI64) return types.TypeCoders[vTypeName].encode(vals as any);
  const signed = SignedType.has(vTypeName);
  const bigs = vals.map((v) =>
    signed
      ? BigInt.asIntN(64, (BigInt(v.r1) << _32n) | BigInt(v.r0 >>> 0))
      : BigInt.asUintN(64, (BigInt(v.r1) << _32n) | BigInt(v.r0 >>> 0))
  );
  return types.TypeCoders[vTypeName].encode(bigs as any);
};

const decodeLaneBytes = (scalarType: TypeName, bytes: Uint8Array): any[] => {
  const laneSize = types.sizeof(scalarType);
  const isI64 = Width64.has(scalarType) && IntType.has(scalarType);
  const signed = SignedType.has(scalarType);
  const laneKind = types.FloatType.has(scalarType)
    ? `Float${laneSize * 8}`
    : `${signed ? 'Int' : 'Uint'}${laneSize * 8}`;
  const view = createView(bytes);
  const out = new Array(bytes.length / laneSize);
  for (let i = 0; i < out.length; i++) {
    const pos = i * laneSize;
    out[i] = isI64
      ? {
          r0: view.getUint32(pos, true),
          r1: signed ? view.getInt32(pos + 4, true) : view.getUint32(pos + 4, true),
        }
      : (view as any)[`get${laneKind}`](pos, true);
  }
  return out;
};

const encodeMaskBytes = (lanes: number, laneSize: number, mask: any[]): Uint8Array => {
  const out = new Uint8Array(lanes * laneSize);
  const view = createView(out);
  for (let i = 0; i < lanes; i++) {
    const m = mask[i];
    const pos = i * laneSize;
    if (laneSize === 1) view.setUint8(pos, m & 0xff);
    else if (laneSize === 2) view.setUint16(pos, m & 0xffff, true);
    else if (laneSize === 4) view.setUint32(pos, m >>> 0, true);
    else if (laneSize === 8) {
      if (typeof m === 'object' && m !== null) {
        view.setUint32(pos, m.r0 >>> 0, true);
        view.setUint32(pos + 4, m.r1 >>> 0, true);
      } else {
        const b = BigInt(m);
        view.setUint32(pos, Number(BigInt.asUintN(32, b)), true);
        view.setUint32(pos + 4, Number(BigInt.asUintN(32, b >> _32n)), true);
      }
    }
  }
  return out;
};

const rol = (v: any[], k: number) => {
  const n = v.length;
  if (!n) return [];
  k %= n;
  if (k < 0) k += n;
  return k ? v.slice(k).concat(v.slice(0, k)) : v.slice();
};

/**
 * Runtime version of 'types.ts/genType'
 */
function getTypes(mod: any) {
  const typeRes: Record<string, any> = {};

  const splitInt = (toType: TypeName, fromType: TypeName, value: any): number[] => {
    if (Array.isArray(value)) throw new Error('split: array value not supported');
    const sizeFrom = types.sizeof(fromType);
    const sizeTo = types.sizeof(toType);
    const widthTo = sizeTo * 8;
    const count = sizeFrom / sizeTo;
    const from64 = Width64.has(fromType);
    const maskTo = widthTo === 32 ? 0xffffffff : (1 << widthTo) - 1;
    const u = from64
      ? 0
      : (value >>> 0) & (sizeFrom === 4 ? 0xffffffff : (1 << (sizeFrom * 8)) - 1);
    const signed = SignedType.has(toType);
    const parts: number[] = [];
    for (let i = 0; i < count; i++) {
      let part: number;
      if (from64) {
        const word = i < count / 2 ? value.r0 >>> 0 : value.r1 >>> 0;
        const shift = (i % (count / 2)) * widthTo;
        part = widthTo === 32 ? word : (word >>> shift) & maskTo;
      } else {
        part = (u >>> (i * widthTo)) & maskTo;
      }
      if (signed && widthTo < 32) part = (part << (32 - widthTo)) >> (32 - widthTo);
      else if (signed && widthTo === 32) part = part | 0;
      else if (!signed && widthTo === 32) part = part >>> 0;
      parts.push(part);
    }
    return parts;
  };

  const convertVal = (toType: TypeName, fromType: TypeName, value: any): any[] => {
    if (toType === fromType) return [Array.isArray(value) ? value.slice() : value];
    const toSimd = types.SIMDType.has(toType);
    const fromSimd = types.SIMDType.has(fromType);
    if (!toSimd && !fromSimd) {
      if (IntType.has(toType) && IntType.has(fromType)) {
        const sizeFrom = types.sizeof(fromType);
        const sizeTo = types.sizeof(toType);
        if (!Width64.has(toType) && sizeFrom > sizeTo && sizeFrom % sizeTo === 0)
          return splitInt(toType, fromType, value);
        if (
          Width64.has(toType) &&
          Array.isArray(value) &&
          value.length === 2 &&
          (fromType === 'i32' || fromType === 'u32')
        ) {
          const r0 = value[0] >>> 0;
          const r1 = SignedType.has(toType) ? value[1] | 0 : value[1] >>> 0;
          return [{ r0, r1 }];
        }
      }
      const fn = mod[`${toType}_from_${fromType}`];
      let args = Array.isArray(value) ? value : [value];
      if (Width64.has(fromType) && IntType.has(fromType)) args = args.flatMap((i) => [i.r0, i.r1]);
      const res = fn(...args);
      if (Width64.has(toType) || typeof res === 'number') return [res];
      return [res.r0, res.r1];
    }
    if (!toSimd && fromSimd) {
      const fromLane = types.ScalarOf(fromType);
      return toType === fromLane
        ? value
        : (value as any[]).flatMap((i) => convertVal(toType, fromLane, i));
    }
    if (toSimd && !fromSimd) {
      const toLane = types.ScalarOf(toType);
      const lanes = types.lanesOf(toType);
      if (toLane === fromType)
        return [Array.isArray(value) ? value.slice() : new Array(lanes).fill(value)];
      return [
        Array.isArray(value)
          ? value.map((v) => convertVal(toLane, fromType, v)[0])
          : new Array(lanes).fill(convertVal(toLane, fromType, value)[0]),
      ];
    }
    const toLane = types.ScalarOf(toType);
    const fromLane = types.ScalarOf(fromType);
    const toLanes = types.lanesOf(toType);
    const fromLanes = types.lanesOf(fromType);
    if (toLanes === fromLanes) {
      if (value.length === 0) return [];
      const first = convertVal(toLane, fromLane, value[0]);
      const count = first.length;
      if (count === 1) return [value.map((i: any) => convertVal(toLane, fromLane, i)[0])];
      const parts = Array.from({ length: count }, () => new Array(toLanes));
      for (let j = 0; j < toLanes; j++) {
        const res = convertVal(toLane, fromLane, value[j]);
        for (let i = 0; i < count; i++) parts[i][j] = res[i];
      }
      return parts;
    }
    if (
      fromLanes === toLanes * 2 &&
      types.sizeof(toLane) === types.sizeof(fromLane) * 2 &&
      IntType.has(toLane) &&
      IntType.has(fromLane) &&
      SignedType.has(toLane) === SignedType.has(fromLane)
    ) {
      const lo = new Array(toLanes);
      const hi = new Array(toLanes);
      for (let i = 0; i < toLanes; i++) {
        lo[i] = convertVal(toLane, fromLane, value[i])[0];
        hi[i] = convertVal(toLane, fromLane, value[i + toLanes])[0];
      }
      return [lo, hi];
    }
    throw new Error(`convert(${fromType} -> ${toType}): unsupported`);
  };

  const castConv = (toType: TypeName, fromType: TypeName, value: any) => {
    if (fromType === toType) return [value];
    const fn = mod[`${toType}_cast_${fromType}`];
    if (!fn) throw new Error(`cast(${fromType} -> ${toType}): missing op`);
    let args = Array.isArray(value) ? value : [value];
    if (Width64.has(fromType) && IntType.has(fromType)) args = args.flatMap((i) => [i.r0, i.r1]);
    const res = fn(...args);
    if ((Width64.has(toType) && IntType.has(toType)) || typeof res === 'number') return [res];
    return [res.r0, res.r1];
  };

  const castVec = (fromType: TypeName, toType: TypeName, value: any[]) => {
    if (!Array.isArray(value)) throw new Error(`cast(${fromType} -> ${toType}): expected vector`);
    const fromLane = types.ScalarOf(fromType);
    const toLane = types.ScalarOf(toType);
    if (types.sizeof(fromLane) !== types.sizeof(toLane))
      throw new Error(`cast(${fromType} -> ${toType}): size mismatch`);
    const fromLanes = types.lanesOf(fromType);
    const toLanes = types.lanesOf(toType);
    let out = value.map((v) => castConv(toLane, fromLane, v)[0]);
    if (toLanes > fromLanes) {
      const zero = Width64.has(toLane) && IntType.has(toLane) ? { r0: 0, r1: 0 } : 0;
      for (let i = out.length; i < toLanes; i++) out.push(zero);
    } else if (toLanes < fromLanes) out = out.slice(0, toLanes);
    return out;
  };

  for (const typeName of ScalarType) {
    const is64 = Width64.has(typeName) && IntType.has(typeName);
    const isSigned = SignedType.has(typeName);
    const _const = is64 ? (i: number) => split64(isSigned, BigInt(i)) as any : (i: number) => i;
    const res: Record<string, any> = {};
    for (const op of opsForType(typeName)) {
      const fn = mod[`${typeName}_${op}`];
      if (is64) {
        if (types.opsShifts.has(op)) res[op] = (A: any, shift: number) => fn(A.r0, A.r1, shift);
        else if (types.opsVariadic.has(op))
          res[op] = (...args: any) =>
            args.reduceRight((A: any, B: any) => fn(A.r0, A.r1, B.r0, B.r1));
        else if (types.ops2Arg.has(op)) res[op] = (A: any, B: any) => fn(A.r0, A.r1, B.r0, B.r1);
        else if (types.ops1Arg.has(op)) res[op] = (A: any) => fn(A.r0, A.r1);
      } else {
        res[op] = types.opsVariadic.has(op)
          ? (...args: number[]) => args.reduceRight((a: number, b: number) => fn(a, b))
          : fn;
      }
    }
    const T = Object.freeze({
      name: typeName,
      const: _const,
      select: (cond: number, a: number, b: number) => (cond ? a : b),
      laneOffsets: (offset: number = 0) => _const(offset),
      from: (oType: any, value: any) => convertVal(typeName, oType, value),
      fromN: (oType: any, value: any) => convertVal(typeName, oType, value)[0],
      to: (oType: any, value: any) => convertVal(oType, typeName, value),
      toN: (oType: any, value: any) => convertVal(oType, typeName, value)[0],
      castFrom: (fromType: TypeName, value: any) => castConv(typeName, fromType, value)[0],
      castTo: (toType: TypeName, value: any) => castConv(toType, typeName, value)[0],
      ...res,
    }) as any;
    typeRes[typeName] = T;
    // Re-use scalar types to build SIMD operations on top (avoiding extra typeMod code).
    const laneSize = types.sizeof(typeName);
    for (const lanes of [2, 4, 8, 16]) {
      const vTypeName = `${typeName}x${lanes}` as TypeName;
      if (!types.SIMDType.has(vTypeName)) continue;
      const lanesArr = new Array(lanes).fill(1);
      const res: Record<string, any> = {};
      const encodeVals = (vals: any[]) => encodeLaneBytes(vTypeName, vals);
      const decodeVals = (bytes: Uint8Array) => decodeLaneBytes(typeName, bytes);
      const maskLaneType = types.ScalarOf(types.maskType(vTypeName));
      const maskIs64 = Width64.has(maskLaneType);
      const MASK_TRUE = maskIs64
        ? { r0: 0xffff_ffff, r1: 0xffff_ffff }
        : types.Width8.has(maskLaneType)
          ? 0xff
          : types.Width16.has(maskLaneType)
            ? 0xffff
            : 0xffffffff;
      const MASK_FALSE = maskIs64 ? { r0: 0, r1: 0 } : 0;
      const checkLane = (lane: number) => types.SIMDUtils.checkLane(lanes, lane);
      for (const op of opsForType(vTypeName)) {
        if (op === 'swapEndianness') {
          if (types.Width8.has(vTypeName)) {
            res[op] = (A: number[]) => A.slice();
            continue;
          }
          const mask = types.Width16.has(vTypeName)
            ? Array.from({ length: 16 }, (_, i) => i ^ 1)
            : types.SIMDUtils.MASKS[types.Width32.has(vTypeName) ? '32x4' : '64x2'].reverseBytes;
          res[op] = (A: number[]) => {
            const bytes = encodeVals(A);
            const out = new Uint8Array(bytes.length);
            for (let i = 0; i < bytes.length; i++) {
              const src = Math.floor(i / 16) * 16 + mask[i % 16];
              if (src < bytes.length) out[i] = bytes[src];
            }
            return decodeVals(out);
          };
          continue;
        }
        const curOp = T[op];
        const toMaskLane = (x: any) => (x ? MASK_TRUE : MASK_FALSE);
        if (types.opsCompare.has(op)) {
          if (types.ops2Arg.has(op))
            res[op] = (A: number[], B: number[]) => A.map((a, j) => toMaskLane(curOp(a, B[j])));
          else if (types.ops1Arg.has(op))
            res[op] = (A: number[]) => A.map((a) => toMaskLane(curOp(a)));
        } else if (types.opsVariadic.has(op))
          res[op] = (...args: any) =>
            args.reduceRight((A: number[], B: number[]) => A.map((i, j) => curOp(i, B[j])));
        else if (types.opsShifts.has(op))
          res[op] = (value: number[], shift: number) => value.map((i) => curOp(i, shift));
        else if (types.ops2Arg.has(op))
          res[op] = (A: number[], B: number[]) => A.map((i, j) => curOp(i, B[j]));
        else if (types.ops1Arg.has(op)) res[op] = (A: number[]) => A.map(curOp);
      }
      const select = (cond: any, a: any, b: any) => {
        if (!Array.isArray(cond)) return cond ? a : b;
        const ab = encodeVals(a);
        const bb = encodeVals(b);
        const mb = encodeMaskBytes(lanes, laneSize, cond);
        const out = new Uint8Array(ab.length);
        for (let i = 0; i < out.length; i++) out[i] = (ab[i] & mb[i]) | (bb[i] & ~mb[i]);
        return decodeVals(out);
      };
      const virt: Record<string, number> = {};
      const minLanes = types.lanesOf(types.minSimdType(typeName));
      if (minLanes < lanes) virt.pairCount = lanes / minLanes;
      const constVec = (a: any) =>
        Array.isArray(a)
          ? a.map((v) => (is64 && typeof v === 'object' ? v : T.const(v)))
          : lanesArr.map(() => T.const(a));
      typeRes[vTypeName] = Object.freeze({
        name: vTypeName,
        const: constVec,
        select,
        from: (oType: any, value: any) => convertVal(vTypeName, oType, value),
        fromN: (oType: any, value: any) => convertVal(vTypeName, oType, value)[0],
        to: (oType: any, value: any) => convertVal(oType, vTypeName, value),
        toN: (oType: any, value: any) => convertVal(oType, vTypeName, value)[0],
        castFrom: (fromType: TypeName, value: any) => castVec(fromType, vTypeName, value),
        castTo: (toType: TypeName, value: any) => castVec(vTypeName, toType, value),
        ...res,
        ...virt,
        laneOffsets: (offset = 0) => lanesArr.map((_i, j) => T.const(offset + j)),
        splat: (x: number) => new Array(lanes).fill(x),
        extractLane: (val: any[], idx: number) => val[checkLane(idx)],
        replaceLane: (val: any[], idx: number, value: any) => {
          const out = Array.from(val);
          out[checkLane(idx)] = value;
          return out;
        },
        interleave: (vectors: any[]) => {
          const vecCount = vectors.length / lanes;
          const out = [];
          for (let i = 0; i < vecCount; i++) {
            for (let r = 0; r < lanes; r++) {
              const vec = new Array(lanes);
              for (let c = 0; c < lanes; c++) vec[c] = vectors[c * vecCount + i][r];
              out.push(vec);
            }
          }
          return out;
        },
        deinterleave: (vectors: any[]) => {
          const streams = Array.from({ length: lanes }, () => [] as any[]);
          for (let i = 0; i < vectors.length; i += lanes) {
            for (let r = 0; r < lanes; r++) {
              const vec = new Array(lanes);
              for (let c = 0; c < lanes; c++) vec[c] = vectors[i + c][r];
              streams[r].push(vec);
            }
          }
          return streams.flat();
        },
        rol,
        ror: (v: any[], k: number) => rol(v, -k),
        shuffleLanes: (lhs: any[], rhs: any[], pattern: number[]) => {
          const concat = lhs.concat(rhs);
          return pattern.map((i) => concat[types.SIMDUtils.checkLane(lanes * 2, i)]);
        },
        swizzle: (lhs: any[], mask: any[]) => {
          const bytes = encodeVals(lhs);
          const maskBytes = encodeVals(mask);
          const out = new Uint8Array(bytes.length);
          for (let i = 0; i < out.length; i++) {
            const m = maskBytes[i % 16];
            if (m >= 16) continue;
            const src = Math.floor(i / 16) * 16 + m;
            if (src < bytes.length) out[i] = bytes[src];
          }
          return decodeVals(out);
        },
        shuffle: (lhs: any[], rhs: any[], pattern: number[]) => {
          const a = encodeVals(lhs);
          const b = encodeVals(rhs);
          if (pattern.length !== a.length) throw new Error('shuffle: wrong pattern length');
          const src = new Uint8Array(a.length + b.length);
          src.set(a);
          src.set(b, a.length);
          const out = new Uint8Array(a.length);
          for (let i = 0; i < pattern.length; i++) {
            const p = pattern[i];
            if (!Number.isInteger(p) || p < 0 || p >= src.length)
              throw new Error('shuffle: wrong pattern index');
            out[i] = src[p];
          }
          return decodeVals(out);
        },
      });
    }
  }
  return Object.freeze(typeRes);
}

const getPosLanes = (region: any, pos?: number) => {
  if (pos === undefined) pos = region.pos;
  const lanes = region.lanes && region.lanes.offset !== undefined ? region.lanes.lanes : 1;
  const offset = region.lanes && region.lanes.offset !== undefined ? region.lanes.offset : 0;
  const res = [];
  for (let i = 0; i < lanes; i++) res.push(pos! + i * offset);
  return res;
};

/**
 * Runtime version of 'memory.ts/memOps'
 */
function memOps(
  {
    view,
    buf,
    segments,
    checkBounds,
  }: { view: DataView; buf: Uint8Array; segments?: Record<string, any>; checkBounds?: boolean },
  f: ModuleGraph,
  name: string,
  region: any,
  path: (number | string)[]
): any {
  const res: Record<string, any> = { name, path, region };
  const { i64 } = f.types;
  const checkLinear = (pos: number, len: number) => {
    if (
      !Number.isSafeInteger(pos) ||
      !Number.isSafeInteger(len) ||
      pos < 0 ||
      len < 0 ||
      pos + len > buf.length
    )
      throw new RangeError(
        `runtime memory access out of bounds: pos=${pos} len=${len} size=${buf.length}`
      );
  };
  const checkBoundsAccess = (
    segName: string,
    pos: number,
    len: number,
    maxLen?: number,
    bounds?: Array<{ start: any; len: any; limit: any }>
  ) => {
    checkLinear(pos, len);
    if (!checkBounds) return;
    if (bounds) {
      for (const b of bounds) {
        if (
          typeof b.start === 'number' &&
          typeof b.len === 'number' &&
          typeof b.limit === 'number' &&
          (!Number.isSafeInteger(b.start) ||
            !Number.isSafeInteger(b.len) ||
            b.start < 0 ||
            b.len < 0 ||
            b.start + b.len > b.limit)
        )
          throw new RangeError(
            `runtime memory access out of bounds: segment=${segName} idx=${b.start} len=${b.len} limit=${b.limit}`
          );
      }
    }
    const seg = segments?.[segName];
    if (seg && (pos < seg.pos || pos + len > seg.pos + seg.paddedSize))
      throw new RangeError(
        `runtime memory access out of bounds: segment=${segName} pos=${pos} len=${len} bounds=[${seg.pos}, ${seg.pos + seg.paddedSize}]`
      );
    if (maxLen !== undefined && len > maxLen)
      throw new RangeError(
        `runtime memory access out of bounds: segment=${segName} len=${len} > region=${maxLen}`
      );
  };

  function load(type: TypeName, pos: number, opts: any = {}, swapEndianess = false): any {
    if (types.ScalarType.has(type)) {
      const bits = opts.size ?? types.sizeof(type) * 8;
      if (checkBounds) checkBoundsAccess(name, pos, bits / 8, undefined, region.bounds);
      const le = !swapEndianess;
      if (types.FloatType.has(type))
        return bits === 32 ? view.getFloat32(pos, le) : view.getFloat64(pos, le);
      const signed = SignedType.has(type);
      if (bits === 64) {
        const l = view.getUint32(le ? pos : pos + 4, le);
        const h = signed
          ? view.getInt32(le ? pos + 4 : pos, le)
          : view.getUint32(le ? pos + 4 : pos, le);
        return { r0: l, r1: h };
      }
      const val =
        bits === 8
          ? signed
            ? view.getInt8(pos)
            : view.getUint8(pos)
          : bits === 16
            ? signed
              ? view.getInt16(pos, le)
              : view.getUint16(pos, le)
            : signed
              ? view.getInt32(pos, le)
              : view.getUint32(pos, le);
      return Width64.has(type) ? { r0: val >>> 0, r1: signed && val < 0 ? -1 : 0 } : val;
    }
    const lanes = types.lanesOf(type);
    const scalarType = types.ScalarOf(type);
    const step = types.sizeof(scalarType);
    return Array.from({ length: lanes }, (_, i) =>
      load(scalarType, pos + i * step, opts, swapEndianess)
    );
  }

  function store(type: TypeName, pos: number, val: any, opts: any = {}, swapEndianess = false) {
    if (types.ScalarType.has(type)) {
      const bits = opts.size ?? types.sizeof(type) * 8;
      if (checkBounds) checkBoundsAccess(name, pos, bits / 8, undefined, region.bounds);
      const le = !swapEndianess;
      if (types.FloatType.has(type)) {
        if (bits === 32) view.setFloat32(pos, val, le);
        else view.setFloat64(pos, val, le);
        return;
      }
      if (Width64.has(type)) {
        if (bits === 64) {
          view.setUint32(pos, le ? val.r0 : val.r1, le);
          view.setUint32(pos + 4, le ? val.r1 : val.r0, le);
          return;
        }
        val = val.r0;
      }
      const signed = SignedType.has(type);
      if (bits === 8) signed ? view.setInt8(pos, val) : view.setUint8(pos, val);
      else if (bits === 16) signed ? view.setInt16(pos, val, le) : view.setUint16(pos, val, le);
      else signed ? view.setInt32(pos, val, le) : view.setUint32(pos, val, le);
      return;
    }
    const lanes = types.lanesOf(type);
    const scalarType = types.ScalarOf(type);
    const step = types.sizeof(scalarType);
    if (checkBounds) {
      const width = opts.size ? opts.size / 8 : types.sizeof(scalarType);
      for (let i = 0; i < lanes; i++)
        checkBoundsAccess(name, pos + i * step, width, undefined, region.bounds);
    }
    for (let i = 0; i < lanes; i++) store(scalarType, pos + i * step, val[i], opts, swapEndianess);
  }

  function getInfo(region: any, pos?: number, _type?: TypeName) {
    const offsets = getPosLanes(region, pos);
    const lanes = offsets.length;
    let type =
      _type !== undefined
        ? _type
        : region.spec.kind === 'scalar'
          ? region.spec.type
          : region.spec.kind === 'array' && region.spec.type.kind === 'scalar'
            ? region.spec.type.type
            : undefined;
    if (!type) return { offsets, lanes, type, isSimd: false };
    const typeSize = types.sizeof(type);
    let isSimd = types.SIMDType.has(type);
    let laneType;
    if (isSimd) laneType = types.ScalarOf(type);
    else if (lanes !== 1) {
      const vecType = `${type}x${lanes}` as TypeName;
      if (!types.SIMDType.has(vecType)) return { offsets, lanes, type: undefined, isSimd: false };
      laneType = type;
      type = vecType;
      isSimd = true;
    }
    return { offsets, type, laneType, typeSize, isSimd, lanes };
  }

  function tmp(region: any, opts: any = {}, pos?: number, _type?: TypeName, swapEndianess = false) {
    const { offsets, lanes, type, laneType } = getInfo(region, pos, _type);
    if (!type) throw new Error('no type');
    const size = opts.size;
    return {
      load: () => {
        if (lanes === 1) return load(type, offsets[0] as number, { ...opts, size }, swapEndianess);
        return offsets.map((o) =>
          load(laneType || type, o as number, { ...opts, size }, swapEndianess)
        );
      },
      store: (value: any) => {
        if (lanes === 1)
          return void store(type, offsets[0] as number, value, { ...opts, size }, swapEndianess);
        const vals = Array.isArray(value) ? value : Array(lanes).fill(value);
        const elemType = laneType || type;
        if (checkBounds) {
          const width = size ? size / 8 : types.sizeof(elemType);
          for (let i = 0; i < lanes; i++)
            checkBoundsAccess(name, offsets[i] as number, width, undefined, region.bounds);
        }
        for (let i = 0; i < lanes; i++)
          store(elemType, offsets[i] as number, vals[i], { ...opts, size }, swapEndianess);
      },
    };
  }

  const atomicOp = (
    type: TypeName,
    op: string,
    width: 1 | 2 | 4 | undefined,
    ...args: number[]
  ) => {
    if (op === 'fence') return;
    if (op === 'notify') return 0;
    if (op === 'wait') throw new Error('runtime atomic wait is not implemented');
    const size = width === undefined ? undefined : width * 8;
    const cell = tmp(
      region,
      size === undefined ? {} : { size },
      undefined,
      type,
      region.opts.swapEndianness
    );
    const T = (f.types as any)[type];
    const old = cell.load();
    if (op === 'load') return old;
    if (op === 'store') return void cell.store(args[0]);
    if (op === 'xchg') {
      cell.store(args[0]);
      return old;
    }
    if (op === 'cmpxchg') {
      const expected =
        width === undefined
          ? args[0]
          : T.and(args[0], T.const(width === 1 ? 0xff : width === 2 ? 0xffff : 0xffff_ffff));
      if (T.eq(old, expected)) cell.store(args[1]);
      return old;
    }
    if (!types.opsAtomics.has(op as any))
      throw new Error('runtime atomic op is not implemented: ' + op);
    cell.store(T[op](old, args[0]));
    return old;
  };

  const makeAtomics = (type: TypeName, width: 1 | 2 | 4 | undefined, full: boolean) => {
    const atomics: Record<string, any> = {
      store: (value: number) => atomicOp(type, 'store', width, value),
    };
    if (full || types.UnsignedType.has(type)) {
      Object.assign(atomics, {
        load: () => atomicOp(type, 'load', width),
        exchange: (v: number) => atomicOp(type, 'xchg', width, v),
        compareExchange: (expected: number, value: number) =>
          atomicOp(type, 'cmpxchg', width, expected, value),
      });
      for (const op of types.opsAtomics) atomics[op] = (v: number) => atomicOp(type, op, width, v);
    }
    if (full) {
      Object.assign(atomics, {
        notify: (count: number = 1) => atomicOp(type, 'notify', undefined, count),
        fence: () => atomicOp(type, 'fence', undefined),
        wait: (expected: number, timeout: number = -1) =>
          atomicOp(
            type,
            'wait',
            undefined,
            expected,
            typeof timeout === 'number' ? i64.const(timeout) : (timeout as any)
          ),
      });
    }
    return atomics;
  };

  function getMut(type: TypeName) {
    const T = (f.types as any)[type];
    const mut: Record<string, any> = {
      exchange: (value: number) => {
        const old = res.get();
        res.set(value);
        return old;
      },
      compareExchange: (expected: number, replacement: number) => {
        const old = res.get();
        res.set(T.select(T.eq(old, expected), replacement, old));
        return old;
      },
    };
    for (const op of opsForType(type)) {
      mut[op] = (...args: number[]) => {
        const val = res.get();
        res.set(T[op](val, ...args));
        return val;
      };
    }
    return mut;
  }

  const pos = region.pos;
  const { type, typeSize, offsets, laneType } = getInfo(region);
  Object.assign(res, { type });
  if (!type) return res;

  const getByteWidth = (spec: any) =>
    spec.kind === 'scalar' && spec.size !== undefined ? spec.size : undefined;
  const byteWidth =
    region.spec.kind === 'array' ? getByteWidth(region.spec.type) : getByteWidth(region.spec);
  if (byteWidth) {
    const width = { 1: 8, 2: 16, 4: 32 }[byteWidth as 1 | 2 | 4];
    if (byteWidth === 1) {
      Object.assign(res, {
        copyFrom({ region: srcRegion, name: srcName }: any, len?: number) {
          const srcOffsets = getPosLanes(srcRegion);
          const dstOffsets = getPosLanes(region);
          if (srcOffsets.length !== dstOffsets.length && srcOffsets.length !== 1)
            throw new Error('wrong offsets length');
          if (len === undefined) len = Math.min(region.size as number, srcRegion.size as number);
          const srcMax = typeof srcRegion.size === 'number' ? srcRegion.size : undefined;
          const dstMax = typeof region.size === 'number' ? region.size : undefined;
          for (let i = 0; i < dstOffsets.length; i++) {
            const srcOffset = (srcOffsets.length === 1 ? srcOffsets[0] : srcOffsets[i]) as number;
            checkBoundsAccess(srcName, srcOffset, len, srcMax, srcRegion.bounds);
            checkBoundsAccess(name, dstOffsets[i], len, dstMax, region.bounds);
          }
          for (let i = 0; i < dstOffsets.length; i++) {
            const srcOffset = (srcOffsets.length === 1 ? srcOffsets[0] : srcOffsets[i]) as number;
            buf.copyWithin(dstOffsets[i], srcOffset, srcOffset + len);
          }
        },
        fill(value: number, len?: number) {
          const limit = len === undefined ? region.paddedSize : region.size;
          if (len === undefined) len = region.paddedSize as number;
          const fillOffsets = getPosLanes(region);
          const maxLen = typeof limit === 'number' ? limit : undefined;
          for (const p of fillOffsets)
            checkBoundsAccess(name, p, len as number, maxLen, region.bounds);
          for (const p of fillOffsets) buf.fill(value, p, p + (len as number));
        },
        zero: (len?: number) => res.fill(0, len),
        read: (t: TypeName, size?: 8 | 16 | 32) => tmp(region, { size }, undefined, t).load(),
        write: (t: TypeName, value: number, size?: 8 | 16 | 32) =>
          tmp(region, { size }, undefined, t).store(value),
      });
    }
    if (!types.IntType.has(type)) throw new Error('wrong type on byteView');
    if (region.spec.kind === 'array') {
      const count = Math.ceil(region.size / byteWidth);
      if (count * byteWidth > region.paddedSize) {
        throw new Error(
          `memOps/byteView: size=${region.size} is not enough for byteWidth=${byteWidth}`
        );
      }
      Object.assign(res, {
        get: (): number[] =>
          Array.from({ length: count }, (_, i) =>
            tmp(region, { size: width }, pos + i * byteWidth).load()
          ),
        set(values: number[]): void {
          if (values.length !== count)
            throw new Error(`set/array: wrong length=${values.length}, expected: ${count}`);
          for (let i = 0; i < count; i++)
            tmp(region, { size: width }, pos + i * byteWidth).store(values[i]);
        },
      });
    } else {
      Object.assign(res, {
        get: (): number => tmp(region, { size: width }).load(),
        set: (value: number) => tmp(region, { size: width }).store(value),
        atomics: makeAtomics(type, byteWidth, false),
        mut: getMut(type),
      });
    }
    return res;
  }

  if (region.spec.kind === 'array') {
    Object.assign(res, {
      get(): any[] {
        const out = new Array(region.count!);
        for (let i = 0; i < region.count!; i++) {
          out[i] =
            offsets.length > 1
              ? offsets.map((o) =>
                  load(laneType || type, o + i * typeSize!, {}, region.opts.swapEndianness)
                )
              : load(type, region.pos + i * typeSize!, {}, region.opts.swapEndianness);
        }
        return out;
      },
      set(values: any[]): void {
        for (let i = 0; i < region.count!; i++) {
          if (offsets.length > 1) {
            for (let l = 0; l < offsets.length; l++)
              store(
                laneType || type,
                offsets[l] + i * typeSize!,
                values[i][l],
                {},
                region.opts.swapEndianness
              );
          } else {
            store(type, region.pos + i * typeSize!, values[i], {}, region.opts.swapEndianness);
          }
        }
      },
    });
  } else if (region.spec.kind === 'scalar') {
    Object.assign(res, {
      get: () => tmp(region, undefined, undefined, undefined, region.opts.swapEndianness).load(),
      set: (value: number) =>
        tmp(region, undefined, undefined, undefined, region.opts.swapEndianness).store(value),
      mut: getMut(type),
    });
    if (types.IntType.has(type) && types.ScalarType.has(type))
      res.atomics = makeAtomics(type, undefined, true);
  }
  return res;
}

/**
 * Runtime version of 'codegen.ts/genScope'
 */
function genScope(
  typeMod: any,
  _mod: Module,
  memoryExport: Uint8Array,
  segments: any,
  opts: CompilerOpts = {}
) {
  type BrSentinel = { __br: 1; depth: number | string; values: any[] };
  const isBr = (e: any): e is BrSentinel => !!e && e.__br === 1;
  const mkBr = (depth: number | string, values: any[]): BrSentinel => ({ __br: 1, depth, values });
  type StateShape = any;
  type FnOp = any;
  const typeOps = getTypes(typeMod);
  const mapBr = (d: number | string, label?: string): number | string => {
    if (typeof d === 'number' || !label) return d;
    if (d === `${label}.loop.body`) return 0;
    if (d === `${label}.loop`) return 1;
    if (d === `${label}`) return 2;
    return d;
  };
  const handleLoopBr = <State extends any[]>(
    e: any,
    label: string | undefined
  ): { kind: 0 | 1 | 2; state: State } => {
    if (!isBr(e)) throw e;
    const d0 = mapBr(e.depth, label);
    if (typeof d0 === 'string') throw e;
    if (d0 === 0 || d0 === 1 || d0 === 2) return { kind: d0, state: e.values as State };
    throw mkBr(d0 > 2 ? d0 - 3 : d0, e.values);
  };
  const normState = <State extends any[]>(s: any): State => (s ? (s as State) : ([] as any));
  const runLoopStep = <State extends any[]>(
    fn: () => State,
    label: string | undefined,
    counterWidth?: number
  ): { action: 'next' | 'redo' | 'break'; state: State; counter?: number } => {
    try {
      return { action: 'next', state: normState<State>(fn()) };
    } catch (e) {
      const h = handleLoopBr<State>(e, label);
      const hasCounter =
        counterWidth !== undefined &&
        isBr(e) &&
        typeof e.depth === 'string' &&
        !!label &&
        (e.depth === label || e.depth === `${label}.loop` || e.depth === `${label}.loop.body`) &&
        h.state.length === counterWidth + 1;
      const state = (hasCounter ? h.state.slice(1) : h.state) as State;
      if (h.kind === 2) return { action: 'break', state };
      if (h.kind === 1) {
        const counter =
          counterWidth !== undefined && h.state.length === counterWidth + 1
            ? (h.state[0] as number)
            : undefined;
        return { action: 'redo', state, counter };
      }
      return { action: 'next', state };
    }
  };
  // Runtime scalarizes batchFn kernels with `lanes=1`.
  const getType = (name: TypeName, lanes: number = 1) =>
    typeOps[lanes === 1 || types.SIMDType.has(name) ? name : types.addLanes(name, lanes)];
  const scope = {
    types: typeOps,
    getType,
    getTypeGeneric: getType,
    flags: {},
    memory: {} as Record<string, any>,
    functions: {} as Record<string, any>,
    print: (...args: (number | string)[]) => console.log(...args),
    namedBlock<State extends StateShape[]>(
      name: string | undefined,
      input: State,
      cb: (...args: State) => State,
      isLoop = false
    ): State {
      let state = input;
      for (;;) {
        try {
          return cb(...state);
        } catch (e) {
          if (!isBr(e)) throw e;
          if (typeof e.depth === 'string') {
            if (name !== undefined && e.depth === name) {
              if (!isLoop) return e.values as State;
              state = e.values as State;
              continue;
            }
            throw e;
          }
          if (e.depth === 0) {
            if (!isLoop) return e.values as State;
            state = e.values as State;
            continue;
          }
          throw mkBr(e.depth - 1, e.values);
        }
      }
    },
    block<State extends StateShape[]>(
      inputs: State,
      cb: (...args: State) => State,
      isLoop = false
    ): State {
      return this.namedBlock(undefined, inputs, cb, isLoop);
    },
    brIf<State extends StateShape[]>(
      depth: string | number,
      cond: FnOp | undefined,
      ...outputs: State
    ) {
      if (cond === undefined || cond) throw mkBr(depth, outputs);
    },
    br<State extends StateShape[]>(depth: string | number, ...outputs: State) {
      return this.brIf(depth, undefined, ...outputs);
    },
    continueIf(cond: number | undefined, label: string | undefined, ...rest: any[]) {
      return (this as any).brIf(label ? `${label}.loop.body` : 0, cond, ...rest);
    },
    continue(label: string | undefined, ...rest: any[]) {
      return (this as any).continueIf(undefined, label, ...rest);
    },
    breakIf(cond: number | undefined, label: string | undefined, ...rest: any[]) {
      return (this as any).brIf(label ? `${label}` : 2, cond, ...rest);
    },
    break(label: string | undefined, ...rest: any[]) {
      return (this as any).breakIf(undefined, label, ...rest);
    },
    doWhile<State extends StateShape[]>(
      state: State,
      cond: (...s: State) => FnOp,
      body: (...s: State) => State,
      label?: string
    ): State {
      for (;;) {
        const step = runLoopStep<State>(() => body(...state), label);
        state = step.state;
        if (step.action === 'break') return state;
        if (step.action === 'redo' || cond(...state)) continue;
        return state;
      }
    },
    forLoop<State extends StateShape[]>(
      state: State,
      cond: (...s: State) => FnOp,
      inc: (...s: State) => State,
      body: (...s: State) => State,
      label?: string
    ): State {
      while (cond(...state)) {
        const step = runLoopStep<State>(() => body(...state), label);
        state = step.state;
        if (step.action === 'break') return state;
        if (step.action === 'redo') continue;
        state = inc(...state);
      }
      return state;
    },
    doN<State extends StateShape[]>(
      state: State,
      N: FnOp | number,
      body: (cnt: FnOp, ...s: State) => State,
      label?: string
    ) {
      const n = N as number;
      const width = state.length;
      for (let i = 0; i < n;) {
        const step = runLoopStep<State>(() => body(i, ...state), label, width);
        state = step.state;
        if (step.action === 'break') return state;
        if (step.action === 'redo') {
          if (step.counter !== undefined) i = step.counter;
          continue;
        }
        i++;
      }
      return state;
    },
    doN1<State extends StateShape[]>(
      state: any,
      N: number,
      body: (cnt: number, ...s: State) => State,
      label?: string
    ) {
      if (opts.checkBounds && N >>> 0 < 1)
        throw new RangeError(`doN1: expected count >= 1, got ${N}`);
      const width = state.length;
      for (let cnt = 0; ;) {
        const step = runLoopStep<State>(() => body(cnt, ...state), label, width);
        state = step.state;
        if (step.action === 'break') return state;
        if (step.action === 'redo') {
          if (step.counter !== undefined) cnt = step.counter;
          continue;
        }
        if (++cnt >= N) return state;
      }
    },
    ifElse<State extends any[] = []>(
      cond: number,
      state: State,
      ifBody: (...s: State) => State,
      elseBody?: (...s: State) => State
    ): State {
      const asState = (x: any): State =>
        x === undefined ? ([] as any) : Array.isArray(x) ? (x as any) : ([x] as any);
      if (!elseBody) return cond ? asState(ifBody(...state)) : state;
      return cond ? asState(ifBody(...state)) : asState(elseBody(...state));
    },
  };
  const memScope = Object.assign(Object.create(scope), { opts });
  for (const name in segments)
    scope.memory[name] = memoryProxy(
      memScope,
      name,
      segments[name].pre,
      memOps.bind(null, {
        view: new DataView(memoryExport.buffer),
        buf: memoryExport,
        segments,
        checkBounds: !!opts.checkBounds,
      }) as any,
      true
    );
  return scope;
}

/**
 * Builds the scalar runtime interpreter for a module.
 *
 * @param typeModFn - Factory returning runtime type helper functions.
 * @param mod - Source module definition.
 * @param _opts - Compiler options. {@link CompilerOpts}
 * @param debug - Whether runtime argument count checks are enabled.
 * @returns Factory returning the cached runtime instance.
 * @throws If memory allocation or runtime import resolution fails. {@link Error}
 * @example
 * ```js
 * import { Module } from '@awasm/compiler/module.js';
 * import { genRuntimeTypes } from '@awasm/compiler/types.js';
 * import { toRuntime } from '@awasm/compiler/runtime.js';
 *
 * const mod = new Module('demo')
 *   .fn('zero', [], 'u32', (f) => f.types.u32.const(0));
 * toRuntime(genRuntimeTypes, mod)();
 * ```
 */
export function toRuntime(
  typeModFn: any,
  mod: any,
  _opts: CompilerOpts = {},
  debug = false
): () => any {
  if (typeof typeModFn !== 'function')
    throw new TypeError(`"typeModFn" expected function, got type=${typeof typeModFn}`);
  if (!(mod instanceof Module))
    throw new TypeError(`"mod" expected Module, got type=${typeof mod}`);
  if (!P.utils.isPlainObject(_opts))
    throw new TypeError(`"opts" expected object, got type=${typeof _opts}`);
  if (typeof debug !== 'boolean')
    throw new TypeError(`"debug" expected boolean, got type=${typeof debug}`);
  const typeMod = typeModFn();
  // Runtime is scalar interpretation, not compiled SIMD/threads output;
  // batch callbacks run with lanes=1.
  const { memory, data, memPos } = layoutMemory(Object.entries(mod.memory), 1, false);
  const memoryU8 = new Uint8Array(memPos);
  for (const seg of data) memoryU8.set(seg.bytes, seg.offset);
  const functions: any = {};
  const exports: any = {};
  const scope = genScope(typeMod, mod, memoryU8, memory, _opts);
  for (const name in mod.functions) {
    const { inputs, cb, batch, import: isImport, export: fnExport } = mod.functions[name];
    if (isImport) {
      functions[name] = (...args: any[]) => {
        if (!cb) throw new Error(`runtime import missing callback: ${name}`);
        return cb(...args);
      };
    } else if (batch) {
      functions[name] = (
        batchPos: number,
        batchLen: number,
        perBatchSize: number,
        ...args: any[]
      ) => {
        for (let i = 0; i < batchLen; i++) cb(scope, 1, batchPos + i, perBatchSize, ...args);
      };
    } else {
      functions[name] = (...args: any[]) => {
        if (debug && args.length !== inputs.length)
          throw new Error(`wrong args.length=${args.length}, expected=${inputs.length}`);
        const res = cb(scope, ...args);
        return Array.isArray(res) && res.length === 1 ? res[0] : res;
      };
    }
    if (!isImport && fnExport !== false) exports[name] = functions[name];
    (scope.functions as any)[name] = {
      call: (...args: any[]) => {
        const res = functions[name](...args);
        return Array.isArray(res) ? res : [res];
      },
      callIf: (cond: number, ...args: any[]) => {
        if (cond) functions[name](...args);
      },
    };
  }
  Object.freeze(scope);

  const segments: Record<string, any> = {};
  for (const [name, s] of Object.entries(memory)) {
    const sub = (s as any).pre.subRegions;
    if (!sub) continue;
    for (const [k, [pos, len, chunksCount, chunkSize]] of Object.entries(sub) as any) {
      const regionName = k ? `${name}.${k}` : name;
      if (len >= chunkSize) segments[regionName] = new Uint8Array(memoryU8.buffer, pos, len);
      const chunkLen = Math.min(len, chunkSize);
      const chunks = Array.from(
        { length: chunksCount },
        (_, i) => new Uint8Array(memoryU8.buffer, pos + i * chunkSize, chunkLen)
      );
      segments[`${regionName}_chunks`] = Object.freeze(chunks);
    }
  }
  const res = Object.freeze({ memory: memoryU8, segments: Object.freeze(segments), ...exports });
  return () => res;
}
