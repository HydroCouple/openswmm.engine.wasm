/**
 * @file Surface2D.ts
 * @brief 2D surface routing for the OpenSWMM WASM bindings.
 *
 * @details Mirrors the Python `_2d.pyi` specification: {@link Surface2D} is
 * `solver.surface2d` (Python `Solver.surface2d`) and
 * {@link Infiltration2D} is `solver.surface2d.infiltration`. Method names are
 * the Python names in camelCase (`get_depths()` → `getDepths()`).
 *
 * The 2D module solves the depth-averaged shallow-water equations on an
 * unstructured triangle/quad mesh with the explicit local-inertial marcher,
 * coupled two-way to the 1D network. It is active once the model has a mesh
 * and {@link Solver.initialize} has run; before that, solver reads throw
 * {@link LifecycleError}.
 *
 * ### Units
 * The solver runs in SI whatever the model's flow units: depths and heads
 * are meters; rainfall, evaporation, net source and the per-cell 1D coupling
 * flux are rates in m/s (the coupling flux is per unit cell area); volumes are
 * m³ and the total exchange flow m³/s.
 *
 * ### Indexing
 * A "triangle index" is a cell index: triangles first, then quads. Per-cell
 * arrays have {@link Surface2D.nTriangles} entries; edge arrays have
 * `nTriangles * edgeStride` (stride 3 on an all-triangle mesh, 4 with quads).
 *
 * ### Results files
 * `[2D_OPTIONS] OUTPUT_FILE` writes CF/UGRID HDF5 to the module's file
 * system; read it with {@link Output2DReader} or `solver.openResults()`.
 *
 * @author   Caleb Buahin <caleb.buahin@gmail.com>
 * @copyright Copyright (c) 2026 Caleb Buahin. All rights reserved.
 * @license  Apache-2.0
 */

import {
  DomainSources,
  type BoundaryReceipt,
  type PerCell,
  type SourceOptions,
  type SourceReceipt,
  type SurfaceSpeciesLedger,
} from "./Coupling.js";
import type { Solver } from "./Solver.js";
import { MeshSnow } from "./Snow2D.js";
import { SurfaceQuality } from "./SurfaceQuality.js";
import {
  ForcingPersist,
  NodeCoupling2DType,
  SurfaceBoundaryType,
  SurfaceForcingMode,
  SurfaceInfilDest,
  SurfaceInfilMethod,
} from "./enums.js";
import { Groundwater } from "./Groundwater.js";
import { BadParamError, ElementNotFoundError, raiseForCode } from "./errors.js";
import { datetimeToOadate } from "./dates.js";
import type { NDArray } from "./ndarray.js";
import { intRows, type IntRows, readRefinementRows } from "./RefinementForest.js";
import { readStruct, withStructs } from "./structs.js";
import type { OpenSwmmWasmModule } from "./types.js";
import { STRUCTS, type RawApi } from "./raw.js";
import {
  checkedAlloc,
  guardedRaw,
  scratch,
  withCString,
  withCStrings,
  withDouble,
  withDoubleArray,
  withDoubleInput,
  withInt,
} from "./mem.js";

/** How a forced 2D value combines with the computed one, and how long it lasts. */
export interface SurfaceForcingOptions {
  /** `OVERRIDE` (default) replaces the computed value; `ADD` adds to it. */
  readonly mode?: SurfaceForcingMode;
  /** `RESET` (default) applies for one step; `PERSIST` until cleared. */
  readonly persist?: ForcingPersist;
}

/** One row of the per-triangle 1D coupling table. */
export interface TriangleCouplingRow {
  readonly triangle: number;
  /** Coupled node index. */
  readonly node: number;
  /** Discharge coefficient. */
  readonly cd: number;
  /** Opening area (m²). */
  readonly area: number;
}

/** Gage weights that distribute rainfall onto one cell. */
export interface RainfallWeights {
  /** Interpolation method code (`[2D_OPTIONS] RAINFALL_MODE`). */
  readonly method: number;
  readonly gages: Int32Array;
  readonly weights: Float64Array;
}

/** The cells around the mesh hole holding one outline ({@link Surface2D.holeCells}). */
export interface HoleCells2D {
  /** Equal for outlines in one hole; -1 in no hole, -2 for no usable shape. */
  readonly hole: number;
  /** Length of cell edges on the hole. */
  readonly perimeter: number;
  readonly cells: Int32Array;
  /** Share of the runoff per cell, summing to 1. */
  readonly fractions: Float64Array;
}

/** One `[2D_RAINFALL]` row: the gage and factor a region's cells take. */
export interface Rainfall2DRow {
  /** Rain gage index. */
  readonly gage: number;
  /** Multiplier on the gage's rainfall, `>= 0`. */
  readonly factor: number;
}

/** Time-invariant edge geometry, `[cell * edgeStride + localEdge]`. */
export interface EdgeGeometry {
  readonly length: Float64Array;
  /** Outward unit normal, x component. */
  readonly nx: Float64Array;
  /** Outward unit normal, y component. */
  readonly ny: Float64Array;
}

/** 2D volume balance (m³) since the start of the run. */
export interface MassBalance2D {
  readonly initStorage: number;
  readonly finalStorage: number;
  readonly rainfallIn: number;
  readonly coupling1dTo2dIn: number;
  readonly coupling2dTo1dOut: number;
  readonly outfallIn: number;
  readonly outfallOut: number;
  readonly boundaryIn: number;
  readonly boundaryOut: number;
  readonly evapOut: number;
  /** Continuity error as a fraction, `(in - out) / in` (the report prints it ×100). */
  readonly continuityError: number;
}

/** Cumulative marcher statistics (Python `run_stats`). */
export interface RunStats2D {
  /** Solver label chosen at initialize, e.g. `"cpu (explicit marcher)"`. */
  readonly backend: string;
  /** `LOCAL_INERTIAL`, `FULL_SWE` or `DIFFUSIVE_WAVE` (the code if unknown). */
  readonly momentum: string | number;
  readonly ltsTiers: number;
  readonly steps: number;
  readonly faceEvals: number;
  /** Last accepted internal step (s). */
  readonly lastStep: number;
  /** Active-cell fraction `[min, mean, max]`; `-1` when not sampled. */
  readonly activeFrac: readonly [number, number, number];
  readonly tierCells: readonly number[];
}

/** One 2D infiltration specification (Python `Infil2DRow`). */
export interface Infil2DRow {
  /** `null` = no infiltration model. */
  readonly method: SurfaceInfilMethod | null;
  /** Positional parameters in project units, as legacy `[INFILTRATION]`. */
  readonly params?: readonly number[];
  readonly dest?: SurfaceInfilDest;
}

/** A cell's effective infiltration row (Python `Infil2DCell`). */
export interface Infil2DCell {
  readonly row: Infil2DRow;
  /** `true` when the cell has its own row rather than its tag's default. */
  readonly isOverride: boolean;
}

const MOMENTUM = ["LOCAL_INERTIAL", "FULL_SWE", "DIFFUSIVE_WAVE"] as const;
const TAG_BYTES = 256;

// =============================================================================
// Surface2D
// =============================================================================

/**
 * Read/write interface to the 2D surface routing module (`solver.surface2d`).
 *
 * @example
 * ```ts
 * solver.open("/model.inp", "/model.rpt", "/model.out");
 * solver.initialize();
 * const mesh = solver.surface2d;
 * if (mesh.isActive) {
 *   solver.start();
 *   while (solver.step() > 0) {
 *     const depths = mesh.getDepths();   // Float64Array, meters
 *   }
 * }
 * ```
 */
export class Surface2D {
  private readonly raw: RawApi;
  private _infiltration?: Infiltration2D;
  readonly groundwater: Groundwater;

  /** @internal Obtain through {@link Solver.surface2d}. */
  constructor(
    private readonly mod: OpenSwmmWasmModule,
    private readonly handle: number,
    checkOwner: () => void = () => {},
    private readonly _owner?: Solver,
  ) {
    this.raw = guardedRaw(mod, checkOwner);
    this.groundwater = new Groundwater(mod, handle, checkOwner, _owner);
  }

  // ---- availability & editing ----------------------------------------------

  /** Whether the 2D solver is active (a mesh is present and initialize ran). */
  get isActive(): boolean {
    return withInt(this.mod, (p) => this.raw.swmm_2d_is_active(this.handle, p)) !== 0;
  }

  /** Re-open a mesh for editing between runs. */
  prepareForEdit(): void {
    raiseForCode(this.raw.swmm_2d_prepare_for_edit(this.handle));
  }

  // ---- mesh topology -------------------------------------------------------

  get nVertices(): number {
    return withInt(this.mod, (p) => this.raw.swmm_2d_vertex_count(this.handle, p));
  }
  /** Number of cells (triangles + quads); every per-cell array has this length. */
  get nTriangles(): number {
    return withInt(this.mod, (p) => this.raw.swmm_2d_triangle_count(this.handle, p));
  }
  /** Same value as {@link nTriangles}. */
  get nCells(): number {
    return withInt(this.mod, (p) => this.raw.swmm_2d_cell_count(this.handle, p));
  }
  get nQuads(): number {
    return withInt(this.mod, (p) => this.raw.swmm_2d_quad_count(this.handle, p));
  }
  /** Edge slots per cell in the bulk edge arrays: 3, or 4 once the mesh has a quad. */
  get edgeStride(): number {
    return withInt(this.mod, (p) => this.raw.swmm_2d_edge_stride(this.handle, p));
  }

  getCellVertexCount(idx: number): number {
    return withInt(this.mod, (p) => this.raw.swmm_2d_cell_vertex_count(this.handle, idx, p));
  }

  /** Vertex indices of a cell (3 for a triangle, 4 for a quad). */
  getCellVertices(idx: number): number[] {
    return this.cellInts(idx, (v, nv) =>
      this.raw.swmm_2d_cell_get_vertices(this.handle, idx, v, nv),
    );
  }

  /** Neighbor cell across each local edge (`-1` on the boundary). */
  getCellNeighbours(idx: number): number[] {
    return this.cellInts(idx, (n, nv) =>
      this.raw.swmm_2d_cell_get_neighbours(this.handle, idx, n, nv),
    );
  }

  /** The three vertices of a triangle (refuses quads; use {@link getCellVertices}). */
  getTriangleVertices(idx: number): [number, number, number] {
    return this.ints3((p) =>
      this.raw.swmm_2d_triangle_get_vertices(this.handle, idx, p, p + 4, p + 8),
    );
  }

  /** The three neighbors of a triangle (`-1` on the boundary). */
  getTriangleNeighbours(idx: number): [number, number, number] {
    return this.ints3((p) =>
      this.raw.swmm_2d_triangle_get_neighbours(this.handle, idx, p, p + 4, p + 8),
    );
  }

  // ---- mesh geometry -------------------------------------------------------

  /** Vertex coordinates (meters after initialize). */
  getVertexCoords(): { x: Float64Array; y: Float64Array; z: Float64Array } {
    const n = this.nVertices;
    if (n <= 0) return { x: new Float64Array(0), y: new Float64Array(0), z: new Float64Array(0) };
    return scratch(this.mod, 24 * n, (p) => {
      raiseForCode(this.raw.swmm_2d_vertex_get_xyz_bulk(this.handle, p, p + 8 * n, p + 16 * n));
      const all = new Float64Array(this.mod.HEAPF64.buffer, p, 3 * n).slice();
      return { x: all.subarray(0, n), y: all.subarray(n, 2 * n), z: all.subarray(2 * n) };
    });
  }

  getVertexXyz(idx: number): [number, number, number] {
    return this.doubles3((p) =>
      this.raw.swmm_2d_vertex_get_xyz(this.handle, idx, p, p + 8, p + 16),
    );
  }

  /** Set a vertex's ground elevation; derived cell geometry follows. */
  setVertexZ(idx: number, z: number): void {
    raiseForCode(this.raw.swmm_2d_set_vertex_z(this.handle, idx, z));
  }

  /** Set every vertex elevation at once (one value per vertex). */
  setVertexZBulk(z: ArrayLike<number>): void {
    const n = this.nVertices;
    if (z.length !== n) {
      throw new BadParamError(
        `setVertexZBulk expects one Z per vertex: got ${z.length}, mesh has ${n}`,
      );
    }
    withDoubleInput(this.mod, z, (p, count) =>
      this.raw.swmm_2d_set_vertex_z_bulk(this.handle, p, count),
    );
  }

  getTriangleArea(idx: number): number {
    return withDouble(this.mod, (p) => this.raw.swmm_2d_triangle_get_area(this.handle, idx, p));
  }

  getTriangleCentroid(idx: number): [number, number, number] {
    return this.doubles3((p) =>
      this.raw.swmm_2d_triangle_get_centroid(this.handle, idx, p, p + 8, p + 16),
    );
  }

  getTriangleMannings(idx: number): number {
    return withDouble(this.mod, (p) => this.raw.swmm_2d_triangle_get_mannings(this.handle, idx, p));
  }
  setTriangleMannings(idx: number, n: number): void {
    raiseForCode(this.raw.swmm_2d_set_triangle_mannings(this.handle, idx, n));
  }

  getTriangleInitDepth(idx: number): number {
    return withDouble(this.mod, (p) =>
      this.raw.swmm_2d_triangle_get_init_depth(this.handle, idx, p),
    );
  }
  setTriangleInitDepth(idx: number, depth: number): void {
    raiseForCode(this.raw.swmm_2d_set_triangle_init_depth(this.handle, idx, depth));
  }

  getTriangleInitVelocity(idx: number): [number, number] {
    return scratch(this.mod, 16, (p) => {
      raiseForCode(this.raw.swmm_2d_triangle_get_init_velocity(this.handle, idx, p, p + 8));
      return [this.mod.getValue(p, "double"), this.mod.getValue(p + 8, "double")];
    });
  }
  setTriangleInitVelocity(idx: number, u: number, v: number): void {
    raiseForCode(this.raw.swmm_2d_set_triangle_init_velocity(this.handle, idx, u, v));
  }

  getTriangleTag(idx: number): string {
    return withCString(this.mod, TAG_BYTES, (b, n) =>
      this.raw.swmm_2d_get_triangle_tag(this.handle, idx, b, n),
    );
  }
  setTriangleTag(idx: number, tag: string): void {
    raiseForCode(this.raw.swmm_2d_set_triangle_tag(this.handle, idx, tag));
  }

  getVertexTag(idx: number): string {
    return withCString(this.mod, TAG_BYTES, (b, n) =>
      this.raw.swmm_2d_get_vertex_tag(this.handle, idx, b, n),
    );
  }
  setVertexTag(idx: number, tag: string): void {
    raiseForCode(this.raw.swmm_2d_set_vertex_tag(this.handle, idx, tag));
  }

  // ---- 1D coupling ---------------------------------------------------------

  get vertexCouplingCount(): number {
    return withInt(this.mod, (p) => this.raw.swmm_2d_vertex_coupling_count(this.handle, p));
  }
  get triangleCouplingCount(): number {
    return withInt(this.mod, (p) => this.raw.swmm_2d_triangle_coupling_count(this.handle, p));
  }

  /** Node index coupled to a vertex, or `-1`. */
  getVertexCoupledNode(vertexIdx: number): number {
    return withInt(this.mod, (p) =>
      this.raw.swmm_2d_vertex_get_coupled_node(this.handle, vertexIdx, p),
    );
  }
  setVertexCoupledNode(vertexIdx: number, nodeName: string): void {
    raiseForCode(this.raw.swmm_2d_set_vertex_coupled_node(this.handle, vertexIdx, nodeName));
  }

  getVertexCouplingCd(vertexIdx: number): number {
    return withDouble(this.mod, (p) =>
      this.raw.swmm_2d_get_vertex_coupling_cd(this.handle, vertexIdx, p),
    );
  }
  setVertexCouplingCd(vertexIdx: number, cd: number): void {
    raiseForCode(this.raw.swmm_2d_set_vertex_coupling_cd(this.handle, vertexIdx, cd));
  }

  getVertexCouplingArea(vertexIdx: number): number {
    return withDouble(this.mod, (p) =>
      this.raw.swmm_2d_get_vertex_coupling_area(this.handle, vertexIdx, p),
    );
  }
  setVertexCouplingArea(vertexIdx: number, area: number): void {
    raiseForCode(this.raw.swmm_2d_set_vertex_coupling_area(this.handle, vertexIdx, area));
  }

  /** Node index coupled to a triangle, or `-1`. */
  getTriangleCoupledNode(triIdx: number): number {
    return withInt(this.mod, (p) =>
      this.raw.swmm_2d_triangle_get_coupled_node(this.handle, triIdx, p),
    );
  }
  private subcatchIndex(subcatch: number | string): number {
    if (typeof subcatch === "number") return subcatch;
    const i = this.raw.swmm_subcatch_index(this.handle, subcatch);
    if (i < 0) throw new ElementNotFoundError(subcatch);
    return i;
  }

  /**
   * Send a subcatchment's runoff straight to mesh cells (`[2D_SUBCATCHMENT_CELL_MAP]`),
   * replacing its outlet. Built for roofs: a building is a hole in the mesh and its
   * roof drains to the cells around the hole.
   * @param subcatch  Index or ID.
   * @param cells     Receiving cells; `null` for the automatic row: the cells around the hole
   *                  that holds the subcatchment's polygon, shared by edge length and found
   *                  when the solver initializes.
   * @param fractions Share per cell, summing to 1; `null` shares equally.
   */
  setSubcatchCells(
    subcatch: number | string,
    cells: ArrayLike<number> | null = null,
    fractions: ArrayLike<number> | null = null,
  ): void {
    const index = this.subcatchIndex(subcatch);
    if (cells === null) {
      if (fractions !== null) throw new BadParamError("fractions need cells");
      raiseForCode(this.raw.swmm_2d_subcatch_cells_set(this.handle, index, 0, 0, 0));
      return;
    }
    const n = cells.length;
    if (n === 0) throw new BadParamError("cells is empty; pass null for the automatic row");
    if (fractions !== null && fractions.length !== n)
      throw new BadParamError(`${n} cells but ${fractions.length} fractions`);
    scratch(this.mod, 12 * n, (p) => {
      if (fractions !== null) this.mod.HEAPF64.set(Array.from(fractions), p >> 3);
      this.mod.HEAP32.set(Array.from(cells), (p >> 2) + 2 * n);
      raiseForCode(
        this.raw.swmm_2d_subcatch_cells_set(
          this.handle,
          index,
          n,
          p + 8 * n,
          fractions === null ? 0 : p,
        ),
      );
    });
  }

  /** Stop a subcatchment delivering to cells; it is left with no outlet. */
  clearSubcatchCells(subcatch: number | string): void {
    raiseForCode(this.raw.swmm_2d_subcatch_cells_clear(this.handle, this.subcatchIndex(subcatch)));
  }

  /**
   * How a subcatchment delivers to mesh cells: `null` when it does not, `[]` for the automatic
   * row, else `[cell, fraction]` pairs in file order.
   */
  getSubcatchCells(subcatch: number | string): [number, number][] | null {
    const index = this.subcatchIndex(subcatch);
    const n = withInt(this.mod, (p) =>
      this.raw.swmm_2d_subcatch_cells_count(this.handle, index, p),
    );
    if (n < 0) return null;
    if (n === 0) return [];
    return scratch(this.mod, 12 * n, (p) => {
      raiseForCode(this.raw.swmm_2d_subcatch_cells_get(this.handle, index, p + 8 * n, p, n));
      return Array.from({ length: n }, (_, i): [number, number] => [
        this.mod.HEAP32[(p >> 2) + 2 * n + i],
        this.mod.HEAPF64[(p >> 3) + i],
      ]);
    });
  }

  /**
   * Every subcatchment's cell rows in one call, in file order: `[subcatchment, cell, fraction]`.
   * The cell is `null` for an automatic row and -2 for a tag that resolved to no cell.
   */
  subcatchCellRows(): [number, number | null, number][] {
    const n = withInt(this.mod, (p) =>
      this.raw.swmm_2d_subcatch_cells_rows(this.handle, 0, 0, 0, 0, p),
    );
    if (n === 0) return [];
    return scratch(this.mod, 16 * n + 4, (p) => {
      const subs = p + 8 * n;
      const cells = subs + 4 * n;
      raiseForCode(
        this.raw.swmm_2d_subcatch_cells_rows(this.handle, subs, cells, p, n, cells + 4 * n),
      );
      return Array.from({ length: n }, (_, i): [number, number | null, number] => {
        const cell = this.mod.HEAP32[(cells >> 2) + i];
        return [
          this.mod.HEAP32[(subs >> 2) + i],
          cell === -1 ? null : cell,
          this.mod.HEAPF64[(p >> 3) + i],
        ];
      });
    });
  }

  /**
   * The cells an automatic row would give each outline, on any mesh. Uses the run's own search
   * and needs no model.
   * @param cells    Four vertex indices per cell, flat; -1 in the fourth for a triangle.
   * @param outlines One flat `[x0, y0, x1, y1, …]` ring per outline.
   */
  holeCells(
    x: ArrayLike<number>,
    y: ArrayLike<number>,
    cells: ArrayLike<number>,
    outlines: readonly ArrayLike<number>[],
  ): HoleCells2D[] {
    const nv = x.length;
    const nc = cells.length / 4;
    const n = outlines.length;
    if (y.length !== nv) throw new BadParamError("x and y differ in length");
    if (!Number.isInteger(nc)) throw new BadParamError("cells needs four vertices per cell");
    if (nv === 0 || nc === 0) throw new BadParamError("the mesh is empty");
    const ptr = [0];
    const ringX: number[] = [];
    const ringY: number[] = [];
    for (const ring of outlines) {
      if (ring.length % 2) throw new BadParamError("an outline needs x, y pairs");
      for (let i = 0; i < ring.length; i += 2) {
        ringX.push(ring[i]);
        ringY.push(ring[i + 1]);
      }
      ptr.push(ringX.length);
    }
    const nr = ringX.length;
    // Doubles first, so every pointer stays aligned.
    const doubles = 2 * nv + 2 * nr + n;
    return scratch(this.mod, 8 * doubles + 4 * (4 * nc + 3 * n + 2), (p) => {
      const vy = p + 8 * nv;
      const rx = vy + 8 * nv;
      const ry = rx + 8 * nr;
      const perimeter = ry + 8 * nr;
      const verts = p + 8 * doubles;
      const ringPtr = verts + 16 * nc;
      const hole = ringPtr + 4 * (n + 1);
      const roofPtr = hole + 4 * n;
      const { HEAP32, HEAPF64 } = this.mod;
      HEAPF64.set(Array.from(x), p >> 3);
      HEAPF64.set(Array.from(y), vy >> 3);
      HEAPF64.set(ringX, rx >> 3);
      HEAPF64.set(ringY, ry >> 3);
      HEAP32.set(Array.from(cells), verts >> 2);
      HEAP32.set(ptr, ringPtr >> 2);
      const find = (out: number, shares: number, capacity: number): void =>
        raiseForCode(
          this.raw.swmm_2d_hole_cells(
            nv,
            p,
            vy,
            nc,
            verts,
            n,
            ringPtr,
            rx,
            ry,
            hole,
            perimeter,
            roofPtr,
            out,
            shares,
            capacity,
          ),
        );
      find(0, 0, 0);
      const total = this.mod.HEAP32[(roofPtr >> 2) + n];
      return scratch(this.mod, 12 * total, (q) => {
        if (total > 0) find(q + 8 * total, q, total);
        const ints = this.mod.HEAP32;
        const reals = this.mod.HEAPF64;
        return outlines.map((_, i) => {
          const from = ints[(roofPtr >> 2) + i];
          const to = ints[(roofPtr >> 2) + i + 1];
          const first = (q >> 2) + 2 * total;
          return {
            hole: ints[(hole >> 2) + i],
            perimeter: reals[(perimeter >> 3) + i],
            cells: ints.slice(first + from, first + to),
            fractions: reals.slice((q >> 3) + from, (q >> 3) + to),
          };
        });
      });
    });
  }

  addTriangleCoupling(triIdx: number, nodeName: string, cd: number, area: number): void {
    raiseForCode(this.raw.swmm_2d_add_triangle_coupling(this.handle, triIdx, nodeName, cd, area));
  }
  clearTriangleCouplings(): void {
    raiseForCode(this.raw.swmm_2d_clear_triangle_couplings(this.handle));
  }
  get triangleCouplingRows(): number {
    return withInt(this.mod, (p) => this.raw.swmm_2d_triangle_coupling_rows(this.handle, p));
  }
  getTriangleCouplingRow(rowIdx: number): TriangleCouplingRow {
    return scratch(this.mod, 24, (p) => {
      raiseForCode(
        this.raw.swmm_2d_get_triangle_coupling_row(this.handle, rowIdx, p, p + 4, p + 8, p + 16),
      );
      return {
        triangle: this.mod.getValue(p, "i32"),
        node: this.mod.getValue(p + 4, "i32"),
        cd: this.mod.getValue(p + 8, "double"),
        area: this.mod.getValue(p + 16, "double"),
      };
    });
  }

  // ---- state: per-cell arrays (copies) ---------------------------------------

  /** Water depth per cell (m). */
  getDepths(): Float64Array {
    return this.cellArray((p) => this.raw.swmm_2d_get_depths_bulk(this.handle, p));
  }
  /** Water-surface elevation per cell (m). */
  getHeads(): Float64Array {
    return this.cellArray((p) => this.raw.swmm_2d_get_heads_bulk(this.handle, p));
  }
  /** Physical Cartesian X/Y velocities in m/s; owned arrays. Dry cells are zero;
   * paired NaNs preserve the engine's indeterminate wet-cell diagnostic. */
  getVelocities(): [Float64Array, Float64Array] {
    const n = this.nCells;
    return scratch(this.mod, 16 * n, (p) => {
      raiseForCode(this.raw.swmm_2d_get_velocities_bulk(this.handle, p, p + 8 * n));
      return [
        new Float64Array(this.mod.HEAPF64.buffer, p, n).slice(),
        new Float64Array(this.mod.HEAPF64.buffer, p + 8 * n, n).slice(),
      ];
    });
  }
  /** 1D coupling flux per cell (m/s per unit cell area, positive into the surface). */
  getCouplingFluxes(): Float64Array {
    return this.cellArray((p) => this.raw.swmm_2d_get_coupling_fluxes_bulk(this.handle, p));
  }
  /** Rainfall rate per cell (m/s). */
  getRainfallBulk(): Float64Array {
    return this.cellArray((p) => this.raw.swmm_2d_get_rainfall_bulk(this.handle, p));
  }
  /** Cumulative rainfall volume per cell (m³). */
  getRainVolumeBulk(): Float64Array {
    return this.cellArray((p) => this.raw.swmm_2d_get_rain_volume_bulk(this.handle, p));
  }
  /** Cumulative 1D-exchange volume per cell (m³). */
  getCouplingVolumeBulk(): Float64Array {
    return this.cellArray((p) => this.raw.swmm_2d_get_coupling_volume_bulk(this.handle, p));
  }
  /** Maximum depth reached per cell (m). */
  getStatMaxDepths(): Float64Array {
    return this.cellArray((p) => this.raw.swmm_2d_get_stat_max_depths(this.handle, p));
  }
  /** Maximum velocity magnitude per cell (m/s). */
  getStatMaxVelocities(): Float64Array {
    return this.cellArray((p) => this.raw.swmm_2d_get_stat_max_velocities(this.handle, p));
  }
  /** Maximum per-cell continuity error. */
  getStatMaxContinuityErr(): Float64Array {
    return this.cellArray((p) => this.raw.swmm_2d_get_stat_max_continuity_err(this.handle, p));
  }

  // ---- state: edge and vertex arrays -----------------------------------------

  /** Depth-integrated normal flux per edge slot (m²/s, positive leaving the cell). */
  getEdgeFluxBulk(): Float64Array {
    return this.edgeArray((p) => this.raw.swmm_2d_get_edge_flux_bulk(this.handle, p));
  }

  /** Edge length and outward unit normal per edge slot. */
  getEdgeGeometryBulk(): EdgeGeometry {
    const n = this.nTriangles * this.edgeStride;
    if (n <= 0)
      return { length: new Float64Array(0), nx: new Float64Array(0), ny: new Float64Array(0) };
    return scratch(this.mod, 24 * n, (p) => {
      raiseForCode(this.raw.swmm_2d_edge_get_geometry_bulk(this.handle, p, p + 8 * n, p + 16 * n));
      const all = new Float64Array(this.mod.HEAPF64.buffer, p, 3 * n).slice();
      return { length: all.subarray(0, n), nx: all.subarray(n, 2 * n), ny: all.subarray(2 * n) };
    });
  }

  /** Edge conveyance multipliers per edge slot (1 = unrestricted). */
  getEdgeConveyanceBulk(): Float64Array {
    return this.edgeArray((p) => this.raw.swmm_2d_get_edge_conveyance_bulk(this.handle, p));
  }

  /** Reconstructed water-surface elevation per vertex (m). */
  getVertexHeads(): Float64Array {
    return withDoubleArray(this.mod, this.nVertices, (p) =>
      this.raw.swmm_2d_vertex_get_heads_bulk(this.handle, p),
    );
  }

  /** Depth per vertex for rendering (m). */
  getVertexRenderDepths(): Float64Array {
    return withDoubleArray(this.mod, this.nVertices, (p) =>
      this.raw.swmm_2d_vertex_get_render_depths_bulk(this.handle, p),
    );
  }

  // ---- state: single values --------------------------------------------------

  getDepth(idx: number): number {
    return withDouble(this.mod, (p) => this.raw.swmm_2d_get_depth(this.handle, idx, p));
  }
  getHead(idx: number): number {
    return withDouble(this.mod, (p) => this.raw.swmm_2d_get_head(this.handle, idx, p));
  }
  getRainfall(idx: number): number {
    return withDouble(this.mod, (p) => this.raw.swmm_2d_get_rainfall(this.handle, idx, p));
  }
  /** Net source/sink rate (m/s). */
  getNetSource(idx: number): number {
    return withDouble(this.mod, (p) => this.raw.swmm_2d_get_net_source(this.handle, idx, p));
  }
  getCouplingFlux(idx: number): number {
    return withDouble(this.mod, (p) => this.raw.swmm_2d_get_coupling_flux(this.handle, idx, p));
  }
  getVertexHead(idx: number): number {
    return withDouble(this.mod, (p) => this.raw.swmm_2d_vertex_get_head(this.handle, idx, p));
  }

  /** Gages and weights that distribute rainfall onto `cell`. */
  rainfallWeights(cell: number): RainfallWeights {
    return scratch(this.mod, 8, (hdr) => {
      raiseForCode(this.raw.swmm_2d_get_rainfall_weights(this.handle, cell, hdr, 0, 0, 0, hdr + 4));
      const count = this.mod.getValue(hdr + 4, "i32");
      if (count <= 0) {
        return {
          method: this.mod.getValue(hdr, "i32"),
          gages: new Int32Array(0),
          weights: new Float64Array(0),
        };
      }
      // Doubles first: the block is 8-byte aligned, the ints after it need 4.
      return scratch(this.mod, 12 * count, (w) => {
        const g = w + 8 * count;
        raiseForCode(
          this.raw.swmm_2d_get_rainfall_weights(this.handle, cell, hdr, g, w, count, hdr + 4),
        );
        const n = Math.min(count, this.mod.getValue(hdr + 4, "i32"));
        return {
          method: this.mod.getValue(hdr, "i32"),
          gages: new Int32Array(this.mod.HEAP32.buffer, g, n).slice(),
          weights: new Float64Array(this.mod.HEAPF64.buffer, w, n).slice(),
        };
      });
    });
  }

  // ---- run summary ------------------------------------------------------------

  /** Largest cell depth right now (m). */
  get maxDepth(): number {
    return withDouble(this.mod, (p) => this.raw.swmm_2d_get_max_depth(this.handle, p));
  }
  /** Water volume on the surface (m³). */
  get totalVolume(): number {
    return withDouble(this.mod, (p) => this.raw.swmm_2d_get_total_volume(this.handle, p));
  }
  /** Sum of the 1D coupling flows (m³/s, positive from the surface into the 1D network). */
  get totalExchangeFlow(): number {
    return withDouble(this.mod, (p) => this.raw.swmm_2d_get_total_exchange_flow(this.handle, p));
  }
  /** Internal marcher steps taken in the last advance. */
  get solverSteps(): number {
    // `long` is 32-bit on wasm32; the count is never negative.
    return withInt(this.mod, (p) => this.raw.swmm_2d_get_solver_steps(this.handle, p)) >>> 0;
  }
  /** Last accepted internal step (s). */
  get solverLastStep(): number {
    return withDouble(this.mod, (p) => this.raw.swmm_2d_get_solver_last_step(this.handle, p));
  }
  /** Continuity error of the 2D volume balance as a fraction, `(in - out) / in`. */
  get continuityError(): number {
    return withDouble(this.mod, (p) => this.raw.swmm_2d_get_continuity_error(this.handle, p));
  }

  get runStats(): RunStats2D {
    const s = STRUCTS.SWMM_2DRunStats;
    const f = s.fields;
    return scratch(this.mod, s.size, (p) => {
      this.mod.HEAPU8.fill(0, p, p + s.size);
      raiseForCode(this.raw.swmm_2d_get_run_stats(this.handle, p));
      const i32 = (o: number) => this.mod.getValue(p + o, "i32");
      const f64 = (o: number) => this.mod.getValue(p + o, "double");
      const momentum = i32(f.momentum.offset);
      const nTiers = Math.max(0, Math.min(i32(f.n_tiers.offset), 8));
      return {
        backend: this.mod.UTF8ToString(p + f.backend.offset, 64),
        momentum: momentum >= 0 && momentum < MOMENTUM.length ? MOMENTUM[momentum] : momentum,
        ltsTiers: i32(f.lts_tiers.offset),
        steps: i32(f.steps.offset) >>> 0,
        faceEvals: i32(f.face_evals.offset) >>> 0,
        lastStep: f64(f.last_step.offset),
        activeFrac: [
          f64(f.active_frac_min.offset),
          f64(f.active_frac_mean.offset),
          f64(f.active_frac_max.offset),
        ],
        tierCells: Array.from({ length: nTiers }, (_, k) => i32(f.tier_cells.offset + 4 * k) >>> 0),
      };
    });
  }

  /** 2D volume balance (m³) and its continuity error (a fraction). */
  getMassBalance(): MassBalance2D {
    const v = scratch(this.mod, 80, (p) => {
      raiseForCode(
        this.raw.swmm_2d_get_mass_balance(
          this.handle,
          p,
          p + 8,
          p + 16,
          p + 24,
          p + 32,
          p + 40,
          p + 48,
          p + 56,
          p + 64,
          p + 72,
        ),
      );
      return Array.from({ length: 10 }, (_, k) => this.mod.getValue(p + 8 * k, "double"));
    });
    return {
      initStorage: v[0],
      finalStorage: v[1],
      rainfallIn: v[2],
      coupling1dTo2dIn: v[3],
      coupling2dTo1dOut: v[4],
      outfallIn: v[5],
      outfallOut: v[6],
      boundaryIn: v[7],
      boundaryOut: v[8],
      evapOut: v[9],
      continuityError: this.continuityError,
    };
  }

  // ---- runtime forcing --------------------------------------------------------

  /** Force the rainfall rate (m/s) on one cell. */
  forceRainfall(idx: number, value: number, opts: SurfaceForcingOptions = {}): void {
    const [mode, persist] = forcing(opts);
    raiseForCode(this.raw.swmm_2d_force_rainfall(this.handle, idx, value, mode, persist));
  }
  /** Force the same rainfall rate (m/s) on every cell. */
  forceRainfallUniform(value: number, opts: SurfaceForcingOptions = {}): void {
    const [mode, persist] = forcing(opts);
    raiseForCode(this.raw.swmm_2d_force_rainfall_uniform(this.handle, value, mode, persist));
  }
  /**
   * Force rainfall rates (m/s) in one call, which syncs a GPU backend once.
   * @param values One rate per cell, or one per entry of `idx`.
   * @param idx    The cells to force; `null` for every cell. Cells not listed
   *               keep what they had. A bad cell or rate changes nothing.
   */
  forceRainfallBulk(
    values: ArrayLike<number>,
    idx: ArrayLike<number> | null = null,
    opts: SurfaceForcingOptions = {},
  ): void {
    const [mode, persist] = forcing(opts);
    if (idx !== null && idx.length !== values.length)
      throw new BadParamError(`${idx.length} cells but ${values.length} rainfall rates`);
    const call = (cells: number) =>
      withDoubleInput(this.mod, values, (p, n) =>
        this.raw.swmm_2d_force_rainfall_bulk(this.handle, cells, p, n, mode, persist),
      );
    if (idx === null) {
      call(0);
      return;
    }
    scratch(this.mod, 4 * Math.max(idx.length, 1), (cells) => {
      this.mod.HEAP32.set(Array.from(idx), cells / 4);
      call(cells);
    });
  }
  /** Force an evaporation demand (m/s) on one cell; dry cells stop losing water. */
  forceEvap(idx: number, value: number, opts: SurfaceForcingOptions = {}): void {
    const [mode, persist] = forcing(opts);
    raiseForCode(this.raw.swmm_2d_force_evap(this.handle, idx, value, mode, persist));
  }
  forceEvapUniform(value: number, opts: SurfaceForcingOptions = {}): void {
    const [mode, persist] = forcing(opts);
    raiseForCode(this.raw.swmm_2d_force_evap_uniform(this.handle, value, mode, persist));
  }
  /** Force the 1D coupling flux of one cell (m/s per unit cell area, positive into the surface). */
  forceCouplingFlux(idx: number, value: number, opts: SurfaceForcingOptions = {}): void {
    const [mode, persist] = forcing(opts);
    raiseForCode(this.raw.swmm_2d_force_coupling_flux(this.handle, idx, value, mode, persist));
  }
  forceClearAll(): void {
    raiseForCode(this.raw.swmm_2d_force_clear_all(this.handle));
  }

  /** Depth below which a cell is treated as dry (m). */
  get dryDepth(): number {
    return withDouble(this.mod, (p) => this.raw.swmm_2d_get_dry_depth(this.handle, p));
  }
  set dryDepth(value: number) {
    raiseForCode(this.raw.swmm_2d_set_dry_depth(this.handle, value));
  }

  // ---- boundary conditions ------------------------------------------------------

  get boundaryEdgeCount(): number {
    return withInt(this.mod, (p) => this.raw.swmm_2d_boundary_edge_count(this.handle, p));
  }

  getEdgeBcType(triIdx: number, edge: number): SurfaceBoundaryType {
    return withInt(this.mod, (p) =>
      this.raw.swmm_2d_get_edge_bc_type(this.handle, triIdx, edge, p),
    );
  }
  setEdgeBcType(triIdx: number, edge: number, bcType: SurfaceBoundaryType): void {
    raiseForCode(this.raw.swmm_2d_set_edge_bc_type(this.handle, triIdx, edge, bcType));
  }

  /** Specified stage (m). */
  getEdgeBcHead(triIdx: number, edge: number): number {
    return withDouble(this.mod, (p) =>
      this.raw.swmm_2d_get_edge_bc_head(this.handle, triIdx, edge, p),
    );
  }
  setEdgeBcHead(triIdx: number, edge: number, head: number): void {
    raiseForCode(this.raw.swmm_2d_set_edge_bc_head(this.handle, triIdx, edge, head));
  }

  /** Normal-flow slope. */
  getEdgeBcSlope(triIdx: number, edge: number): number {
    return withDouble(this.mod, (p) =>
      this.raw.swmm_2d_get_edge_bc_slope(this.handle, triIdx, edge, p),
    );
  }
  setEdgeBcSlope(triIdx: number, edge: number, slope: number): void {
    raiseForCode(this.raw.swmm_2d_set_edge_bc_slope(this.handle, triIdx, edge, slope));
  }

  /** Specified flow (m³/s). */
  getEdgeBcFlow(triIdx: number, edge: number): number {
    return withDouble(this.mod, (p) =>
      this.raw.swmm_2d_get_edge_bc_flow(this.handle, triIdx, edge, p),
    );
  }
  setEdgeBcFlow(triIdx: number, edge: number, flow: number): void {
    raiseForCode(this.raw.swmm_2d_set_edge_bc_flow(this.handle, triIdx, edge, flow));
  }

  /** Cumulative volume through a boundary edge (m³, positive leaving). */
  getEdgeBcCumFlux(triIdx: number, edge: number): number {
    return withDouble(this.mod, (p) =>
      this.raw.swmm_2d_get_edge_bc_cum_flux(this.handle, triIdx, edge, p),
    );
  }

  getEdgeBcTseriesName(triIdx: number, edge: number): string {
    return withCString(this.mod, TAG_BYTES, (b, n) =>
      this.raw.swmm_2d_get_edge_bc_tseries_name(this.handle, triIdx, edge, b, n),
    );
  }
  setEdgeBcTseriesName(triIdx: number, edge: number, name: string): void {
    raiseForCode(this.raw.swmm_2d_set_edge_bc_tseries_name(this.handle, triIdx, edge, name));
  }

  getEdgeBcFlowTseriesName(triIdx: number, edge: number): string {
    return withCString(this.mod, TAG_BYTES, (b, n) =>
      this.raw.swmm_2d_get_edge_bc_flow_tseries_name(this.handle, triIdx, edge, b, n),
    );
  }
  setEdgeBcFlowTseriesName(triIdx: number, edge: number, name: string): void {
    raiseForCode(this.raw.swmm_2d_set_edge_bc_flow_tseries_name(this.handle, triIdx, edge, name));
  }

  getEdgeBcRatingCurveName(triIdx: number, edge: number): string {
    return withCString(this.mod, TAG_BYTES, (b, n) =>
      this.raw.swmm_2d_get_edge_bc_rating_curve_name(this.handle, triIdx, edge, b, n),
    );
  }
  setEdgeBcRatingCurveName(triIdx: number, edge: number, name: string): void {
    raiseForCode(this.raw.swmm_2d_set_edge_bc_rating_curve_name(this.handle, triIdx, edge, name));
  }

  // ---- edge conveyance ------------------------------------------------------------

  getEdgeConveyance(tri: number, edge: number): number {
    return withDouble(this.mod, (p) =>
      this.raw.swmm_2d_get_edge_conveyance(this.handle, tri, edge, p),
    );
  }
  setEdgeConveyance(tri: number, edge: number, conveyance: number): void {
    raiseForCode(this.raw.swmm_2d_set_edge_conveyance(this.handle, tri, edge, conveyance));
  }
  resetEdgeConveyance(): void {
    raiseForCode(this.raw.swmm_2d_reset_edge_conveyance(this.handle));
  }

  // ---- REPORT_2D_VARIABLES vocabulary -------------------------------------------

  /** Variable names accepted by `[2D_OPTIONS] REPORT_2D_VARIABLES`. */
  outputVariables(): string[] {
    const n = this.raw.swmm_2d_output_variable_count();
    return Array.from({ length: n }, (_, i) => this.raw.swmm_2d_output_variable_name(i));
  }

  /** Bit mask for a variable selection such as `"DEPTH HEAD"`; throws on an invalid one. */
  outputVariableMask(text: string): number {
    const mask = this.raw.swmm_2d_output_variable_mask(text) >>> 0;
    if (!mask) throw new BadParamError(`Invalid or empty 2D output variable selection: ${text}`);
    return mask;
  }

  /** The canonical selection text for a mask. */
  outputVariableText(mask: number): string {
    return this.raw.swmm_2d_output_variable_text(mask >>> 0) ?? "";
  }

  // ---- wave E: results file, owners, coupling, quality, edges ------------------------

  /**
   * Bind a fresh absolute HDF5 destination on an executable OPENED model.
   * Start creates it exclusively; an existing destination is refused.
   */
  setResultsFile(path: string): void {
    raiseForCode(this.raw.swmm_2d_set_results_file(this.handle, path));
  }

  /** Multiply mesh coordinates by this factor to obtain meters. */
  get geometryScaleToSi(): number {
    return withDouble(this.mod, (p) => this.raw.swmm_2d_geometry_scale_to_si(this.handle, p));
  }

  /** Prefer CPU for an unoverridden AUTO backend before initialization (not saved). */
  setAutoBackendCpu(enabled = true): void {
    raiseForCode(this.raw.swmm_2d_set_auto_backend_cpu(this.handle, enabled ? 1 : 0));
  }

  /** Authored SUBCATCH UNIFORM ownership records as zero-based subcatchment indices. */
  getSurfaceOwners(): Int32Array {
    const count = withInt(this.mod, (p) => this.raw.swmm_surface_owner_get(this.handle, 0, 0, p));
    return scratch(this.mod, 4 * Math.max(count, 1) + 4, (rows) => {
      const n = rows + 4 * Math.max(count, 1);
      raiseForCode(this.raw.swmm_surface_owner_get(this.handle, rows, count, n));
      return new Int32Array(this.mod.HEAPU8.buffer, rows, this.mod.HEAP32[n >> 2]).slice();
    });
  }

  /**
   * Review the stored (`null`) or proposed ownership without changing the
   * model: objects, shares, mesh weather area (m²), validity, the token for
   * {@link replaceSurfaceOwners} and diagnostics. Needs an editing state.
   */
  previewSurfaceOwners(rows: ArrayLike<number> | null = null): SurfaceOwnerPreview {
    const mod = this.mod;
    const h = this.handle;
    const proposed = rows === null ? null : ownerIndices(rows);
    const count = proposed === null ? -1 : proposed.length;
    const objSize = STRUCTS.SWMM_SurfaceOwnerObject.size;
    const shareSize = STRUCTS.SWMM_SurfaceOwnerShare.size;
    return scratch(mod, 4 * Math.max(count, 1) + 32 + 17 + 16384, (base) => {
      const rowsPtr = base;
      const counts = base + 4 * Math.max(count, 1); // on, sn, an, valid
      const token = counts + 16;
      const diag = token + 17;
      if (proposed) mod.HEAP32.set(proposed, rowsPtr >> 2);
      mod.HEAPU8.fill(0, counts, diag + 16384);
      const call = (
        objects: number,
        oc: number,
        shares: number,
        sc: number,
        areas: number,
        ac: number,
      ) =>
        this.raw.swmm_surface_owner_preview(
          h,
          count > 0 ? rowsPtr : 0,
          count,
          objects,
          oc,
          counts,
          shares,
          sc,
          counts + 4,
          areas,
          ac,
          counts + 8,
          counts + 12,
          token,
          17,
          diag,
          16384,
          0,
          0,
        );
      raiseForCode(call(0, 0, 0, 0, 0, 0));
      const [oc, sc, ac] = [0, 1, 2].map((i) => mod.HEAP32[(counts >> 2) + i]);
      const objects = checkedAlloc(mod, objSize * Math.max(oc, 1));
      const shares = checkedAlloc(mod, shareSize * Math.max(sc, 1));
      const areas = checkedAlloc(mod, 8 * Math.max(ac, 1));
      try {
        mod.HEAPU8.fill(0, objects, objects + objSize * Math.max(oc, 1));
        mod.HEAPU8.fill(0, shares, shares + shareSize * Math.max(sc, 1));
        raiseForCode(call(objects, oc, shares, sc, areas, ac));
        const [on, sn, an, valid] = [0, 1, 2, 3].map((i) => mod.HEAP32[(counts >> 2) + i]);
        const camel = (r: Record<string, unknown>) =>
          Object.fromEntries(
            Object.entries(r).map(([k, v]) => [
              k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()),
              v,
            ]),
          );
        return {
          objects: Array.from({ length: on }, (_, i) => {
            const r = readStruct(mod, "SWMM_SurfaceOwnerObject", objects + i * objSize);
            return {
              ...camel(r),
              reviewed: r.reviewed !== 0,
              lumped: r.lumped !== 0,
            } as SurfaceOwnerObject;
          }),
          shares: Array.from(
            { length: sn },
            (_, i) =>
              camel(
                readStruct(mod, "SWMM_SurfaceOwnerShare", shares + i * shareSize),
              ) as unknown as SurfaceOwnerShare,
          ),
          meshWeatherArea: new Float64Array(mod.HEAPU8.buffer, areas, an).slice(),
          valid: valid !== 0,
          token: mod.UTF8ToString(token, 17),
          diagnostics: mod.UTF8ToString(diag, 16384),
        };
      } finally {
        mod._free(objects);
        mod._free(shares);
        mod._free(areas);
      }
    });
  }

  /**
   * Replace the ownership records with the latest preview's token; `[]`
   * clears them. A stale token or invalid proposal changes nothing.
   */
  replaceSurfaceOwners(rows: ArrayLike<number>, expectedToken: string): void {
    if (expectedToken.includes("\0")) throw new RangeError("Ownership tokens cannot contain NUL");
    const proposed = ownerIndices(rows);
    const mod = this.mod;
    scratch(mod, 4 * Math.max(proposed.length, 1) + 16384, (base) => {
      const diag = base + 4 * Math.max(proposed.length, 1);
      mod.HEAP32.set(proposed, base >> 2);
      mod.HEAPU8[diag] = 0;
      const rc = this.raw.swmm_surface_owner_replace(
        this.handle,
        proposed.length ? base : 0,
        proposed.length,
        expectedToken,
        diag,
        16384,
      );
      const text = mod.UTF8ToString(diag, 16384);
      if (rc) raiseForCode(rc, text || undefined);
    });
  }

  /** Rainfall at a SWMM DateTime (or `Date`), in SI m/s, from the saved-report clock. */
  getReportRainfallBulk(reportDate: number | Date): Float64Array {
    const when = reportDate instanceof Date ? datetimeToOadate(reportDate) : reportDate;
    return this.cellArray((p) => this.raw.swmm_2d_get_report_rainfall_bulk(this.handle, when, p));
  }

  /** A cell's prescribed initial water-surface elevation (mesh units; NaN when none). */
  getTriangleInitHgl(idx: number): number {
    return withDouble(this.mod, (p) => this.raw.swmm_2d_triangle_get_init_hgl(this.handle, idx, p));
  }

  /** Prescribe a cell's initial water-surface elevation (NaN clears it); saved in `[2D_INITIAL_HGL]`. */
  setTriangleInitHgl(idx: number, hgl: number): void {
    raiseForCode(this.raw.swmm_2d_set_triangle_init_hgl(this.handle, idx, hgl));
  }

  /** @internal */
  private _couplingRecord(
    nodeIdx: number,
    couplingType: number,
    params: Readonly<Record<string, string | number>> | null,
    authored: boolean,
    validate: boolean,
  ): void {
    const rows = Object.entries(params ?? {}).map(([k, v]) => [String(k), String(v)] as const);
    if (rows.some(([k, v]) => k.includes("\0") || v.includes("\0"))) {
      throw new RangeError("Coupling parameters cannot contain null bytes");
    }
    const fn = validate
      ? this.raw.swmm_node_validate_2d_coupling
      : this.raw.swmm_node_replace_2d_coupling;
    withStructs(
      this.mod,
      "SWMM_NodeCoupling2DParam",
      rows.map(([key, value]) => ({ key, value })),
      (p) =>
        raiseForCode(
          fn(
            this.handle,
            nodeIdx,
            authored ? 1 : 0,
            couplingType,
            rows.length ? p : 0,
            rows.length,
          ),
        ),
    );
  }

  /** Validate a complete node coupling row without changing anything (before initialization). */
  validateNodeCoupling(
    nodeIdx: number,
    couplingType: NodeCoupling2DType | number,
    params: Readonly<Record<string, string | number>> | null = null,
    { authored = true }: { authored?: boolean } = {},
  ): void {
    this._couplingRecord(nodeIdx, couplingType, params, authored, true);
  }

  /** Replace a node coupling row atomically; parameters in authored project units. */
  replaceNodeCoupling(
    nodeIdx: number,
    couplingType: NodeCoupling2DType | number,
    params: Readonly<Record<string, string | number>> | null = null,
    { authored = true }: { authored?: boolean } = {},
  ): void {
    this._couplingRecord(nodeIdx, couplingType, params, authored, false);
  }

  /** A node's effective coupling type and whether it has a `[2D_NODE_COUPLING]` row. */
  getNodeCouplingType(nodeIdx: number): [NodeCoupling2DType, boolean] {
    return scratch(this.mod, 8, (p) => {
      this.mod.HEAP32.fill(0, p >> 2, (p >> 2) + 2);
      raiseForCode(this.raw.swmm_node_get_2d_coupling_type(this.handle, nodeIdx, p, p + 4));
      return [this.mod.HEAP32[p >> 2] as NodeCoupling2DType, this.mod.HEAP32[(p + 4) >> 2] !== 0];
    });
  }

  /** A node's class default coupling type. */
  getNodeCouplingDefaultType(nodeIdx: number): NodeCoupling2DType {
    return withInt(this.mod, (p) =>
      this.raw.swmm_node_get_2d_coupling_default_type(this.handle, nodeIdx, p),
    );
  }

  /** Author a node's coupling type (parameters that do not apply are dropped). */
  setNodeCouplingType(nodeIdx: number, couplingType: NodeCoupling2DType | number): void {
    raiseForCode(this.raw.swmm_node_set_2d_coupling_type(this.handle, nodeIdx, couplingType));
  }

  /** Remove a node's `[2D_NODE_COUPLING]` row (back to the class default). */
  resetNodeCoupling(nodeIdx: number): void {
    raiseForCode(this.raw.swmm_node_reset_2d_coupling(this.handle, nodeIdx));
  }

  /** An authored coupling parameter as its section token (`D`, `CREST`, `LAW`, ...). */
  getNodeCouplingParam(nodeIdx: number, key: string): string {
    return scratch(this.mod, 128, (buf) => {
      this.mod.HEAPU8[buf] = 0;
      raiseForCode(this.raw.swmm_node_get_2d_coupling_param(this.handle, nodeIdx, key, buf, 128));
      return this.mod.UTF8ToString(buf, 128);
    });
  }

  /** Author a coupling parameter from its token; `null` or `""` clears it. */
  setNodeCouplingParam(nodeIdx: number, key: string, value: string | number | null): void {
    raiseForCode(
      this.raw.swmm_node_set_2d_coupling_param(
        this.handle,
        nodeIdx,
        key,
        value === null ? "" : String(value),
      ),
    );
  }

  /**
   * A node's sealed-lid state during a run, as `[state, timeBlown, remaining]`: state 0 no
   * sealed lid, 1 sealed, 2 blown out; seconds blown out so far; seconds until a blown-out lid
   * is capped again (-1 never, 0 in any other state). A 2D-coupled node with SurDepth > 0
   * starts sealed; when its head reaches rim + SurDepth the lid blows out for its
   * BLOWOUT_DURATION. Throws while the surface router is not active or for an invalid index.
   */
  getNodeLidState(nodeIdx: number): [number, number, number] {
    return scratch(this.mod, 24, (p) => {
      this.mod.setValue(p, 0, "i32");
      this.mod.setValue(p + 8, 0, "double");
      this.mod.setValue(p + 16, 0, "double");
      raiseForCode(this.raw.swmm_node_get_2d_lid_state(this.handle, nodeIdx, p, p + 8, p + 16));
      return [
        this.mod.getValue(p, "i32"),
        this.mod.getValue(p + 8, "double"),
        this.mod.getValue(p + 16, "double"),
      ];
    });
  }

  /** The sealed-lid state code of every node (see {@link getNodeLidState}). */
  getNodeLidStates(): Int32Array {
    const n = this.raw.swmm_node_count(this.handle);
    const count = Math.max(n, 1);
    return scratch(this.mod, 4 * count, (p) => {
      raiseForCode(this.raw.swmm_node_get_2d_lid_states_bulk(this.handle, p, count));
      return new Int32Array(this.mod.HEAP32.buffer, p, n).slice();
    });
  }

  /**
   * Per node, the 1D-to-2D spill volume (m³) the per-step pond budget has
   * withheld so far; 0 for a node that is not coupled.
   */
  getNodeSpillWithheldBulk(): Float64Array {
    const n = this.raw.swmm_node_count(this.handle);
    return scratch(this.mod, 8 * n, (p) => {
      raiseForCode(this.raw.swmm_2d_get_node_spill_withheld_bulk(this.handle, p));
      return new Float64Array(this.mod.HEAPF64.buffer, p, n).slice();
    });
  }

  /**
   * The mesh's `[2D_REFINEMENT]` rows: base `[n, 3]` (vertex ids of each base
   * triangle) and split `[m, 4]` (node, M12, M23, M31). Both are empty when
   * the mesh carries no tree.
   */
  refinementRows(): [base: NDArray<Int32Array>, split: NDArray<Int32Array>] {
    return readRefinementRows(
      this.mod,
      (nb, ns) => this.raw.swmm_2d_refinement_count(this.handle, nb, ns),
      (base, nb, split, ns) => this.raw.swmm_2d_refinement_get(this.handle, base, nb, split, ns),
    );
  }

  /**
   * Replace the `[2D_REFINEMENT]` rows (see {@link RefinementForest.rows}). An
   * empty `base` clears the tree. The rows are checked against the cells at
   * initialize; {@link refinementCheck} does it now.
   */
  setRefinement(base: IntRows, split: IntRows): void {
    const b = intRows(base, 3, "base");
    const s = intRows(split, 4, "split");
    scratch(this.mod, 4 * (b.length + s.length), (p) => {
      const at = p + 4 * b.length;
      this.mod.HEAP32.set(b, p >> 2);
      this.mod.HEAP32.set(s, at >> 2);
      raiseForCode(this.raw.swmm_2d_refinement_set(this.handle, p, b.length / 3, at, s.length / 4));
    });
  }

  /**
   * Attach the rows and compare their closure to the cells, as initialize does.
   * @returns `[valid, why]`; `why` is empty when valid and names the first
   *          difference otherwise, also when the mesh carries no rows.
   */
  refinementCheck(): [valid: boolean, why: string] {
    return scratch(this.mod, 4, (valid) => {
      const why = withCString(this.mod, 512, (buf, len) =>
        this.raw.swmm_2d_refinement_check(this.handle, valid, buf, len),
      );
      return [this.mod.HEAP32[valid >> 2] !== 0, why];
    });
  }

  /**
   * Surface-transported species in native row order: pollutants, MSX
   * species, `__WATER_AGE__`, `__TEMPERATURE__` (empty without transport).
   */
  get species(): string[] {
    const n = withInt(this.mod, (p) => this.raw.swmm_2d_species_count(this.handle, p));
    return Array.from({ length: n }, (_, i) =>
      withCString(this.mod, TAG_BYTES, (b, len) =>
        this.raw.swmm_2d_species_name(this.handle, i, b, len),
      ),
    );
  }

  /** Per-cell concentration of one species row (declared units; temperature °C, age s). */
  concentrations(species: number): Float64Array {
    const n = this.nTriangles;
    return scratch(this.mod, 8 * Math.max(n, 1) + 4, (p) => {
      const written = p + 8 * Math.max(n, 1);
      this.mod.HEAP32[written >> 2] = 0;
      raiseForCode(this.raw.swmm_2d_get_cell_conc(this.handle, species, p, n, written));
      return new Float64Array(this.mod.HEAPU8.buffer, p, this.mod.HEAP32[written >> 2]).slice();
    });
  }

  /** Whether a cell edge is on the exterior (after {@link prepareForEdit}). */
  edgeIsExterior(cell: number, edge: number): boolean {
    return (
      withInt(this.mod, (p) => this.raw.swmm_2d_edge_is_exterior(this.handle, cell, edge, p)) !== 0
    );
  }

  /** Inflow quality of a boundary edge by species name; omitted species arrive at zero. */
  setEdgeBcConcentrations(
    cell: number,
    edge: number,
    concentrations: Readonly<Record<string, number>>,
  ): void {
    const names = this.species;
    const unknown = Object.keys(concentrations).filter((k) => !names.includes(k));
    if (unknown.length)
      throw new RangeError(`Unknown or disabled species: [${unknown.sort().join(", ")}]`);
    withDoubleInput(
      this.mod,
      names.map((n) => concentrations[n] ?? 0),
      (p) => this.raw.swmm_2d_set_edge_bc_concentrations(this.handle, cell, edge, p, names.length),
    );
  }

  /** Restore the boundary prescription that preceded runtime API edits. */
  clearEdgeBc(cell: number, edge: number): void {
    raiseForCode(this.raw.swmm_2d_clear_edge_bc(this.handle, cell, edge));
  }

  /** Python `clear_boundary`: {@link clearEdgeBc}. */
  clearBoundary(cell: number, edge: number): void {
    this.clearEdgeBc(cell, edge);
  }

  /** The last published window-mean outward flow through a boundary edge, total m³/s. */
  boundaryFlow(cell: number, edge: number): number {
    this.getEdgeBcType(cell, edge); // validates the cell and edge
    return this.getEdgeFluxBulk()[cell * this.edgeStride + edge];
  }

  // ---- runtime sources and boundaries (Python `_coupling.DomainSources`) ----

  /** Runtime external sources and cumulative accepted-transfer receipts. */
  get sources(): DomainSources {
    if (!this._owner) throw new TypeError("Obtain the surface through solver.surface2d");
    return new DomainSources(this._owner, "surface");
  }

  /** Prescribe a runtime head (m) on an exterior edge. */
  setHeadBoundary(
    cell: number,
    edge: number,
    headM: number,
    concentrations: Readonly<Record<string, number>> | null = null,
  ): void {
    this.sources.setBoundary(cell, edge, 1, headM, concentrations);
  }

  /** Total outward m³/s, with inflow quality; overrides authored series. */
  setFlowBoundary(
    cell: number,
    edge: number,
    flowM3S: number,
    concentrations: Readonly<Record<string, number>> | null = null,
  ): void {
    this.sources.setBoundary(cell, edge, 2, flowM3S, concentrations);
  }

  /** Applied boundary transfer, positive inward, including advective heat. */
  boundaryReceipt(cell: number, edge: number): BoundaryReceipt {
    return this.sources.boundaryReceipt(cell, edge);
  }

  /** Every surface ledger term of one species, in its mass units. */
  speciesLedger(species: string): SurfaceSpeciesLedger {
    return this.sources.speciesLedger(species);
  }

  /** Water source on one or more cells (m³/s each); see {@link DomainSources.setSource}. */
  setWaterSource(
    cells: number | ArrayLike<number>,
    flowM3S: PerCell,
    options: SourceOptions = {},
  ): void {
    this.sources.setSource(cells, flowM3S, options);
  }

  /** Heat source (W) supplied to the water of one or more cells. */
  setHeatSource(
    cells: number | ArrayLike<number>,
    heatW: PerCell,
    { sourceId = "heat", untilSeconds = null }: SourceOptions = {},
  ): void {
    this.sources.setSource(cells, 0, { heatW, sourceId, untilSeconds });
  }

  /** Species sources (concentration unit × m³/s) without water. */
  setSpeciesSource(
    cells: number | ArrayLike<number>,
    speciesRates: Readonly<Record<string, PerCell>>,
    { sourceId = "species", untilSeconds = null }: SourceOptions = {},
  ): void {
    this.sources.setSource(cells, 0, { speciesRates, sourceId, untilSeconds });
  }

  /** Clear a source ID on every cell, or on one cell. */
  clearSource(sourceId = "external", cell: number | null = null): void {
    this.sources.clearSource(sourceId, cell);
  }

  /** Cumulative receipt of one source on one cell. */
  sourceReceipt(sourceId = "external", cell = 0): SourceReceipt {
    return this.sources.sourceReceipt(sourceId, cell);
  }

  /** @internal */
  private _qualityRows(
    count: (h: number, p: number) => number,
    get: (
      h: number,
      i: number,
      scope: number,
      tag: number,
      tl: number,
      cell: number,
      sp: number,
      sl: number,
      conc: number,
    ) => number,
  ): InitialQuality2D[] {
    const mod = this.mod;
    const n = withInt(mod, (p) => count(this.handle, p));
    return scratch(mod, 16, (o) =>
      Array.from({ length: n }, (_, i) => {
        mod.HEAPU8.fill(0, o, o + 16);
        const [tag, species] = withCStrings(mod, TAG_BYTES, 2, ([tb, sb], len) =>
          get(this.handle, i, o, tb, len, o + 4, sb, len, o + 8),
        );
        return {
          scope: mod.HEAP32[o >> 2],
          tag,
          cell: mod.HEAP32[(o + 4) >> 2],
          species,
          conc: mod.HEAPF64[(o + 8) >> 3],
        };
      }),
    );
  }

  /** Authored `[2D_INITIAL_QUALITY]` rows. */
  get initialQuality(): InitialQuality2D[] {
    return this._qualityRows(
      this.raw.swmm_2d_initial_quality_count,
      this.raw.swmm_2d_get_initial_quality,
    );
  }

  /** Add or replace an initial concentration: a `cell` (0-based), a `tag`, or neither for `*`. */
  setInitialQuality(
    species: string,
    conc: number,
    { tag = null, cell = null }: QualityTarget = {},
  ): void {
    const scope = cell !== null ? 2 : tag ? 1 : 0;
    raiseForCode(
      this.raw.swmm_2d_set_initial_quality(
        this.handle,
        scope,
        tag ?? "",
        cell ?? -1,
        species,
        conc,
      ),
    );
  }

  /** Remove an initial-quality row; later rows shift. */
  removeInitialQuality(index: number): void {
    raiseForCode(this.raw.swmm_2d_remove_initial_quality(this.handle, index));
  }

  /** Authored `[2D_INITIAL_BED_QUALITY]` rows. */
  get initialBedQuality(): InitialQuality2D[] {
    return this._qualityRows(
      this.raw.swmm_2d_initial_bed_quality_count,
      this.raw.swmm_2d_get_initial_bed_quality,
    );
  }

  /** Add or replace an initial bed-porewater concentration (scope as {@link setInitialQuality}). */
  setInitialBedQuality(
    species: string,
    conc: number,
    { tag = null, cell = null }: QualityTarget = {},
  ): void {
    const scope = cell !== null ? 2 : tag ? 1 : 0;
    raiseForCode(
      this.raw.swmm_2d_set_initial_bed_quality(
        this.handle,
        scope,
        tag ?? "",
        cell ?? -1,
        species,
        conc,
      ),
    );
  }

  /** Remove an initial bed-quality row; later rows shift. */
  removeInitialBedQuality(index: number): void {
    raiseForCode(this.raw.swmm_2d_remove_initial_bed_quality(this.handle, index));
  }

  /** Authored `[2D_BOUNDARY_QUALITY]` rows. */
  get boundaryQuality(): BoundaryQuality2D[] {
    const mod = this.mod;
    const n = withInt(mod, (p) => this.raw.swmm_2d_boundary_quality_count(this.handle, p));
    return scratch(mod, 16, (o) =>
      Array.from({ length: n }, (_, i) => {
        mod.HEAPU8.fill(0, o, o + 16);
        const [species] = withCStrings(mod, TAG_BYTES, 1, ([sb], len) =>
          this.raw.swmm_2d_get_boundary_quality(this.handle, i, o, o + 4, sb, len, o + 8),
        );
        return {
          cell: mod.HEAP32[o >> 2],
          edge: mod.HEAP32[(o + 4) >> 2],
          species,
          conc: mod.HEAPF64[(o + 8) >> 3],
        };
      }),
    );
  }

  /** Add or replace the inflow concentration of a species through a boundary edge. */
  setBoundaryQuality(cell: number, edge: number, species: string, conc: number): void {
    raiseForCode(this.raw.swmm_2d_set_boundary_quality(this.handle, cell, edge, species, conc));
  }

  /** Remove a boundary-quality row; later rows shift. */
  removeBoundaryQuality(index: number): void {
    raiseForCode(this.raw.swmm_2d_remove_boundary_quality(this.handle, index));
  }

  /** Author a boundary group token (after {@link prepareForEdit}); `""` clears it. */
  setEdgeBcGroup(triIdx: number, edge: number, group: string): void {
    if (group.includes("\0")) throw new RangeError("Boundary group cannot contain NUL");
    raiseForCode(this.raw.swmm_2d_set_edge_bc_group(this.handle, triIdx, edge, group));
  }

  /** Tangential WALL drag coefficient Cw (0 is free slip). */
  getEdgeWallDrag(triIdx: number, edge: number): number {
    return withDouble(this.mod, (p) =>
      this.raw.swmm_2d_get_edge_wall_drag(this.handle, triIdx, edge, p),
    );
  }

  /** Author exterior WALL drag before a run (finite, >= 0). */
  setEdgeWallDrag(triIdx: number, edge: number, cw: number): void {
    raiseForCode(this.raw.swmm_2d_set_edge_wall_drag(this.handle, triIdx, edge, cw));
  }

  // ---- sub-views ---------------------------------------------------------------------

  /** Per-cell infiltration on the mesh (Python `surface2d.infiltration`). */
  get infiltration(): Infiltration2D {
    this._infiltration ??= new Infiltration2D(this.mod, this.handle, this.raw);
    return this._infiltration;
  }

  /** `[2D_RAINFALL]` rows by region tag, a live mapping (Python `surface2d.rainfall_tags`). */
  get rainfallTags(): Rainfall2DTags {
    return new Rainfall2DTags(this.mod, this.handle, this.raw);
  }

  /** Mesh snow configuration and cell snapshots (Python `surface2d.snow`). */
  get snow(): MeshSnow {
    return new MeshSnow(this.mod, this.handle, this.raw);
  }

  /** Coverages, loadings, curb lengths and buildup (Python `surface2d.quality`). */
  get quality(): SurfaceQuality {
    return new SurfaceQuality(this.mod, this.handle, this.raw);
  }

  // ---- helpers -------------------------------------------------------------------------

  private cellArray(call: (p: number) => number): Float64Array {
    return withDoubleArray(this.mod, this.nTriangles, call);
  }

  private edgeArray(call: (p: number) => number): Float64Array {
    return withDoubleArray(this.mod, this.nTriangles * this.edgeStride, call);
  }

  private cellInts(_idx: number, call: (v: number, nv: number) => number): number[] {
    return scratch(this.mod, 20, (p) => {
      raiseForCode(call(p, p + 16));
      const nv = Math.max(0, Math.min(this.mod.getValue(p + 16, "i32"), 4));
      return Array.from({ length: nv }, (_, k) => this.mod.getValue(p + 4 * k, "i32"));
    });
  }

  private ints3(call: (p: number) => number): [number, number, number] {
    return scratch(this.mod, 12, (p) => {
      raiseForCode(call(p));
      return [
        this.mod.getValue(p, "i32"),
        this.mod.getValue(p + 4, "i32"),
        this.mod.getValue(p + 8, "i32"),
      ];
    });
  }

  private doubles3(call: (p: number) => number): [number, number, number] {
    return scratch(this.mod, 24, (p) => {
      raiseForCode(call(p));
      return [
        this.mod.getValue(p, "double"),
        this.mod.getValue(p + 8, "double"),
        this.mod.getValue(p + 16, "double"),
      ];
    });
  }
}

function forcing(opts: SurfaceForcingOptions): [number, number] {
  return [opts.mode ?? SurfaceForcingMode.OVERRIDE, opts.persist ?? ForcingPersist.RESET];
}

// =============================================================================
// Infiltration2D
// =============================================================================

const ROW = STRUCTS.SWMM_Infil2DRow;
const MAX_PARAMS = ROW.fields.p.count;

/**
 * Per-cell infiltration on the 2D mesh (`solver.surface2d.infiltration`).
 *
 * Rows are positional and in project units, as legacy `[INFILTRATION]`
 * (see {@link Infil2DRow}). Defaults are keyed by triangle tag; a cell's own
 * row overrides its tag's default. Rows can change until initialize.
 */
export class Infiltration2D {
  /** @internal Obtain through {@link Surface2D.infiltration}. */
  constructor(
    private readonly mod: OpenSwmmWasmModule,
    private readonly handle: number,
    private readonly raw: RawApi,
  ) {}

  /** Evaluation cadence (s); `<= 0` uses the project `WET_STEP`. */
  get infilStep(): number {
    return withDouble(this.mod, (p) => this.raw.swmm_infil2d_get_options(this.handle, p));
  }
  set infilStep(seconds: number) {
    scratch(this.mod, STRUCTS.SWMM_Infil2DOptions.size, (p) => {
      this.mod.setValue(
        p + STRUCTS.SWMM_Infil2DOptions.fields.infil_step.offset,
        seconds,
        "double",
      );
      raiseForCode(this.raw.swmm_infil2d_set_options(this.handle, p));
    });
  }

  /** Tag-keyed default rows, a live mapping (Python `defaults`, `Infil2DDefaults`). */
  get defaults(): Infil2DDefaults {
    return new Infil2DDefaults(this);
  }

  /** @internal */
  _defaultTags(): string[] {
    const n = withInt(this.mod, (p) => this.raw.swmm_infil2d_defaults_count(this.handle, p));
    return Array.from({ length: n }, (_, i) =>
      withCString(this.mod, TAG_BYTES, (b, len) =>
        this.raw.swmm_infil2d_get_default_tag(this.handle, i, b, len),
      ),
    );
  }

  /** @internal */
  _defaultAt(i: number): Infil2DRow {
    return this.readRow((p) => this.raw.swmm_infil2d_get_default(this.handle, i, p));
  }

  /** Ordered raw records with cell/tag, row and the explicit-destination flag. */
  authoredRows(): Infil2DAuthoredRow[] {
    const mod = this.mod;
    const size = STRUCTS.SWMM_Infil2DAuthoredRow.size;
    const count = withInt(mod, (p) =>
      this.raw.swmm_infil2d_get_authored_rows(this.handle, 0, 0, p),
    );
    return scratch(mod, size * Math.max(count, 1) + 4, (rows) => {
      const written = rows + size * Math.max(count, 1);
      mod.HEAPU8.fill(0, rows, written + 4);
      raiseForCode(this.raw.swmm_infil2d_get_authored_rows(this.handle, rows, count, written));
      return Array.from({ length: mod.HEAP32[written >> 2] }, (_, i) => {
        const r = readStruct(mod, "SWMM_Infil2DAuthoredRow", rows + i * size) as {
          cell: number;
          tag: string;
          row: { has_method: number; method: number; p: number[]; dest: number };
          dest_explicit: number;
        };
        return {
          cell: r.cell,
          tag: r.tag,
          row: {
            method: r.row.has_method ? (r.row.method as SurfaceInfilMethod) : null,
            params: r.row.p,
            dest: r.row.dest as SurfaceInfilDest,
          },
          destExplicit: r.dest_explicit !== 0,
        };
      });
    });
  }

  /** Restore ordered records atomically before initialization; an invalid batch changes nothing. */
  replaceAuthoredRows(records: Iterable<Infil2DAuthoredRow>): void {
    const rows = Array.from(records, (rec) => {
      const tag = rec.tag ?? "";
      if (tag.includes("\0") || new TextEncoder().encode(tag).length >= 4096) {
        throw new RangeError("Tags must fit 4095 UTF-8 bytes and contain no NUL");
      }
      const params = rec.row.params ?? [];
      if (params.length > MAX_PARAMS) {
        throw new BadParamError(`an infiltration row takes at most ${MAX_PARAMS} parameters`);
      }
      return {
        cell: Math.trunc(rec.cell),
        tag,
        row: {
          has_method: rec.row.method === null ? 0 : 1,
          method: rec.row.method ?? 0,
          p: [...params, ...new Array(MAX_PARAMS - params.length).fill(0)],
          dest: rec.row.dest ?? SurfaceInfilDest.LOST,
        },
        dest_explicit: rec.destExplicit ? 1 : 0,
      };
    });
    withStructs(this.mod, "SWMM_Infil2DAuthoredRow", rows, (p) =>
      raiseForCode(
        this.raw.swmm_infil2d_replace_authored_rows(this.handle, rows.length ? p : 0, rows.length),
      ),
    );
  }

  /**
   * `[owner, aquiferRow, conflict]` of a cell before initialization. Owners:
   * 0 disabled, 1 surface bank, 2 aquifer. Conflicts: 0 none, 1 explicit cell
   * method, 2 obsolete destination. Aquifer row -1 is implicit.
   */
  ownership(cell: number): [number, number, number] {
    return scratch(this.mod, 12, (p) => {
      this.mod.HEAP32.set([0, -1, 0], p >> 2);
      raiseForCode(this.raw.swmm_infil2d_get_ownership(this.handle, cell, p, p + 4, p + 8));
      const h = this.mod.HEAP32;
      return [h[p >> 2], h[(p >> 2) + 1], h[(p >> 2) + 2]];
    });
  }

  /** Owners, aquifer rows and conflicts of every cell. */
  ownershipBulk(): [Int32Array, Int32Array, Int32Array] {
    const n = withInt(this.mod, (p) => this.raw.swmm_2d_triangle_count(this.handle, p));
    const m = Math.max(n, 1);
    return scratch(this.mod, 12 * m + 4, (p) => {
      const written = p + 12 * m;
      this.mod.HEAP32[written >> 2] = 0;
      raiseForCode(
        this.raw.swmm_infil2d_get_ownership_bulk(this.handle, p, p + 4 * m, p + 8 * m, n, written),
      );
      const w = this.mod.HEAP32[written >> 2];
      const col = (k: number) => new Int32Array(this.mod.HEAPU8.buffer, p + 4 * m * k, w).slice();
      return [col(0), col(1), col(2)];
    });
  }

  /**
   * Frozen-ground state of every triangle: ground slab temperature (°C), the
   * frozen share of its freezable water (0 to 1) and the multiplier applied to
   * the cell's intake (0 to 1). A cell no `[2D_FROZEN_GROUND]` row covers
   * reports 0, 0 and 1.
   */
  frozenGround(): [Float64Array, Float64Array, Float64Array] {
    const n = withInt(this.mod, (p) => this.raw.swmm_2d_triangle_count(this.handle, p));
    const m = Math.max(n, 1);
    return scratch(this.mod, 24 * m, (p) => {
      raiseForCode(
        this.raw.swmm_infil2d_get_frozen_ground_bulk(this.handle, p, p + 8 * m, p + 16 * m, m),
      );
      const col = (k: number) => new Float64Array(this.mod.HEAPU8.buffer, p + 8 * m * k, n).slice();
      return [col(0), col(1), col(2)];
    });
  }

  /** Set (or with `null`, remove) the default row for a triangle tag. */
  setDefault(tag: string, row: Infil2DRow | null): void {
    if (row === null) {
      raiseForCode(this.raw.swmm_infil2d_remove_default(this.handle, tag));
      return;
    }
    this.withRow(row, (p) => this.raw.swmm_infil2d_set_default(this.handle, tag, p));
  }

  /** The cell's effective row and whether it is the cell's own. */
  cell(tri: number): Infil2DCell {
    return scratch(this.mod, 4, (flag) => {
      const row = this.readRow((p) => this.raw.swmm_infil2d_get_cell(this.handle, tri, p, flag));
      return { row, isOverride: this.mod.getValue(flag, "i32") !== 0 };
    });
  }

  /** Give a cell its own row, or with `null` return it to its tag's default. */
  setCell(tri: number, row: Infil2DRow | null): void {
    if (row === null) {
      raiseForCode(this.raw.swmm_infil2d_set_cell(this.handle, tri, 0));
      return;
    }
    this.withRow(row, (p) => this.raw.swmm_infil2d_set_cell(this.handle, tri, p));
  }

  /** {@link setCell} for many cells at once. */
  setCells(tris: ArrayLike<number>, row: Infil2DRow | null): void {
    const n = tris.length;
    if (n === 0) return; // as Python: nothing to set
    scratch(this.mod, 4 * n, (t) => {
      this.mod.HEAP32.set(Array.from(tris), t / 4);
      if (row === null) {
        raiseForCode(this.raw.swmm_infil2d_set_cells(this.handle, t, n, 0));
      } else {
        this.withRow(row, (p) => this.raw.swmm_infil2d_set_cells(this.handle, t, n, p));
      }
    });
  }

  /** Current infiltration rate per cell (m/s). */
  rate(): Float64Array {
    const n = withInt(this.mod, (p) => this.raw.swmm_2d_triangle_count(this.handle, p));
    return withDoubleArray(this.mod, n, (p) =>
      this.raw.swmm_infil2d_get_rate_bulk(this.handle, p, n),
    );
  }

  /** Cumulative infiltrated depth per cell (m). */
  cumulative(): Float64Array {
    const n = withInt(this.mod, (p) => this.raw.swmm_2d_triangle_count(this.handle, p));
    return withDoubleArray(this.mod, n, (p) =>
      this.raw.swmm_infil2d_get_cum_bulk(this.handle, p, n),
    );
  }

  /** Total infiltrated volume (m³). */
  get totalVolume(): number {
    return withDouble(this.mod, (p) => this.raw.swmm_infil2d_get_total_volume(this.handle, p));
  }

  private readRow(call: (p: number) => number): Infil2DRow {
    return scratch(this.mod, ROW.size, (p) => {
      this.mod.HEAPU8.fill(0, p, p + ROW.size);
      raiseForCode(call(p));
      const has = this.mod.getValue(p + ROW.fields.has_method.offset, "i32") !== 0;
      const params = Array.from({ length: MAX_PARAMS }, (_, k) =>
        this.mod.getValue(p + ROW.fields.p.offset + 8 * k, "double"),
      );
      return {
        method: has
          ? (this.mod.getValue(p + ROW.fields.method.offset, "i32") as SurfaceInfilMethod)
          : null,
        params,
        dest: has
          ? (this.mod.getValue(p + ROW.fields.dest.offset, "i32") as SurfaceInfilDest)
          : SurfaceInfilDest.LOST,
      };
    });
  }

  private withRow(row: Infil2DRow, call: (p: number) => number): void {
    const params = row.params ?? [];
    if (params.length > MAX_PARAMS) {
      throw new BadParamError(`an infiltration row takes at most ${MAX_PARAMS} parameters`);
    }
    scratch(this.mod, ROW.size, (p) => {
      this.mod.HEAPU8.fill(0, p, p + ROW.size);
      this.mod.setValue(p + ROW.fields.has_method.offset, row.method === null ? 0 : 1, "i32");
      this.mod.setValue(p + ROW.fields.method.offset, row.method ?? 0, "i32");
      params.forEach((v, k) => this.mod.setValue(p + ROW.fields.p.offset + 8 * k, v, "double"));
      this.mod.setValue(p + ROW.fields.dest.offset, row.dest ?? SurfaceInfilDest.LOST, "i32");
      raiseForCode(call(p));
    });
  }
}

/** A `[2D_INITIAL_QUALITY]` / `[2D_INITIAL_BED_QUALITY]` row (scope 0 `*`, 1 tag, 2 cell). */
export interface InitialQuality2D {
  readonly scope: number;
  readonly tag: string;
  readonly cell: number;
  readonly species: string;
  readonly conc: number;
}

/** A `[2D_BOUNDARY_QUALITY]` row. */
export interface BoundaryQuality2D {
  readonly cell: number;
  readonly edge: number;
  readonly species: string;
  readonly conc: number;
}

/** Where an initial-quality row applies: a cell, a tag, or neither for `*`. */
export interface QualityTarget {
  tag?: string | null;
  cell?: number | null;
}

/** One authored infiltration record (`authoredRows`). */
export interface Infil2DAuthoredRow {
  cell: number;
  tag: string;
  row: Infil2DRow;
  destExplicit: boolean;
}

/** A reviewed surface-owner subcatchment. */
export interface SurfaceOwnerObject {
  subcatch: number;
  reviewed: boolean;
  lumped: boolean;
  status: number;
  declaredArea: number;
  polygonArea: number;
  lidArea: number;
  perviousArea: number;
  imperviousArea: number;
  nativeLidArea: number;
  insideArea: number;
  outsideArea: number;
  name: string;
  tag: string;
  reason: string;
}

/** One subcatchment-to-cell share of a surface-owner preview. */
export interface SurfaceOwnerShare {
  subcatch: number;
  cell: number;
  weatherArea: number;
  perviousArea: number;
  imperviousArea: number;
  lidArea: number;
  nativeLidArea: number;
}

/** {@link Surface2D.previewSurfaceOwners} result. */
export interface SurfaceOwnerPreview {
  objects: SurfaceOwnerObject[];
  shares: SurfaceOwnerShare[];
  meshWeatherArea: Float64Array;
  valid: boolean;
  token: string;
  diagnostics: string;
}

function ownerIndices(rows: ArrayLike<number>): number[] {
  const values = Array.from(rows, (v) => Math.trunc(v));
  if (values.some((v) => !(v >= 0 && v <= 2147483647))) {
    throw new RangeError("Ownership indices must be nonnegative C integers");
  }
  return values;
}

/**
 * `surface2d.infiltration.defaults`: tag → {@link Infil2DRow}, a live view of
 * `[2D_INFILTRATION_DEFAULTS]` (`"*"` is the mesh-wide fallback). Writes are
 * accepted before the solver initializes.
 */
export class Infil2DDefaults {
  /** @internal */
  constructor(private readonly _view: Infiltration2D) {}

  get length(): number {
    return this._view._defaultTags().length;
  }

  /** The tags, in file order. */
  [Symbol.iterator](): Iterator<string> {
    return this._view._defaultTags()[Symbol.iterator]();
  }

  /** `[tag, row]` pairs in file order. */
  entries(): [string, Infil2DRow][] {
    return this._view._defaultTags().map((tag, i) => [tag, this._view._defaultAt(i)]);
  }

  has(tag: string): boolean {
    return this._view._defaultTags().includes(tag);
  }

  get(tag: string): Infil2DRow {
    const i = this._view._defaultTags().indexOf(tag);
    if (i < 0) throw new ElementNotFoundError(tag);
    return this._view._defaultAt(i);
  }

  set(tag: string, row: Infil2DRow): void {
    this._view.setDefault(tag, row);
  }

  delete(tag: string): void {
    if (!this.has(tag)) throw new ElementNotFoundError(tag);
    this._view.setDefault(tag, null);
  }
}

/**
 * `[2D_RAINFALL]`: region tag to rain gage and factor (`solver.surface2d.rainfallTags`).
 *
 * A cell whose tag has a row takes that gage's rainfall times the factor; every
 * other cell follows `RAINFALL_MODE`. Rows can change until initialize.
 */
export class Rainfall2DTags {
  /** @internal Obtain through {@link Surface2D.rainfallTags}. */
  constructor(
    private readonly mod: OpenSwmmWasmModule,
    private readonly handle: number,
    private readonly raw: RawApi,
  ) {}

  get length(): number {
    return withInt(this.mod, (p) => this.raw.swmm_2d_rainfall_tags_count(this.handle, p));
  }

  private _tags(): string[] {
    return Array.from({ length: this.length }, (_, i) =>
      withCString(this.mod, TAG_BYTES, (b, len) =>
        this.raw.swmm_2d_rainfall_tags_get_tag(this.handle, i, b, len),
      ),
    );
  }

  /** The tags, in file order. */
  [Symbol.iterator](): Iterator<string> {
    return this._tags()[Symbol.iterator]();
  }

  /** `[tag, row]` pairs in file order. */
  entries(): [string, Rainfall2DRow][] {
    return this._tags().map((tag) => [tag, this.get(tag)]);
  }

  has(tag: string): boolean {
    return this._tags().includes(tag);
  }

  get(tag: string): Rainfall2DRow {
    const i = this._tags().indexOf(tag);
    if (i < 0) throw new ElementNotFoundError(tag);
    return scratch(this.mod, 16, (p) => {
      raiseForCode(this.raw.swmm_2d_rainfall_tags_get(this.handle, i, p + 8, p));
      return { gage: this.mod.HEAP32[(p + 8) >> 2], factor: this.mod.HEAPF64[p >> 3] };
    });
  }

  /** Set the row of a tag; `gage` is an index or a gage ID, and `factor` defaults to 1. */
  set(tag: string, row: { gage: number | string; factor?: number }): void {
    let gage = row.gage;
    if (typeof gage === "string") {
      gage = this.raw.swmm_gage_index(this.handle, gage);
      if (gage < 0) throw new ElementNotFoundError(String(row.gage));
    }
    raiseForCode(this.raw.swmm_2d_rainfall_tags_set(this.handle, tag, gage, row.factor ?? 1));
  }

  delete(tag: string): void {
    if (!this.has(tag)) throw new ElementNotFoundError(tag);
    raiseForCode(this.raw.swmm_2d_rainfall_tags_remove(this.handle, tag));
  }
}
