/**
 * @file RefinementForest.ts
 * @brief `RefinementForest`: the red-green refinement tree behind a
 *        `[2D_REFINEMENT]` section (Python `openswmm.engine._2d`).
 *
 * @license  Apache-2.0
 */

import { BadParamError, raiseForCode, StaleObjectError } from "./errors.js";
import { rawOf, scratch, withDouble, withInt } from "./mem.js";
import type { NDArray } from "./ndarray.js";
import type { RawApi } from "./raw.js";
import type { OpenSwmmWasmModule } from "./types.js";

/** Integer rows: a shaped array, one flat row-major list, or one list per row. */
export type IntRows = NDArray<Int32Array> | ArrayLike<number> | readonly ArrayLike<number>[];

/** One node of the tree. */
export interface ForestNode {
  readonly v1: number;
  readonly v2: number;
  readonly v3: number;
  /** 0 for a base triangle. */
  readonly level: number;
  readonly isLeaf: boolean;
}

/** The conforming mesh a tree describes: what to write as vertices and triangles. */
export interface ForestClosure {
  readonly x: Float64Array;
  readonly y: Float64Array;
  readonly z: Float64Array;
  /** Vertex ids per cell, shape `[n, 3]`. */
  readonly triangles: NDArray<Int32Array>;
  /** Tree node each cell comes from. */
  readonly node: Int32Array;
  readonly level: Int32Array;
  /** 1 for a half that closes a hanging node. */
  readonly green: Int32Array;
}

/** @internal `rows` as one row-major array of `width` columns. */
export function intRows(rows: IntRows, width: number, what: string): Int32Array {
  const bad = () => new BadParamError(`${what} must have ${width} values per row`);
  if ("data" in rows) return intRows(rows.data, width, what);
  if (rows.length > 0 && typeof rows[0] !== "number") {
    const list = Array.from(rows as ArrayLike<ArrayLike<number>>);
    if (list.some((row) => row.length !== width)) throw bad();
    return Int32Array.from(list.flatMap((row) => Array.from(row)));
  }
  if (rows.length % width !== 0) throw bad();
  return Int32Array.from(rows as ArrayLike<number>);
}

/** @internal Copy the `[2D_REFINEMENT]` rows of a model or a forest. */
export function readRefinementRows(
  mod: OpenSwmmWasmModule,
  counts: (nBase: number, nSplit: number) => number,
  read: (base: number, baseCap: number, split: number, splitCap: number) => number,
): [base: NDArray<Int32Array>, split: NDArray<Int32Array>] {
  const [nb, ns] = scratch(mod, 8, (p) => {
    raiseForCode(counts(p, p + 4));
    return [mod.HEAP32[p >> 2], mod.HEAP32[(p >> 2) + 1]];
  });
  return scratch(mod, 12 * nb + 16 * ns, (p) => {
    const split = p + 12 * nb;
    raiseForCode(read(p, 3 * nb, split, 4 * ns));
    const ints = (at: number, n: number) => new Int32Array(mod.HEAP32.buffer, at, n).slice();
    return [
      { shape: [nb, 3], data: ints(p, 3 * nb) },
      { shape: [ns, 4], data: ints(split, 4 * ns) },
    ];
  });
}

const freeForest = new FinalizationRegistry<{ raw: RawApi; handle: number }>(
  ({ raw, handle }) => void raw.swmm_2d_forest_destroy(handle),
);

/**
 * A red-green refinement forest over a base triangle mesh: the tool a mesher
 * builds a `[2D_REFINEMENT]` tree with. Standalone: no solver needed.
 *
 * Build it from the base mesh, {@link refine} the leaves the terrain asks for,
 * give the new midpoints their elevations with {@link setVertexZ}, then write
 * {@link closure} as the model's `[2D_VERTICES]` and `[2D_TRIANGLES]` and
 * {@link rows} (or {@link section}) as its `[2D_REFINEMENT]`.
 *
 * A forest owns a native handle: call {@link destroy} (or use `using`) when
 * done. A finalizer frees forgotten handles, but its timing is up to the
 * garbage collector.
 */
export class RefinementForest {
  private readonly _raw: RawApi;
  private _handle: number;

  /**
   * @param triangles Counterclockwise vertex ids, three per base triangle.
   * @throws {@link BadParamError} when a vertex id is out of range, a triangle
   *         repeats a vertex or more than two triangles share an edge.
   */
  constructor(
    private readonly _mod: OpenSwmmWasmModule,
    x: ArrayLike<number>,
    y: ArrayLike<number>,
    z: ArrayLike<number>,
    triangles: IntRows,
  ) {
    const raw = (this._raw = rawOf(_mod));
    const n = x.length;
    if (y.length !== n || z.length !== n)
      throw new BadParamError("x, y and z must have one entry per vertex");
    const tri = intRows(triangles, 3, "triangles");
    this._handle = scratch(_mod, 24 * n + 4 * tri.length, (p) => {
      [x, y, z].forEach((axis, k) =>
        _mod.HEAPF64.set(Float64Array.from(axis), (p + 8 * n * k) >> 3),
      );
      const t = p + 24 * n;
      _mod.HEAP32.set(tri, t >> 2);
      return raw.swmm_2d_forest_create(n, p, p + 8 * n, p + 16 * n, tri.length / 3, t);
    });
    if (!this._handle) throw new BadParamError(raw.swmm_2d_forest_last_error());
    freeForest.register(this, { raw, handle: this._handle }, this);
  }

  private get _h(): number {
    if (!this._handle) throw new StaleObjectError("RefinementForest is closed");
    return this._handle;
  }

  /** Free the native handle; repeated calls are harmless. */
  destroy(): void {
    if (!this._handle) return;
    freeForest.unregister(this);
    this._raw.swmm_2d_forest_destroy(this._handle);
    this._handle = 0;
  }

  [Symbol.dispose](): void {
    this.destroy();
  }

  private _ints(n: number, call: (p: number) => number): Int32Array {
    return scratch(this._mod, 4 * n, (p) => {
      raiseForCode(call(p));
      return new Int32Array(this._mod.HEAP32.buffer, p, n).slice();
    });
  }

  private _columns(n: number, call: (x: number, y: number, z: number) => number): Float64Array[] {
    return scratch(this._mod, 24 * n, (p) => {
      raiseForCode(call(p, p + 8 * n, p + 16 * n));
      return [0, 1, 2].map((k) =>
        new Float64Array(this._mod.HEAPF64.buffer, p + 8 * n * k, n).slice(),
      );
    });
  }

  /** Base vertices plus the midpoints made so far. */
  get vertexCount(): number {
    return withInt(this._mod, (p) => this._raw.swmm_2d_forest_counts(this._h, p, 0, 0));
  }

  /** Tree nodes: base triangles plus four per split. */
  get nodeCount(): number {
    return withInt(this._mod, (p) => this._raw.swmm_2d_forest_counts(this._h, 0, p, 0));
  }

  /** Red leaves: the cells before green closure. */
  get leafCount(): number {
    return withInt(this._mod, (p) => this._raw.swmm_2d_forest_counts(this._h, 0, 0, p));
  }

  /** The red leaves' node ids in leaf order: base order, then depth first. */
  leaves(): Int32Array {
    const n = this.leafCount;
    return this._ints(n, (p) => this._raw.swmm_2d_forest_leaves(this._h, p, n));
  }

  /** One node's vertex ids, level and leaf flag. */
  node(node: number): ForestNode {
    const [v1, v2, v3, level, leaf] = this._ints(5, (p) =>
      this._raw.swmm_2d_forest_node(this._h, node, p, p + 4, p + 8, p + 12, p + 16),
    );
    return { v1, v2, v3, level, isLeaf: leaf !== 0 };
  }

  /**
   * Split the listed leaves red, with the balance and closure splits that
   * follow. New midpoints start at the mean elevation of their edge's ends.
   * Ids that are not leaves are ignored.
   * @returns The number of red splits made.
   */
  refine(nodes: ArrayLike<number>): number {
    const ids = Int32Array.from(nodes);
    return scratch(this._mod, 4 * ids.length + 4, (p) => {
      this._mod.HEAP32.set(ids, (p >> 2) + 1);
      raiseForCode(this._raw.swmm_2d_forest_refine(this._h, p + 4, ids.length, p));
      return this._mod.HEAP32[p >> 2];
    });
  }

  /** `[x, y, z]` of one vertex. */
  vertex(vertex: number): [x: number, y: number, z: number] {
    const [x, y, z] = this._columns(1, (px, py, pz) =>
      this._raw.swmm_2d_forest_vertex_get_xyz(this._h, vertex, px, py, pz),
    );
    return [x[0], y[0], z[0]];
  }

  /** `[x, y, z]` columns over every vertex, base vertices first. */
  vertices(): [x: Float64Array, y: Float64Array, z: Float64Array] {
    const n = this.vertexCount;
    return this._columns(n, (x, y, z) =>
      this._raw.swmm_2d_forest_vertices(this._h, x, y, z, n),
    ) as [Float64Array, Float64Array, Float64Array];
  }

  /** Set one vertex's elevation, such as a terrain sample at a new midpoint. */
  setVertexZ(vertex: number, z: number): void {
    raiseForCode(this._raw.swmm_2d_forest_set_vertex_z(this._h, vertex, z));
  }

  /** Set the elevations of several vertices at once. */
  setVertexZBulk(vertices: ArrayLike<number>, z: ArrayLike<number>): void {
    const n = vertices.length;
    if (z.length !== n) throw new BadParamError("vertices and z must have the same length");
    scratch(this._mod, 12 * n, (p) => {
      this._mod.HEAPF64.set(Float64Array.from(z), p >> 3);
      this._mod.HEAP32.set(Int32Array.from(vertices), (p + 8 * n) >> 2);
      raiseForCode(this._raw.swmm_2d_forest_set_vertex_z_bulk(this._h, p + 8 * n, p, n));
    });
  }

  /**
   * The terrain a node hides: the largest distance from the plane through its
   * corners to a midpoint inside it. 0 for a node never split.
   */
  terrainError(node: number): number {
    return withDouble(this._mod, (p) => this._raw.swmm_2d_forest_terrain_error(this._h, node, p));
  }

  /** The conforming closure: the mesh to write. */
  closure(): ForestClosure {
    const [nv, nc] = this._ints(2, (p) =>
      this._raw.swmm_2d_forest_closure_counts(this._h, p, p + 4),
    );
    const [x, y, z] = this._columns(nv, (px, py, pz) =>
      this._raw.swmm_2d_forest_closure_vertices(this._h, px, py, pz, nv),
    );
    const cells = this._ints(6 * nc, (p) =>
      this._raw.swmm_2d_forest_closure_cells(this._h, p, p + 12 * nc, p + 16 * nc, p + 20 * nc, nc),
    );
    return {
      x,
      y,
      z,
      triangles: { shape: [nc, 3], data: cells.slice(0, 3 * nc) },
      node: cells.slice(3 * nc, 4 * nc),
      level: cells.slice(4 * nc, 5 * nc),
      green: cells.slice(5 * nc),
    };
  }

  /**
   * The `[2D_REFINEMENT]` rows that re-create the tree, numbered as the
   * closure is: base `[n, 3]` and split `[m, 4]`, the form
   * {@link Surface2D.setRefinement} takes.
   */
  rows(): [base: NDArray<Int32Array>, split: NDArray<Int32Array>] {
    return readRefinementRows(
      this._mod,
      (nb, ns) => this._raw.swmm_2d_forest_rows_counts(this._h, nb, ns),
      (base, nb, split, ns) => this._raw.swmm_2d_forest_rows(this._h, base, nb, split, ns),
    );
  }

  /** The `[2D_REFINEMENT]` section as text, ready to append to an .inp or .2dm. */
  section(): string {
    const size = withInt(this._mod, (p) => this._raw.swmm_2d_forest_section(this._h, 0, 0, p));
    return scratch(this._mod, size, (p) => {
      raiseForCode(this._raw.swmm_2d_forest_section(this._h, p, size, 0));
      return this._mod.UTF8ToString(p, size);
    });
  }
}
