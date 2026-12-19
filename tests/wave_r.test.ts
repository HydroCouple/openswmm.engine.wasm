/**
 * Wave R: `RefinementForest` and the `Surface2D` refinement members against a
 * heap-backed mock — array layouts, input checks and handle lifetime.
 * tests/wasm/wave_r.test.ts runs them on the real module.
 */
import { describe, expect, it } from "vitest";
import {
  BadIndexError,
  BadParamError,
  ErrorCode,
  RefinementForest,
  Solver,
  StaleObjectError,
} from "../src/js/index.js";
import { heapMock } from "./heap_mock.js";

const FOREST = 41;
const X = [0, 10, 20];
const Y = [0, 5, 0];
const Z = [1, 2, 3];
const TRI = [[0, 2, 1]];

function makeMock(options: { create?: number; why?: string } = {}) {
  const calls: unknown[][] = [];
  const heap = heapMock((h) => {
    const ints = (at: number, values: number[]) =>
      values.forEach((v, i) => at && h.i32(at + 4 * i, v));
    const doubles = (at: number, values: number[]) =>
      values.forEach((v, i) => h.f64(at + 8 * i, v));
    return {
      swmm_2d_forest_create: (
        nv: number,
        x: number,
        y: number,
        z: number,
        nt: number,
        tri: number,
      ) => {
        calls.push([
          "create",
          h.doubles(x, nv),
          h.doubles(y, nv),
          h.doubles(z, nv),
          h.ints(tri, 3 * nt),
        ]);
        return options.create ?? FOREST;
      },
      swmm_2d_forest_last_error: () => "triangle 0 names vertex 9",
      swmm_2d_forest_destroy: (f: number) => calls.push(["destroy", f]),
      swmm_2d_forest_counts: (_f: number, v: number, n: number, l: number) => {
        ints(v, [3]);
        ints(n, [5]);
        ints(l, [4]);
        return 0;
      },
      swmm_2d_forest_leaves: (_f: number, p: number, cap: number) => {
        ints(p, [1, 2, 3, 4].slice(0, cap));
        return 0;
      },
      swmm_2d_forest_node: (_f: number, node: number, ...out: number[]) => {
        if (node > 4) return ErrorCode.BADINDEX;
        out.forEach((p, i) => h.i32(p, [7, 8, 9, 2, 1][i]));
        return 0;
      },
      swmm_2d_forest_refine: (_f: number, nodes: number, n: number, splits: number) => {
        calls.push(["refine", h.ints(nodes, n)]);
        h.i32(splits, n + 1);
        return 0;
      },
      swmm_2d_forest_vertices: (_f: number, x: number, y: number, z: number, cap: number) => {
        expect(cap).toBe(3);
        doubles(x, X);
        doubles(y, Y);
        doubles(z, Z);
        return 0;
      },
      swmm_2d_forest_set_vertex_z_bulk: (_f: number, v: number, z: number, n: number) => {
        calls.push(["z", h.ints(v, n), h.doubles(z, n)]);
        return 0;
      },
      swmm_2d_forest_closure_counts: (_f: number, v: number, c: number) => {
        ints(v, [3]);
        ints(c, [2]);
        return 0;
      },
      swmm_2d_forest_closure_vertices: (_f: number, x: number, y: number, z: number) => {
        doubles(x, X);
        doubles(y, Y);
        doubles(z, Z);
        return 0;
      },
      swmm_2d_forest_closure_cells: (
        _f: number,
        tri: number,
        node: number,
        level: number,
        green: number,
        cap: number,
      ) => {
        expect(cap).toBe(2);
        ints(tri, [0, 1, 2, 2, 1, 0]);
        ints(node, [3, 4]);
        ints(level, [1, 2]);
        ints(green, [0, 1]);
        return 0;
      },
      swmm_2d_forest_section: (_f: number, buf: number, cap: number, needed: number) => {
        const text = "[2D_REFINEMENT]\nBASE 0 2 1\n";
        if (needed) h.i32(needed, text.length + 1);
        if (buf) {
          expect(cap).toBe(text.length + 1);
          h.put(buf, text);
        }
        return 0;
      },
      swmm_node_count: () => 2,
      swmm_2d_get_node_spill_withheld_bulk: (_e: number, p: number) => {
        doubles(p, [0, 1.5]);
        return 0;
      },
      swmm_2d_refinement_count: (_e: number, nb: number, ns: number) => {
        ints(nb, [2]);
        ints(ns, [1]);
        return 0;
      },
      swmm_2d_refinement_get: (
        _e: number,
        base: number,
        baseCap: number,
        split: number,
        splitCap: number,
      ) => {
        expect([baseCap, splitCap]).toEqual([6, 4]);
        ints(base, [0, 1, 2, 3, 4, 5]);
        ints(split, [0, 6, 7, 8]);
        return 0;
      },
      swmm_2d_refinement_set: (_e: number, b: number, nb: number, s: number, ns: number) => {
        calls.push(["set", h.ints(b, 3 * nb), h.ints(s, 4 * ns)]);
        return 0;
      },
      swmm_2d_refinement_check: (_e: number, valid: number, msg: number) => {
        h.i32(valid, options.why ? 0 : 1);
        h.put(msg, options.why ?? "");
        return 0;
      },
    };
  });
  return { heap, calls };
}

describe("RefinementForest", () => {
  it("copies the base mesh, from rows, a flat list or a shaped array", () => {
    const m = makeMock();
    const flat = [0, 2, 1];
    for (const tri of [TRI, flat, { shape: [1, 3], data: Int32Array.from(flat) }]) {
      new RefinementForest(m.heap.mod, X, Y, Z, tri).destroy();
    }
    expect(m.calls.filter((c) => c[0] === "create")).toEqual(
      Array(3).fill(["create", X, Y, Z, flat]),
    );
    expect(m.heap.live.size).toBe(0);
  });

  it("checks its arrays and passes on the engine's reason", () => {
    const m = makeMock({ create: 0 });
    const build = (x: number[], tri: number[][] | number[]) => () =>
      new RefinementForest(m.heap.mod, x, Y, Z, tri);
    expect(build([0, 1], TRI)).toThrow(/one entry per vertex/);
    expect(build(X, [[0, 1]])).toThrow(/3 values per row/);
    expect(build(X, [0, 1, 2, 0])).toThrow(BadParamError);
    expect(m.calls).toEqual([]);
    expect(build(X, [[0, 1, 9]])).toThrow(/triangle 0 names vertex 9/);
    expect(m.heap.live.size).toBe(0);
  });

  it("reads counts, leaves, nodes and vertices", () => {
    const m = makeMock();
    const f = new RefinementForest(m.heap.mod, X, Y, Z, TRI);
    expect([f.vertexCount, f.nodeCount, f.leafCount]).toEqual([3, 5, 4]);
    expect(f.leaves()).toEqual(Int32Array.from([1, 2, 3, 4]));
    expect(f.node(0)).toEqual({ v1: 7, v2: 8, v3: 9, level: 2, isLeaf: true });
    expect(() => f.node(9)).toThrow(BadIndexError);
    expect(f.vertices().map((a) => Array.from(a))).toEqual([X, Y, Z]);
    expect(f.refine([1, 3])).toBe(3);
    f.setVertexZBulk([1, 2], [5.5, 6.5]);
    expect(m.calls.slice(1)).toEqual([
      ["refine", [1, 3]],
      ["z", [1, 2], [5.5, 6.5]],
    ]);
    expect(() => f.setVertexZBulk([1, 2], [5.5])).toThrow(BadParamError);
    expect(m.heap.live.size).toBe(0);
  });

  it("splits the closure block into its columns", () => {
    const m = makeMock();
    using f = new RefinementForest(m.heap.mod, X, Y, Z, TRI);
    const c = f.closure();
    expect([c.x, c.y, c.z].map((a) => Array.from(a))).toEqual([X, Y, Z]);
    expect(c.triangles).toEqual({ shape: [2, 3], data: Int32Array.from([0, 1, 2, 2, 1, 0]) });
    expect([c.node, c.level, c.green].map((a) => Array.from(a))).toEqual([
      [3, 4],
      [1, 2],
      [0, 1],
    ]);
    expect(f.section()).toBe("[2D_REFINEMENT]\nBASE 0 2 1\n");
  });

  it("frees its handle once and refuses use afterwards", () => {
    const m = makeMock();
    const f = new RefinementForest(m.heap.mod, X, Y, Z, TRI);
    f.destroy();
    f.destroy();
    expect(m.calls.filter((c) => c[0] === "destroy")).toEqual([["destroy", FOREST]]);
    expect(() => f.leafCount).toThrow(StaleObjectError);
    expect(m.heap.live.size).toBe(0);
  });
});

describe("Surface2D refinement", () => {
  it("reads and writes the rows as base [n, 3] and split [m, 4]", () => {
    const m = makeMock();
    const s = new Solver(m.heap.mod).surface2d;
    const [base, split] = s.refinementRows();
    expect(base).toEqual({ shape: [2, 3], data: Int32Array.from([0, 1, 2, 3, 4, 5]) });
    expect(split).toEqual({ shape: [1, 4], data: Int32Array.from([0, 6, 7, 8]) });
    s.setRefinement(base, split);
    s.setRefinement([], []);
    expect(m.calls).toEqual([
      ["set", [0, 1, 2, 3, 4, 5], [0, 6, 7, 8]],
      ["set", [], []],
    ]);
    expect(() => s.setRefinement(base, [[0, 1, 2]])).toThrow(/4 values per row/);
    expect(m.heap.live.size).toBe(0);
  });

  it("returns the verdict and its reason, and the withheld spill", () => {
    expect(new Solver(makeMock().heap.mod).surface2d.refinementCheck()).toEqual([true, ""]);
    const s = new Solver(makeMock({ why: "triangle 2 differs" }).heap.mod).surface2d;
    expect(s.refinementCheck()).toEqual([false, "triangle 2 differs"]);
    expect(s.getNodeSpillWithheldBulk()).toEqual(Float64Array.from([0, 1.5]));
  });
});
