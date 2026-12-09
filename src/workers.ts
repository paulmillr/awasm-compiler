import * as P from 'micro-packed';
import { toJs, toWasm, type CompilerOpts } from './codegen.ts';
import { genObject, type ImportEmbed } from './js.ts';
import type { ArraySpec, FnDef, Scope, StructSpec, Val } from './module.ts';
import { array, Module, scalar, struct } from './module.ts';
import { sizeof } from './types.ts';

export type { ArraySpec, FnDef, StructSpec, Val };

const CACHE_LINE_ALIGN = { align: 128, alignEnd: 128 };
//const CACHE_LINE_ALIGN = {};

type WorkerStack = ReturnType<typeof array<'u32', [number]>>;
type U32Spec = ReturnType<typeof scalar<'u32'>>;
type WorkerMemory = {
  _worker: StructSpec<{
    online: U32Spec;
    sleeping: U32Spec;
    next: U32Spec;
    job: StructSpec<{
      fnId: U32Spec;
      end: U32Spec;
      perBatch: U32Spec;
      tile: U32Spec;
      gen: U32Spec;
    }>;
    workers: ArraySpec<
      StructSpec<{
        done: U32Spec;
        cmd: U32Spec;
        pos: U32Spec;
        len: U32Spec;
      }>,
      readonly [32]
    >;
    stack: WorkerStack;
  }>;
};
type WorkerFunctions = {
  _worker_notifyBridge: FnDef<['u32', 'u32'], any> & { out: ['u32'] };
  _worker_onlineBridge: FnDef<[], any> & { out: ['u32'] };
  _worker_online: FnDef<[], Val<'u32'>>;
  _worker_notify: FnDef<['u32', 'u32'], Val<'u32'>>;
  stopWorker: FnDef<['u32'], void>;
};
type WorkerPool = { js: ReturnType<typeof toJs>; wasm: ReturnType<typeof toWasm> };

const workerBit = (f: Scope, wid: any) => {
  const { u32 } = f.types;
  return u32.shl(u32.const(1), wid);
};
/**
 * Iterate over set bits of a worker bitmask in O(popcnt(mask)) using ctz.
 */
const workerIter = (f: Scope, mask: any, cb: (wid: any, wbit: any) => void) => {
  const { u32 } = f.types;
  const [_rem, processedMask] = f.forLoop(
    [mask, u32.const(0)],
    (rem, _procMask) => u32.ne(rem, u32.const(0)),
    (rem, procMask) => [u32.and(rem, u32.sub(rem, u32.const(1))), procMask],
    (rem, procMask) => {
      const wid = u32.ctz(rem);
      const wbit = workerBit(f, wid);
      cb(wid, wbit);
      return [rem, u32.or(procMask, wbit)];
    },
    'workerIter'
  );
  return processedMask;
};

/**
 * Rewrites batch functions into scalar or SIMD loop entrypoints.
 *
 * @param mod - Source module with batch function declarations.
 * @param opts - Compiler options. {@link CompilerOpts}
 * @returns Module clone with batch functions rewritten.
 * @example
 * ```js
 * import { Module } from '@awasm/compiler/module.js';
 * import { addBatch } from '@awasm/compiler/workers.js';
 *
 * addBatch(new Module('demo'), {});
 * ```
 */
export function addBatch(mod: Module, opts: CompilerOpts): Module<{}, {}> {
  if (!(mod instanceof Module))
    throw new TypeError(`"mod" expected Module, got type=${typeof mod}`);
  if (!P.utils.isPlainObject(opts))
    throw new TypeError(`"opts" expected object, got type=${typeof opts}`);
  let res = mod.clone();
  for (const [name, fn] of Object.entries(mod.functions) as any) {
    if (!fn.batch) continue;
    delete (res as any).functions[name]; // remove old version
    const fnArgs = ['u32', 'u32', 'u32', ...fn.inputs];
    if (opts.useSIMD && fn.opts.lanes > 1) {
      res = res.fn(name, fnArgs, 'void', (f, pos, len, perBatch, ...args) => {
        const { u32 } = f.types;
        const lanes = u32.const(fn.opts.lanes);
        const end = u32.add(pos, len);
        const tail = u32.rem(len, lanes);
        const until = u32.sub(end, tail); // last multiple of lanes
        // Vector blocks: [pos .. until) step lanes
        f.forLoop(
          [pos],
          (cur) => u32.lt(cur, until),
          (cur) => [u32.add(cur, lanes)],
          (cur) => {
            fn.cb(f, fn.opts.lanes, cur, perBatch, ...args);
            return [cur];
          }
        );
        // Tail: [until .. end) step 1
        f.forLoop(
          [until],
          (cur) => u32.lt(cur, end),
          (cur) => [u32.add(cur, u32.const(1))],
          (cur) => {
            fn.cb(f, 1, cur, perBatch, ...args);
            return [cur];
          }
        );
      });
    } else {
      res = res.fn(name, fnArgs, 'void', (f, pos, len, perBatch, ...args) => {
        const { u32 } = f.types;
        f.doN([], len, (i) => {
          fn.cb(f, 1, u32.add(pos as any, i), perBatch, ...args);
          return [];
        });
      });
    }
    const curFn = (res as any).functions[name];
    curFn.batch = true; // mark as batched
    curFn.opts = fn.opts;
    curFn.origInputs = fn.inputs;
  }
  return res as Module<{}, {}>;
}

/**
 * Adds worker-thread coordination functions around batch functions.
 *
 * @param mod - Source module with batch function declarations.
 * @param opts - Compiler options. {@link CompilerOpts}
 * @returns Module clone with worker support functions and memory.
 * @example
 * ```js
 * import { Module } from '@awasm/compiler/module.js';
 * import { addThreads } from '@awasm/compiler/workers.js';
 *
 * addThreads(new Module('demo'), {});
 * ```
 */
export function addThreads(mod: Module, opts: CompilerOpts): Module<WorkerMemory, WorkerFunctions> {
  if (!(mod instanceof Module))
    throw new TypeError(`"mod" expected Module, got type=${typeof mod}`);
  if (!P.utils.isPlainObject(opts))
    throw new TypeError(`"opts" expected object, got type=${typeof opts}`);
  const prevFunctions = mod.functions as Record<string, any>;
  // Get stack size
  let STACK_SIZE = 1; // empty memory array not allowed
  for (const [_name, fn] of Object.entries(mod.functions) as any) {
    if (!fn.batch) continue;
    let curStackSize = 0;
    for (const i of fn.inputs) curStackSize += sizeof(i);
    STACK_SIZE = Math.max(STACK_SIZE, curStackSize);
  }
  // Batch ids
  let batchFnId = 1;
  const batchFnIds: Record<string, number> = {};
  for (const [name, fn] of Object.entries(mod.functions) as any) {
    if (!fn.batch) continue;
    batchFnIds[name] = batchFnId++;
  }
  // Memory
  // Public return type documents the worker additions; implementation keeps the
  // chain shallow because Deno over-expands exact Scope<M, F> callback types here.
  let res = mod.clone().mem(
    '_worker',
    struct({
      online: scalar('u32', CACHE_LINE_ALIGN),
      sleeping: scalar('u32', CACHE_LINE_ALIGN),
      next: scalar('u32', CACHE_LINE_ALIGN),
      job: struct(
        {
          fnId: scalar('u32'),
          end: scalar('u32'),
          perBatch: scalar('u32'),
          tile: scalar('u32'),
          gen: scalar('u32'),
        },
        CACHE_LINE_ALIGN
      ),
      workers: array(
        struct(
          {
            done: scalar('u32', CACHE_LINE_ALIGN),
            cmd: scalar('u32', CACHE_LINE_ALIGN),
            pos: scalar('u32'),
            len: scalar('u32'),
          },
          CACHE_LINE_ALIGN
        ),
        CACHE_LINE_ALIGN,
        32
      ),
      stack: array('u32', CACHE_LINE_ALIGN, STACK_SIZE),
    })
  ) as Module;
  res = res
    // Generic utils
    .importFn('_worker_notifyBridge', ['u32', 'u32'], ['u32'])
    .importFn('_worker_onlineBridge', [], ['u32'])
    .fn('_worker_online', [], 'u32', (scope: Scope) => {
      // Single atomic bitmask load replaces scanning 31 worker cache lines.
      return (scope.memory as any)._worker.online.atomics.load();
    })
    .fn(
      '_worker_notify',
      ['u32', 'u32'],
      'u32',
      (scope: Scope, cmd: Val<'u32'>, mask: Val<'u32'>) => {
        const { workers, sleeping } = (scope.memory as any)._worker;
        const { u32 } = scope.types;
        const processed = workerIter(scope, mask, (wid, _wbit) => {
          workers[wid].cmd.atomics.store(cmd);
        });
        // Dekker pair with worker park path: only invoke atomic.notify on sleeping workers.
        const toWake = u32.and(mask, sleeping.atomics.load());
        scope.ifElse(u32.ne(toWake, u32.const(0)), [], () => {
          workerIter(scope, toWake, (wid, _wbit) => {
            workers[wid].cmd.atomics.notify(u32.const(1));
          });
        });
        return processed;
      }
    )
    .fn('stopWorker', ['u32'], 'void', (f, id) => {
      const { u32 } = f.types;
      const bit = workerBit(f, id);
      (f.memory as any)._worker.online.atomics.and(u32.xor(bit, u32.const(0xffffffff)));
    });
  for (const [name, fn] of Object.entries(prevFunctions)) {
    if (!fn.batch) continue;
    const fns = res.functions as any;
    // Old function goes into thread_int
    const oldName = `_${name}_thread_int`;
    fns[oldName] = fns[name];
    delete fns[name];
    const lanesN: number = opts.useSIMD && fn.opts.lanes > 1 ? fn.opts.lanes : 1;
    const simdAlign = lanesN > 1 && fn.opts.simdPrefer !== false;
    res = res.fn(name, fn.inputs, 'void', (f, pos, len, perBatch, ...args) => {
      const { u32, u64 } = f.types;
      // Fast path
      f.ifElse(
        u32.le(len, u32.const(1)),
        [],
        () => void f.functions[oldName].call(pos, len, perBatch, ...args),
        () => {
          const ceilDiv = (n: any, d: any) =>
            u32.add(u32.div(n, d), u32.ne(u32.rem(n, d), u32.const(0)));
          let minPerThread = u32.const(1);
          if (fn.opts.perThread) {
            const safePerBatch = u32.max(perBatch, u32.const(1));
            minPerThread = u32.max(
              minPerThread,
              ceilDiv(u32.const(fn.opts.perThread), safePerBatch)
            );
          } else if (simdAlign) {
            minPerThread = u32.select(
              u32.ge(len, u32.const(lanesN)),
              u32.const(lanesN),
              minPerThread
            );
          }
          const minThreadsNeeded = ceilDiv(len, minPerThread);
          let wantThreads = minThreadsNeeded;
          if (fn.opts.perThread) {
            const total64 = u64.mul(u64.fromN('u32', len), u64.fromN('u32', perBatch));
            const pt64 = u64.const(BigInt(fn.opts.perThread));
            const w64 = u64.div(u64.add(total64, u64.sub(pt64, u64.const(1n))), pt64);
            wantThreads = u64.toN('u32', u64.min(u64.fromN('u32', minThreadsNeeded), w64));
          }
          wantThreads = u32.max(u32.const(1), wantThreads); // clamp to 1
          wantThreads = u32.select(u32.eqz(len), u32.const(0), wantThreads); // len=0 -> 0
          f.ifElse(
            u32.le(wantThreads, u32.const(1)), // wantThreads <= 1
            [],
            () => void f.functions[oldName].call(pos, len, perBatch, ...args),
            () => {
              const { workers, stack, job, next } = (f.memory as any)._worker;
              const [online] = f.functions._worker_onlineBridge.call();
              const W = u32.add(u32.popcnt(online), u32.const(1)); // online excludes main
              const limit = opts.threadLimit ? u32.const(opts.threadLimit) : u32.const(32);
              const maxPool = u32.min(W, limit);

              // SIMD-aware scheduling: when full SIMD groups can saturate at least half the
              // logical thread pool (i.e. all physical cores under 2-way SMT), cap participants
              // to whole SIMD groups and quantize work units to multiples of `lanesN`.
              let effWant = wantThreads;
              let unitSize = u32.const(1);
              if (simdAlign) {
                const simdGroups = u32.div(len, u32.const(lanesN));
                const useSimdGroup = u32.and(
                  u32.ne(simdGroups, u32.const(0)),
                  u32.ge(u32.shl(simdGroups, 1), maxPool)
                );
                effWant = u32.select(
                  useSimdGroup,
                  u32.max(u32.const(1), u32.min(wantThreads, simdGroups)),
                  wantThreads
                );
                unitSize = u32.select(useSimdGroup, u32.const(lanesN), u32.const(1));
              }

              const need0 = u32.min(len, maxPool, effWant);
              const need = u32.select(
                u32.le(need0, u32.const(1)),
                u32.const(0),
                u32.sub(need0, u32.const(1))
              );

              f.ifElse(
                u32.eqz(need),
                [],
                () => void f.functions[oldName].call(pos, len, perBatch, ...args),
                () => {
                  // Write args before publishing job via atomic store in notifyBridge.
                  const inputs = fn.origInputs;
                  for (let p = 0, i = 0; i < inputs.length; i++) {
                    stack.as8()[p].write(inputs[i], args[i]);
                    p += sizeof(inputs[i]);
                  }
                  const participants = u32.add(need, u32.const(1));
                  const end = u32.add(pos, len);
                  const curGen = u32.add(job.gen.get(), u32.const(1));
                  const totalUnits = ceilDiv(len, unitSize);
                  // Use dynamic tile work-stealing only when there are enough units to balance
                  // without losing cache affinity or doubling worst-case per-thread load.
                  const useSteal = u32.ge(totalUnits, u32.shl(participants, 1));

                  job.fnId.set(u32.const(batchFnIds[name]));
                  job.end.set(end);
                  job.perBatch.set(perBatch);
                  job.gen.set(curGen);

                  const [notifyMask] = f.ifElse(
                    useSteal,
                    [u32.const(0)],
                    (_m) => {
                      const tileUnits = u32.max(
                        u32.const(1),
                        ceilDiv(totalUnits, u32.shl(participants, 3))
                      );
                      const tile = u32.mul(tileUnits, unitSize);
                      job.tile.set(tile);
                      next.atomics.store(pos);
                      // Pick lowest `need` online workers in O(need) via ctz.
                      const [mask] = f.forLoop(
                        [u32.const(0), online, u32.const(0)],
                        (_nm, rem, cnt) => u32.and(u32.lt(cnt, need), u32.ne(rem, u32.const(0))),
                        (nm, rem, cnt) => [
                          nm,
                          u32.and(rem, u32.sub(rem, u32.const(1))),
                          u32.add(cnt, u32.const(1)),
                        ],
                        (nm, rem, cnt) => [u32.or(nm, workerBit(f, u32.ctz(rem))), rem, cnt]
                      );
                      f.functions._worker_notifyBridge.call(u32.const(batchFnIds[name]), mask);
                      // Main thread participates in the same work-stealing loop.
                      f.doWhile(
                        [],
                        () => u32.const(1),
                        () => {
                          const cur = next.atomics.add(tile);
                          f.brIf('ws_main', u32.ge(cur, end));
                          const take = u32.min(tile, u32.sub(end, cur));
                          f.functions[oldName].call(cur, take, perBatch, ...args);
                        },
                        'ws_main'
                      );
                      return [mask];
                    },
                    (_m) => {
                      const chunkUnits = ceilDiv(totalUnits, participants);
                      const chunkSize = u32.mul(chunkUnits, unitSize);
                      const mainLen = u32.min(len, chunkSize);
                      const chunks = ceilDiv(len, chunkSize);
                      const limitNeed = u32.min(need, u32.sub(chunks, u32.const(1)));
                      job.tile.set(u32.const(0));
                      // Static lane-aligned assignment in O(limitNeed) via ctz (plain stores).
                      const [mask] = f.forLoop(
                        [u32.const(0), online, u32.const(0)],
                        (_nm, rem, cnt) =>
                          u32.and(u32.lt(cnt, limitNeed), u32.ne(rem, u32.const(0))),
                        (nm, rem, cnt) => [nm, u32.and(rem, u32.sub(rem, u32.const(1))), cnt],
                        (nm, rem, cnt) => {
                          const wid = u32.ctz(rem);
                          const idx = u32.add(cnt, u32.const(1));
                          const start = u32.add(pos, u32.mul(idx, chunkSize));
                          const valid = u32.lt(start, end);
                          [nm, cnt] = f.ifElse(valid, [nm, cnt], (nm, cnt) => {
                            const take = u32.min(chunkSize, u32.sub(end, start));
                            workers[wid].pos.set(start);
                            workers[wid].len.set(take);
                            return [u32.or(nm, workerBit(f, wid)), u32.add(cnt, u32.const(1))];
                          });
                          return [nm, rem, cnt];
                        },
                        'assign'
                      );
                      f.functions._worker_notifyBridge.call(u32.const(batchFnIds[name]), mask);
                      f.functions[oldName].call(pos, mainLen, perBatch, ...args);
                      return [mask];
                    }
                  );

                  // Read-only generation barrier: zero RMW cache-line bouncing.
                  workerIter(f, notifyMask, (wid, _wbit) => {
                    f.doWhile(
                      [],
                      () => u32.ne(workers[wid].done.atomics.load(), curGen),
                      () => {},
                      'spin'
                    );
                  });
                  stack.as8().zero();
                }
              );
            }
          );
        }
      );
    });
  }
  if (!prevFunctions.initWorker) {
    res = res.fn(
      'initWorker',
      ['u32', 'u32', 'u32'],
      'void',
      (f: any, id: any, notifyOnly: any, doOnce: any) => {
        const { u32, i64 } = f.types;
        const { workers, stack, job, next, online, sleeping } = f.memory._worker;
        const wbit = u32.shl(u32.const(1), u32.toN('i32', id));
        const nwbit = u32.xor(wbit, u32.const(0xffffffff));
        const runJob = (curCmd: any) => {
          const curGen = job.gen.get();
          const end = job.end.get();
          const perBatch = job.perBatch.get();
          const tile = job.tile.get();
          for (const [name, fnId] of Object.entries(batchFnIds)) {
            const inputs = (mod.functions as any)[name].origInputs;
            f.ifElse(u32.eq(curCmd, u32.const(fnId)), [], () => {
              const args: any[] = [];
              for (let p = 0, i = 0; i < inputs.length; i++) {
                args.push(stack.as8()[p].read(inputs[i]));
                p += sizeof(inputs[i]);
              }
              f.ifElse(
                u32.ne(tile, u32.const(0)),
                [],
                () => {
                  f.doWhile(
                    [],
                    () => u32.const(1),
                    () => {
                      const cur = next.atomics.add(tile);
                      f.brIf('ws_w', u32.ge(cur, end));
                      const take = u32.min(tile, u32.sub(end, cur));
                      f.functions[`_${name}_thread_int`].call(cur, take, perBatch, ...args);
                    },
                    'ws_w'
                  );
                },
                () => {
                  const worker = workers[id];
                  const wpos = worker.pos.get();
                  const wlen = worker.len.get();
                  f.functions[`_${name}_thread_int`].call(wpos, wlen, perBatch, ...args);
                }
              );
            });
          }
          workers[id].done.atomics.store(curGen);
        };
        f.ifElse(
          notifyOnly,
          [],
          () => {
            online.atomics.or(wbit);
          },
          () => {
            f.ifElse(
              doOnce,
              [],
              () => {
                // Pool mode: acquire edge already established by pool cmd exchange.
                runJob(job.fnId.get());
              },
              () => {
                // Standalone mode: wait on this module's per-worker cmd word.
                const { cmd } = workers[id];
                online.atomics.or(wbit);
                f.doWhile(
                  [],
                  () => u32.const(1),
                  () => {
                    const curCmd = cmd.atomics.exchange(u32.const(0));
                    f.ifElse(u32.eqz(curCmd), [], () => {
                      sleeping.atomics.or(wbit);
                      f.ifElse(u32.eqz(cmd.atomics.load()), [], () => {
                        cmd.atomics.wait(u32.const(0), i64.const(-1));
                      });
                      sleeping.atomics.and(nwbit);
                      f.br('main.loop');
                    });
                    runJob(curCmd);
                  },
                  'main'
                );
              }
            );
          }
        );
      }
    );
  }
  return res as Module<WorkerMemory, WorkerFunctions>;
}

function genPool(_opts: CompilerOpts) {
  const registry: any = {}; // stub. Runtime variable.
  const mod = new Module('workerPool')
    .mem(
      'registry',
      array(
        struct(
          {
            pending: scalar('u32', CACHE_LINE_ALIGN),
            installed: scalar('u32', CACHE_LINE_ALIGN),
          },
          CACHE_LINE_ALIGN
        ),
        CACHE_LINE_ALIGN,
        32
      )
    )
    .importFn('workerProcess', ['u32', 'u32'], [], (id, modId) => {
      if (!registry[modId]) throw new Error('unknown modId');
      registry[modId].exports.initWorker(id, 0, 1);
    })
    .fn('registryInfo', ['u32'], ['u32', 'u32'], (f, id) => {
      const pending = f.memory.registry[id].pending.atomics.load();
      const installed = f.memory.registry[id].installed.atomics.load();
      return [pending, installed];
    })
    .importFn('workerNotify', ['u32', 'u32'], 'void', (id, modId) => {
      if (!registry[modId]) throw new Error('unknown cmd');
      registry[modId].exports.initWorker(id, 1, 0);
    })
    .fn('workerInstalled', ['u32', 'u32'], 'u32', (f, id, modId) => {
      const { u32 } = f.types;
      f.functions.workerNotify.call(id, modId);
      f.memory.registry[id].pending.atomics.sub(u32.const(1));
      f.memory.registry[id].installed.atomics.add(u32.const(1));
      return f.memory.registry[id].pending.atomics.load();
    })
    .fn('mainInstalled', ['u32'], 'void', (f, _modId) => {
      const { u32 } = f.types;
      const { workers, sleeping } = (f.memory as any)._worker;
      for (let i = 0; i < 32; i++) {
        f.memory.registry[u32.const(i)].pending.atomics.add(u32.const(1));
      }
      // Wake idle workers without clobbering an in-flight batch command.
      // Busy workers observe `pending > 0` right after finishing their command.
      f.doN([], 31, (i) => {
        const wid = u32.add(i, u32.const(1));
        workers[wid].cmd.atomics.compareExchange(u32.const(0), u32.const(1));
        return [];
      });
      const toWake = sleeping.atomics.load();
      f.ifElse(u32.ne(toWake, u32.const(0)), [], () => {
        workerIter(f as any, toWake, (wid, _wbit) => {
          workers[wid].cmd.atomics.notify(u32.const(1));
        });
      });
    })
    .fn('mainReset', [], 'void', (f) => {
      const { u32 } = f.types;
      const { online, sleeping, workers } = (f.memory as any)._worker;
      online.atomics.store(u32.const(0));
      sleeping.atomics.store(u32.const(0));
      // cleanup pending/installed
      for (let i = 0; i < 32; i++) {
        f.memory.registry[u32.const(i)].pending.atomics.store(u32.const(0));
        f.memory.registry[u32.const(i)].installed.atomics.store(u32.const(0));
        workers[u32.const(i)].cmd.atomics.store(u32.const(0));
      }
    })
    .fn('initWorker', ['u32'], 'void', (f, id) => {
      const { u32, i64 } = f.types;
      const { workers, online, sleeping } = (f.memory as any)._worker;
      const wbit = u32.shl(u32.const(1), u32.toN('i32', id));
      const nwbit = u32.xor(wbit, u32.const(0xffffffff));
      const { cmd } = workers[id];
      const pendingInstall = f.memory.registry[id].pending.atomics.load();
      f.ifElse(
        u32.ne(pendingInstall, u32.const(0)),
        [],
        () => {
          // If there is a pending install, stay offline and let onmessage restart us.
        },
        () => {
          online.atomics.or(wbit);
          f.doWhile(
            [],
            () => u32.const(1),
            () => {
              const curCmd = cmd.atomics.exchange(u32.const(0));
              f.ifElse(u32.eqz(curCmd), [], () => {
                sleeping.atomics.or(wbit);
                f.ifElse(u32.eqz(cmd.atomics.load()), [], () => {
                  cmd.atomics.wait(u32.const(0), i64.const(-1));
                });
                sleeping.atomics.and(nwbit);
                f.br('main.loop');
              });
              f.ifElse(u32.eq(curCmd, u32.const(1)), [], () => {
                const pendingInstall = f.memory.registry[id].pending.atomics.load();
                f.brIf('main.loop', u32.eqz(pendingInstall));
                online.atomics.and(nwbit);
                f.br('main');
              });
              f.functions.workerProcess.call(id, curCmd);
              const pendingAfter = f.memory.registry[id].pending.atomics.load();
              f.ifElse(u32.ne(pendingAfter, u32.const(0)), [], () => {
                online.atomics.and(nwbit);
                f.br('main');
              });
            },
            'main'
          );
          online.atomics.and(nwbit);
        }
      );
    });
  return mod;
}

const POOL_OPTS: CompilerOpts = {
  useThreads: true,
  customWorkerCodeInit: `const registry = {};`,
  customWorkerCode: `
if (msg.data.type==='install') {
  if (!instance) throw new Error('instance not started yet');
  for (const k in msg.data.registry) {
    if (registry[k]) throw new Error('worker('+workerId+') module '+k+' already installed');
    const {code, memory} = msg.data.registry[k];
    const getInstanceJS = (code, _imports)=>(new Function('_imports', "return ("+code+")(_imports)"))(_imports);
    const getInstanceWASM = (code, _imports)=>new WebAssembly.Instance(new WebAssembly.Module(code), _imports);
    registry[k] = (typeof code==='string' ? getInstanceJS : getInstanceWASM)(code, {env: {..._imports.env, _memory: memory}});
    const r1 = instance.exports.workerInstalled(workerId, +k);
  }
  instance.exports.initWorker(workerId, 0, 0);
  instance.exports.stopWorker(workerId);
  return false;
}
  `,
};

/**
 * Builds the worker-pool helper modules for JS and Wasm backends.
 *
 * @returns Generated JS and Wasm worker-pool sources.
 * @example
 * ```js
 * buildPool();
 * ```
 */
export function buildPool(): WorkerPool {
  return {
    js: toJs(genPool(POOL_OPTS), POOL_OPTS),
    wasm: toWasm(genPool(POOL_OPTS), POOL_OPTS),
  };
}

/**
 * Generates worker initialization boilerplate for threaded wrappers.
 *
 * @param platform - Backend platform whose worker instances will be created.
 * @param importEmbed - Embedded import callbacks by module name.
 * @param opts - Compiler options. {@link CompilerOpts}
 * @returns JavaScript source for worker setup, or an empty string when threads are disabled.
 * @example
 * ```js
 * initWorkers('js', { env: {} }, {});
 * ```
 */
export function initWorkers(
  platform: 'wasm' | 'js',
  importEmbed: ImportEmbed,
  opts: CompilerOpts
): string {
  if (typeof platform !== 'string')
    throw new TypeError(`"platform" expected string, got type=${typeof platform}`);
  if (platform !== 'js' && platform !== 'wasm')
    throw new RangeError(`"platform" expected js or wasm, got ${platform}`);
  if (importEmbed !== undefined && !P.utils.isPlainObject(importEmbed))
    throw new TypeError(`"importEmbed" expected object, got type=${typeof importEmbed}`);
  if (!P.utils.isPlainObject(opts))
    throw new TypeError(`"opts" expected object, got type=${typeof opts}`);
  if (!opts.useThreads) return '';
  let modInit = `const getInstance = (code, _imports)=>`;
  if (platform === 'wasm')
    modInit += `new WebAssembly.Instance(new WebAssembly.Module(code), _imports);`;
  else modInit += `(new Function('_imports', "return ("+code+")(_imports)"))(_imports);`;

  const workerSrc = `(self)=>{
  ${opts.customWorkerCodeInit || ''};
  ${modInit};
  const _imports = ${genObject({ env: {}, ...importEmbed })};
  _imports.env.initWorkers = ()=>{
    throw new Error('initWorkers inside worker');
  };
  _imports.env._worker_notifyBridge = (cmd, mask)=>{
    throw new Error('_worker_callBridge inside worker');
  };
  _imports.env._worker_onlineBridge = ()=>{
    throw new Error('_worker_onlineBridge inside worker');
  };
  let instance;
  let workerId;
  self.onmessage = (msg)=>{
      if (msg.data.type==='init') {
        if (instance) throw new Error('worker already initialized');
        let {id, memory, code} = msg.data;
        instance = getInstance(code, {..._imports, env: {..._imports.env, _memory: memory}});
        workerId = id;
        instance.exports.initWorker(id, 0, 0);
        instance.exports.stopWorker(id);
        return false;
      }
      ${opts.customWorkerCode || ''};
      return false;
  }
}`;
  // NOTE: we cannot crash here, even if there are no workers!
  // - Deno supports only {type: 'module'}
  // - no require in esm node js
  // - unref disables termination prevention in node/bun, but not in deno
  // - JSON.stringify to escape code
  // - W-1 because main thread does work too!
  // - limit is 31 workers, probably should do less? (+main thread)
  //   this is max what we can push in u32 bitmasks. Not sure we need support more
  //   cores for now at least.
  // - external pools install code+memory only; non-env custom imports are unsupported
  //   there unless the pool contract starts carrying imports too.
  return `
let _poolId;
_imports.env._worker_notifyBridge = (cmd, mask)=>{
  if (pool) {
    if (typeof _poolId!=='number') throw new Error('not installed');
    return pool.notify(_poolId, mask);
  }
  return instance.exports._worker_notify(cmd, mask);
};
_imports.env._worker_onlineBridge = ()=>{
    let res = instance.exports._worker_online();
    if (pool) res &= pool.online();
    return res >>> 0;
};

function initWorkers(limit = 32) {
  if (pool) {
    _poolId = pool.install(code, instance.exports.memory);
    return _poolId;
  }
  (async ()=>{
    try {
      let W = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency)
        ? navigator.hardwareConcurrency
        : 4;
      // AWASM_WORKERS caps the pool (shared CI/bench machines where a per-core pool starves
      // everything else); browsers have no process object and keep the default.
      const envW = typeof globalThis.process !== 'undefined' && +globalThis.process.env.AWASM_WORKERS;
      if (envW) W = Math.min(W, envW);
      W = Math.min(W, 32, limit);
      let workerSrc = ${JSON.stringify(workerSrc)};
      let initWorker;
      if (typeof Worker !== 'undefined') {
        const urlSrc = "("+workerSrc+")(self);"
        let url;
        try { url = URL.createObjectURL(new Blob([urlSrc], { type: 'text/javascript' })); } 
        catch { url = 'data:text/javascript;base64,' + btoa(urlSrc); }
        initWorker = () => {
          if (!url) return;
          try { return new Worker(url); }
          catch {}
          try { return new Worker(url, { type: 'module' }); }
          catch {}
        };
      } else {
        let NodeWorker;
        try {
          // Avoid bundlers stuff
          NodeWorker = new Function('return req'+'uire("node:worker_threads").Worker')()
        } catch {}
        if (!NodeWorker) {
          try { NodeWorker = (await import('node:worker_threads')).Worker; }
          catch {}
        }
        if (NodeWorker) {
          // Node ESM eval workers lack require(); parentPort comes from import fallback.
          initWorker = ()=>new NodeWorker("(typeof require==='function' ? Promise.resolve(require('node:worker_threads')) : import('node:worker_threads')).then(({ parentPort }) => ("+workerSrc+")(parentPort));", { eval: true });
        }
      }
      while (workers.length < W-1) {
        const w = initWorker && initWorker();
        if (!w) break;
        const id = workers.push(w);
        w.postMessage({ type: 'init', id, memory: instance.exports.memory, code });
        if (_imports.env && _imports.env.onWorkerInstall) _imports.env.onWorkerInstall(w, id);
        if (typeof w.unref === 'function') w.unref();
      }
    } catch(e) {
     console.log('initWorkers', e);
    }
  })();
}
_imports.env.initWorkers = initWorkers;
`;
}
