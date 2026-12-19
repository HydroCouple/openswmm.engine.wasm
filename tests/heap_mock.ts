/**
 * @file heap_mock.ts
 * @brief A heap-backed stand-in for the Emscripten module (wave S, R, X and T
 *        unit tests).
 *
 * @details One ArrayBuffer, a bump allocator that tracks live blocks, and the
 * C functions a test supplies. The wrappers then exercise their real pointer
 * arithmetic, struct offsets and argument order. Functions with string
 * parameters or a string result are reached through `cwrap`, as in the module,
 * and get JavaScript strings.
 *
 * @license Apache-2.0
 */
import type { OpenSwmmWasmModule } from "../src/js/index.js";
import { STRUCTS } from "../src/js/index.js";

type CFunction = (...args: never[]) => unknown;

export interface HeapMock {
  mod: OpenSwmmWasmModule;
  view: DataView;
  /** Pointers allocated and not yet freed. */
  live: Set<number>;
  i32(at: number, value: number): void;
  f64(at: number, value: number): void;
  getI32(at: number): number;
  /** Text at the pointer stored at `at`; `null` for a NULL pointer. */
  textAt(at: number): string | null;
  /** Store `text` in the heap (kept for the mock's lifetime) and return its pointer. */
  text(text: string): number;
  put(at: number, text: string): void;
  doubles(at: number, n: number): number[];
  ints(at: number, n: number): number[];
}

/** Byte offset of a field of a generated struct layout. */
export function offsetOf(struct: keyof typeof STRUCTS, field: string): number {
  const fields = STRUCTS[struct].fields as Record<string, { offset: number }>;
  return fields[field].offset;
}

/** Build the module; `define` receives the heap and returns the C functions by name. */
export function heapMock(define: (heap: HeapMock) => Record<string, CFunction>): HeapMock {
  const buffer = new ArrayBuffer(4 << 20);
  const view = new DataView(buffer);
  const HEAPU8 = new Uint8Array(buffer);
  const live = new Set<number>();
  let next = 64;
  const malloc = (bytes: number) => {
    const p = next;
    next += (bytes + 15) & ~7;
    if (next > buffer.byteLength) throw new Error("mock heap exhausted");
    HEAPU8.fill(0xaa, p, p + bytes); // uninitialized, as malloc leaves it
    live.add(p);
    return p;
  };
  const put = (at: number, text: string) => HEAPU8.set(new TextEncoder().encode(`${text}\0`), at);
  const read = (p: number, max = Infinity) => {
    let end = p;
    while (end < p + max && HEAPU8[end] !== 0) end++;
    return new TextDecoder().decode(HEAPU8.subarray(p, end));
  };
  const heap: HeapMock = {
    mod: undefined as unknown as OpenSwmmWasmModule,
    view,
    live,
    i32: (at, value) => view.setInt32(at, value, true),
    f64: (at, value) => view.setFloat64(at, value, true),
    getI32: (at) => view.getInt32(at, true),
    textAt: (at) => {
      const p = view.getUint32(at, true);
      return p ? read(p) : null;
    },
    text: (text) => {
      const p = malloc(new TextEncoder().encode(text).length + 1);
      live.delete(p);
      put(p, text);
      return p;
    },
    put,
    doubles: (at, n) => Array.from(new Float64Array(buffer, at, n)),
    ints: (at, n) => Array.from(new Int32Array(buffer, at, n)),
  };
  const functions = define(heap);
  heap.mod = {
    HEAPU8,
    HEAP32: new Int32Array(buffer),
    HEAPU32: new Uint32Array(buffer),
    HEAPF32: new Float32Array(buffer),
    HEAPF64: new Float64Array(buffer),
    _malloc: malloc,
    _free: (p: number) => {
      if (p && !live.delete(p)) throw new Error(`mock: free of ${p}, which is not allocated`);
    },
    getValue: (p: number, type: string) =>
      type === "double" ? view.getFloat64(p, true) : view.getInt32(p, true),
    lengthBytesUTF8: (text: string) => new TextEncoder().encode(text).length,
    stringToUTF8: (text: string, p: number) => put(p, text),
    UTF8ToString: read,
    cwrap: (name: string) =>
      functions[name] ??
      (() => {
        throw new Error(`mock: no ${name}`);
      }),
    addFunction: () => 0,
    removeFunction: () => {},
    _swmm_engine_create: () => 77,
    ...Object.fromEntries(Object.entries(functions).map(([name, fn]) => [`_${name}`, fn])),
  } as unknown as OpenSwmmWasmModule;
  return heap;
}
