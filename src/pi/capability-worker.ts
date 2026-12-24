import { readFile } from 'node:fs/promises';
import { parentPort, workerData } from 'node:worker_threads';
import { Intrinsics, QuickJS } from 'quickjs-wasi';

// One worker per invocation. Only JSON crosses the guest boundary, never a host handle.
// Even the source is passed as data to the guest Function constructor so a closing
// brace in the body cannot change the surrounding program.
async function execute() {
  const { code, input, timeoutMs, outputBytes } = workerData;
  const wasm = await readFile(new URL(import.meta.resolve('quickjs-wasi/quickjs.wasm')));
  const deadline = performance.now() + timeoutMs;
  const vm = await QuickJS.create({
    wasm,
    memoryLimit: 32 * 1024 * 1024,
    maxStackSize: 512 * 1024,
    intrinsics:
      Intrinsics.EVAL | Intrinsics.JSON | Intrinsics.MAP_SET | Intrinsics.REGEXP | Intrinsics.PROMISE,
    interruptHandler: () => performance.now() >= deadline,
    wasi: () => ({ fd_write: () => 8 }),
  });
  try {
    const result = vm.evalCode(
      `
      (() => {
        "use strict";
        delete Math.random;
        const fn = Function("input", ${JSON.stringify('"use strict";\n' + code)});
        const stringify = JSON.stringify, finite = Number.isFinite, proto = Object.getPrototypeOf;
        const plain = Object.prototype, array = Array.isArray;
        const value = fn(JSON.parse(${JSON.stringify(input)}));
        return stringify(value, (_, v) => {
          if (v === null || typeof v === "string" || typeof v === "boolean" || finite(v) ||
              (typeof v === "object" && (array(v) || proto(v) === plain || proto(v) === null))) return v;
          throw new TypeError("Expected synchronous JSON output, got " + typeof v);
        });
      })()
    `,
      'capability.js',
    );
    try {
      const json = result.toString();
      if (Buffer.byteLength(json) > outputBytes) throw new Error('JSON output too large');
      return json;
    } finally {
      result.dispose();
    }
  } finally {
    vm.dispose();
  }
}

execute().then(
  (json) => parentPort!.postMessage({ json }),
  (error) => parentPort!.postMessage({ error: String(error).slice(0, 1024) }),
);
