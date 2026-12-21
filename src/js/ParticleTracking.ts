/**
 * @file ParticleTracking.ts
 * @brief Particle tracking on saved 2D results and the trace files it writes
 *        (Python `_particle_tracking`).
 *
 * A post-processor over a closed 2D HDF5 result file. A {@link ParticleTracker}
 * takes settings, a release schedule, sources and arrival targets, runs the
 * random walk over the saved frames and writes a `.ptrace-<n>.h5` sidecar; a
 * {@link ParticleTrace} reads such a sidecar back. Positions are the file's
 * stored coordinates (SI metres); times are seconds since the first result
 * frame, or days since 1899-12-30 where named so. Both own a native handle:
 * close it (or use it with `using`).
 *
 * @license  Apache-2.0
 */

import { ErrorCode, ParticleSourceKind } from "./enums.js";
import type { ParticleDispersion, ParticleRelease } from "./enums.js";
import { FileError, StaleObjectError, raiseForCode } from "./errors.js";
import { checkedAlloc, rawOf, scratch } from "./mem.js";
import { CALLBACK_SIGNATURES, STRUCTS, type RawApi } from "./raw.js";
import { camelStruct, readStruct, structFields, withStruct, type StructValue } from "./structs.js";
import type { OpenSwmmWasmModule } from "./types.js";

/** Random-walk settings (Python `ParticleSettings`); SI units. */
export interface ParticleSettings {
  /** Wet/dry threshold, m. */
  dryDepthM: number;
  dispersion: ParticleDispersion;
  /** CONSTANT: longitudinal coefficient, m²/s. */
  longitudinalM2s: number;
  /** CONSTANT: transverse coefficient, m²/s. */
  transverseM2s: number;
  /** ELDER / FISCHER: longitudinal factor. */
  elderLongitudinal: number;
  /** ELDER / FISCHER: transverse factor. */
  elderTransverse: number;
  /** EDDY_VISCOSITY: Schmidt number divisor. */
  schmidt: number;
  /** FISCHER: channel width, m. */
  fischerWidthM: number;
  /** FISCHER: transverse factor. */
  fischerTransverse: number;
  /** Sub-step limit from the velocity. */
  courant: number;
  /** Sub-step limit from the dispersion. */
  diffusionNumber: number;
  /** Sub-steps per step before a particle is held. */
  maxSubsteps: number;
  /** First-order decay, 1/s. */
  decayRatePerS: number;
  decayWhileStranded: boolean;
  /** Particle life, s; 0 = unlimited. */
  maxLifeS: number;
  /** Cap on the step between field rebuilds, s; 0 = the frame interval. */
  maxStepS: number;
  /** Emit an output frame every n result frames. */
  outputStride: number;
  /** Random stream seed. */
  seed: number;
}

/** Release schedule (Python `ParticleSchedule`). */
export interface ParticleSchedule {
  mode: ParticleRelease;
  /** Seconds since the first result frame. */
  startS: number;
  /** PULSE: 0 = instantaneous; CONSTANT: release length, s. */
  durationS: number;
  /** PULSE: total mass. */
  mass: number;
  /** CONSTANT: mass per second. */
  ratePerS: number;
  particleCount: number;
}

/** One release geometry (Python `ParticleSource`). */
export interface ParticleSource {
  kind: ParticleSourceKind;
  /** POINT 1, SEGMENT 2, TRIANGLE 3, POLYGON ≥ 3 ring points (closed implicitly); CELL none. */
  points: [number, number][];
  /** User-visible id stored on each particle. */
  sourceId: number;
  /** CELL: the file cell index. */
  cell: number;
  /** Share of the budget; 0 = the geometry's measure. */
  weight: number;
}

/** A named set of cells whose first reach each particle records (Python `ArrivalTarget`). */
export interface ArrivalTarget {
  name: string;
  cells: number[];
}

/** What the results file offers the tracker (Python `ParticleResultsInfo`). */
export interface ParticleResultsInfo {
  cellCount: number;
  triangleCount: number;
  vertexCount: number;
  frameCount: number;
  hasEdgeFlux: boolean;
  hasManningsN: boolean;
  hasEddyViscosity: boolean;
  hasCouplingFlux: boolean;
  /** Result frame 0, days since 1899-12-30. */
  timeOriginDays: number;
  durationS: number;
  metresPerModelUnit: number;
  /** Mesh bounds [xmin, ymin, xmax, ymax]. */
  extent: [number, number, number, number];
}

/** Mass balance terms of one output frame (Python `ParticleBalance`). */
export interface ParticleBalance {
  released: number;
  active: number;
  stranded: number;
  exitedBoundary: number;
  exited1d: number;
  decayed: number;
  expired: number;
}

/** Particles and mass one source id placed (Python `ReleaseTotal`). */
export interface ReleaseTotal {
  sourceId: number;
  particles: number;
  mass: number;
}

/** Mass that left through one outflow boundary edge (Python `BoundaryExit`). */
export interface BoundaryExit {
  triangle: number;
  edge: number;
  mass: number;
}

/** Mass removed into the 1D network from one cell (Python `CouplingExit`). */
export interface CouplingExit {
  cell: number;
  mass: number;
}

/** Summary of a completed run (Python `ParticleRunInfo`). */
export interface ParticleRunInfo {
  outputPath: string;
  outputFrames: number;
  particleCount: number;
  /** Particles whose release point lay outside the mesh. */
  unplaced: number;
  /** Particle steps held at the sub-step or reflection cap. */
  heldWarnings: number;
  targetCount: number;
  /** The balance at the last output frame. */
  balance: ParticleBalance;
  released: ReleaseTotal[];
  boundaryExits: BoundaryExit[];
  couplingExits: CouplingExit[];
}

/** Header of a trace file (Python `ParticleTraceInfo`). */
export interface ParticleTraceInfo {
  formatVersion: number;
  resultsPath: string;
  crs: string;
  resultsFrames: number;
  cellCount: number;
  frameCount: number;
  sourceCount: number;
  targetCount: number;
  particleCount: number;
  unplaced: number;
  heldWarnings: number;
  hasArrivalMass: boolean;
  metresPerModelUnit: number;
  timeOriginDays: number;
  /** Size of the results file when the trace was written, bytes. */
  resultsSize: number;
  /** Modification time of the results file then, ms since the epoch. */
  resultsModifiedMs: number;
  /** Mesh bounds [xmin, ymin, xmax, ymax]; empty when unknown. */
  extent: number[];
  rangeAge: [number, number];
  rangeMass: [number, number];
  rangeSpeed: [number, number];
  rangeDepth: [number, number];
  rangeConcentration: [number, number];
}

/** The particles of one output frame as parallel arrays (Python `ParticleFrame`). */
export interface ParticleFrame {
  timeDays: number;
  resultFrame: number;
  /** Record count (Python `len()`). */
  length: number;
  id: Int32Array;
  source: Int32Array;
  /** {@link ParticleState} per record. */
  state: Int32Array;
  cell: Int32Array;
  x: Float64Array;
  y: Float64Array;
  ageS: Float64Array;
  mass: Float64Array;
  speedMps: Float64Array;
  depthM: Float64Array;
}

/** Progress callback: `fraction` in [0, 1] and a stage name; return true to cancel. */
export type ParticleProgress = (fraction: number, stage: string) => boolean | void;

type Text = (buffer: number, capacity: number, required: number) => number;

/** Call a (buffer, capacity, size_t* required) getter twice: size, then copy. */
function readText(mod: OpenSwmmWasmModule, call: Text, check: (status: number) => void): string {
  return scratch(mod, 4, (req) => {
    mod.HEAPU32[req >> 2] = 0;
    check(call(0, 0, req));
    const n = mod.HEAPU32[req >> 2];
    const buf = checkedAlloc(mod, Math.max(n, 1));
    try {
      check(call(buf, n, req));
      return mod.UTF8ToString(buf, n);
    } finally {
      mod._free(buf);
    }
  });
}

function text(value: string, what: string): string {
  if (value.includes("\0")) throw new RangeError(`Embedded NUL in ${what}`);
  return value;
}

function settingsFromC(row: StructValue): ParticleSettings {
  const r = camelStruct("SWMM_ParticleSettings", row) as unknown as ParticleSettings;
  return { ...r, decayWhileStranded: Boolean(r.decayWhileStranded) };
}

function settingsToC(s: ParticleSettings): StructValue {
  return structFields("SWMM_ParticleSettings", {
    ...s,
    decayWhileStranded: s.decayWhileStranded ? 1 : 0,
  });
}

function scheduleFromC(row: StructValue): ParticleSchedule {
  return camelStruct("SWMM_ParticleSchedule", row) as unknown as ParticleSchedule;
}

function balanceOf(terms: number[]): ParticleBalance {
  const [released, active, stranded, exitedBoundary, exited1d, decayed, expired] = terms;
  return { released, active, stranded, exitedBoundary, exited1d, decayed, expired };
}

function sourceFromC(row: StructValue, ring: [number, number][]): ParticleSource {
  const kind = row.kind as ParticleSourceKind;
  const xs = row.x as number[];
  const ys = row.y as number[];
  let points: [number, number][];
  if (kind === ParticleSourceKind.POLYGON) points = ring;
  else if (kind === ParticleSourceKind.CELL) points = [];
  else {
    const n = kind === ParticleSourceKind.POINT ? 1 : kind === ParticleSourceKind.SEGMENT ? 2 : 3;
    points = Array.from({ length: n }, (_, k) => [xs[k], ys[k]]);
  }
  return {
    kind,
    points,
    sourceId: row.source_id as number,
    cell: row.cell as number,
    weight: row.weight as number,
  };
}

/** Rows of `count` parallel int / double columns read by `fill(ptrs, capacity)`. */
function readColumns(
  mod: OpenSwmmWasmModule,
  count: number,
  kinds: ("int" | "double")[],
  fill: (ptrs: number[], capacity: number) => number,
  check: (status: number) => void,
): number[][] {
  const sizes = kinds.map((k) => (k === "int" ? 4 : 8));
  const ptrs = kinds.map((_, i) => checkedAlloc(mod, sizes[i] * Math.max(count, 1)));
  try {
    check(fill(ptrs, count));
    return kinds.map((k, i) =>
      Array.from(
        k === "int"
          ? new Int32Array(mod.HEAPU8.buffer, ptrs[i], count)
          : new Float64Array(mod.HEAPU8.buffer, ptrs[i], count),
      ),
    );
  } finally {
    for (const p of ptrs) mod._free(p);
  }
}

/** Run the particle tracker over a saved 2D results file and write a trace file. */
export class ParticleTracker {
  private readonly _raw: RawApi;
  private _handle = 0;
  private _busy = false;
  private _sources: ParticleSource[] = [];
  private _targets: ArrivalTarget[] = [];
  private _runInfo: ParticleRunInfo | null = null;
  /** The results file the tracker was opened on. */
  readonly path: string;

  /**
   * Open a closed 2D results file for tracking.
   *
   * @throws {@link FileError} if the file cannot be opened or holds no 2D mesh.
   */
  constructor(
    private readonly _mod: OpenSwmmWasmModule,
    resultsPath: string,
  ) {
    this._raw = rawOf(_mod);
    this.path = text(resultsPath, "results path");
    const out = checkedAlloc(_mod, 4);
    try {
      _mod.HEAPU32[out >> 2] = 0;
      const status = this._raw.swmm_ptrack_open(this.path, out);
      this._handle = _mod.HEAPU32[out >> 2];
      if (status === ErrorCode.IO) {
        throw new FileError(ErrorCode.OUTFILE, this._raw.swmm_ptrack_error());
      }
      this._check(status);
    } finally {
      _mod._free(out);
    }
  }

  /** Whether the module was built with the 2D HDF5 results reader the tracker needs. */
  static available(mod: OpenSwmmWasmModule): boolean {
    return rawOf(mod).swmm_ptrack_available() !== 0;
  }

  /** The native default settings. */
  static defaultSettings(mod: OpenSwmmWasmModule): ParticleSettings {
    return withStruct(mod, "SWMM_ParticleSettings", (p) => {
      rawOf(mod).swmm_ptrack_default_settings(p);
      return settingsFromC(readStruct(mod, "SWMM_ParticleSettings", p));
    });
  }

  /** The native default schedule: a pulse of unit mass and 1000 particles at the start. */
  static defaultSchedule(mod: OpenSwmmWasmModule): ParticleSchedule {
    return withStruct(mod, "SWMM_ParticleSchedule", (p) => {
      rawOf(mod).swmm_ptrack_default_schedule(p);
      return scheduleFromC(readStruct(mod, "SWMM_ParticleSchedule", p));
    });
  }

  /** The first unused `<results stem>.ptrace-<n>.h5` beside the results file. */
  static defaultPath(mod: OpenSwmmWasmModule, resultsPath: string): string {
    const raw = rawOf(mod);
    const check = (status: number) => {
      if (status) raiseForCode(status, raw.swmm_ptrack_error());
    };
    return readText(
      mod,
      (b, c, r) => raw.swmm_ptrack_default_path(text(resultsPath, "results path"), b, c, r),
      check,
    );
  }

  /** Release the handle; repeated closes are harmless. */
  close(): void {
    if (this._busy) throw new Error("ParticleTracker is in use by another operation");
    if (this._handle) {
      this._raw.swmm_ptrack_close(this._handle);
      this._handle = 0;
    }
  }

  /** {@link close}, for `using`. */
  [Symbol.dispose](): void {
    this.close();
  }

  /** @internal */
  private _h(): number {
    if (this._busy) throw new Error("ParticleTracker is in use by another operation");
    if (!this._handle) throw new StaleObjectError("ParticleTracker is closed");
    return this._handle;
  }

  /** @internal */
  private _check(status: number): void {
    if (status) raiseForCode(status, this._raw.swmm_ptrack_error());
  }

  /** What the results file offers: counts, optional datasets, time span and extent. */
  get info(): ParticleResultsInfo {
    const h = this._h();
    return withStruct(this._mod, "SWMM_ParticleResultsInfo", (p) => {
      this._check(this._raw.swmm_ptrack_get_info(h, p));
      const r = camelStruct(
        "SWMM_ParticleResultsInfo",
        readStruct(this._mod, "SWMM_ParticleResultsInfo", p),
      ) as unknown as ParticleResultsInfo;
      return {
        ...r,
        hasEdgeFlux: Boolean(r.hasEdgeFlux),
        hasManningsN: Boolean(r.hasManningsN),
        hasEddyViscosity: Boolean(r.hasEddyViscosity),
        hasCouplingFlux: Boolean(r.hasCouplingFlux),
      };
    });
  }

  /** The settings the next run uses; missing fields of an assigned object keep their values. */
  get settings(): ParticleSettings {
    const h = this._h();
    return withStruct(this._mod, "SWMM_ParticleSettings", (p) => {
      this._check(this._raw.swmm_ptrack_get_settings(h, p));
      return settingsFromC(readStruct(this._mod, "SWMM_ParticleSettings", p));
    });
  }

  set settings(value: Partial<ParticleSettings>) {
    const merged = { ...this.settings, ...value };
    const h = this._h();
    withStruct(
      this._mod,
      "SWMM_ParticleSettings",
      (p) => this._check(this._raw.swmm_ptrack_set_settings(h, p)),
      settingsToC(merged),
    );
  }

  /** The release schedule the next run uses; missing fields of an assigned object keep theirs. */
  get schedule(): ParticleSchedule {
    const h = this._h();
    return withStruct(this._mod, "SWMM_ParticleSchedule", (p) => {
      this._check(this._raw.swmm_ptrack_get_schedule(h, p));
      return scheduleFromC(readStruct(this._mod, "SWMM_ParticleSchedule", p));
    });
  }

  set schedule(value: Partial<ParticleSchedule>) {
    const merged = { ...this.schedule, ...value };
    const h = this._h();
    withStruct(
      this._mod,
      "SWMM_ParticleSchedule",
      (p) => this._check(this._raw.swmm_ptrack_set_schedule(h, p)),
      structFields("SWMM_ParticleSchedule", merged),
    );
  }

  /** Append a release source. Missing fields take the Python dataclass defaults. */
  addSource(source: Partial<ParticleSource>): void {
    const h = this._h();
    const s: ParticleSource = {
      kind: source.kind ?? ParticleSourceKind.POINT,
      points: (source.points ?? []).map(([x, y]) => [Number(x), Number(y)]),
      sourceId: source.sourceId ?? 0,
      cell: source.cell ?? -1,
      weight: source.weight ?? 0,
    };
    if (s.points.some(([x, y]) => !Number.isFinite(x) || !Number.isFinite(y))) {
      throw new RangeError("Source points must be finite");
    }
    const polygon = s.kind === ParticleSourceKind.POLYGON;
    const xs = [0, 0, 0];
    const ys = [0, 0, 0];
    if (!polygon) {
      s.points.slice(0, 3).forEach(([x, y], k) => {
        xs[k] = x;
        ys[k] = y;
      });
    }
    const ring = polygon ? s.points : [];
    const ringPtr = checkedAlloc(this._mod, 16 * Math.max(ring.length, 1));
    try {
      const view = new Float64Array(this._mod.HEAPU8.buffer, ringPtr, 2 * ring.length);
      ring.forEach(([x, y], k) => {
        view[2 * k] = x;
        view[2 * k + 1] = y;
      });
      withStruct(
        this._mod,
        "SWMM_ParticleSource",
        (p) =>
          this._check(this._raw.swmm_ptrack_add_source(h, p, polygon ? ringPtr : 0, ring.length)),
        { kind: s.kind, source_id: s.sourceId, cell: s.cell, weight: s.weight, x: xs, y: ys },
      );
    } finally {
      this._mod._free(ringPtr);
    }
    this._sources.push(s);
  }

  /** Copies of the sources added so far. */
  get sources(): ParticleSource[] {
    this._h();
    return this._sources.map((s) => ({ ...s, points: s.points.map((p) => [...p]) }));
  }

  /** Remove every release source. */
  clearSources(): void {
    this._check(this._raw.swmm_ptrack_clear_sources(this._h()));
    this._sources = [];
  }

  /** Append an arrival target. */
  addTarget(name: string, cells: Iterable<number>): void {
    const h = this._h();
    const list = Array.from(cells, (c) => Number(c));
    if (list.some((c) => !Number.isInteger(c))) throw new TypeError("Cells must be integers");
    const ptr = checkedAlloc(this._mod, 4 * Math.max(list.length, 1));
    try {
      new Int32Array(this._mod.HEAPU8.buffer, ptr, list.length).set(list);
      this._check(this._raw.swmm_ptrack_add_target(h, text(name, "target name"), ptr, list.length));
    } finally {
      this._mod._free(ptr);
    }
    this._targets.push({ name, cells: list });
  }

  /** Copies of the targets added so far. */
  get targets(): ArrivalTarget[] {
    this._h();
    return this._targets.map((t) => ({ name: t.name, cells: [...t.cells] }));
  }

  /** Remove every arrival target. */
  clearTargets(): void {
    this._check(this._raw.swmm_ptrack_clear_targets(this._h()));
    this._targets = [];
  }

  /** The display triangle and file cell holding a point; -1, -1 outside the mesh. */
  locate(x: number, y: number): [number, number] {
    const h = this._h();
    return scratch(this._mod, 8, (p) => {
      this._mod.HEAP32[p >> 2] = -1;
      this._mod.HEAP32[(p >> 2) + 1] = -1;
      this._check(this._raw.swmm_ptrack_locate(h, x, y, p, p + 4));
      return [this._mod.HEAP32[p >> 2], this._mod.HEAP32[(p >> 2) + 1]];
    });
  }

  /**
   * Run the tracker and write the trace file.
   *
   * @param outputPath Trace file to write; null picks {@link ParticleTracker.defaultPath}.
   * @param progress Called with the fraction done and a stage name; return true to cancel.
   * @throws {@link BadParamError} when the request or the results file is unsuitable.
   * @throws {@link EngineError} with code CANCELLED when the callback cancelled the run.
   */
  run(
    outputPath: string | null = null,
    { progress = null }: { progress?: ParticleProgress | null } = {},
  ): ParticleRunInfo {
    const h = this._h();
    if (progress !== null && progress !== undefined && typeof progress !== "function") {
      throw new TypeError("progress must be callable");
    }
    const path = outputPath === null || outputPath === "" ? null : text(outputPath, "output path");
    let error: unknown;
    let failed = false;
    const slot = progress
      ? this._mod.addFunction((fraction: number, stage: number) => {
          try {
            return progress(fraction, stage ? this._mod.UTF8ToString(stage) : "") ? 1 : 0;
          } catch (err) {
            // Never let a JavaScript error unwind through the native frames.
            error = err;
            failed = true;
            return 1;
          }
        }, CALLBACK_SIGNATURES.SWMM_ParticleProgress)
      : 0;
    let status: number;
    this._busy = true;
    try {
      status = this._raw.swmm_ptrack_run(h, path, slot, 0);
    } finally {
      this._busy = false;
      if (slot) this._mod.removeFunction(slot);
    }
    this._runInfo = null;
    if (failed) throw error;
    this._check(status);
    this._runInfo = this._collectRunInfo();
    return this._runInfo;
  }

  /** The summary of the last successful run, or null before one. */
  get runInfo(): ParticleRunInfo | null {
    this._h();
    return this._runInfo;
  }

  /** @internal */
  private _collectRunInfo(): ParticleRunInfo {
    const mod = this._mod;
    const h = this._h();
    const c = withStruct(mod, "SWMM_ParticleRunInfo", (p) => {
      this._check(this._raw.swmm_ptrack_get_run_info(h, p));
      return readStruct(mod, "SWMM_ParticleRunInfo", p);
    });
    const check = (status: number) => this._check(status);
    const [ids, counts, masses] = readColumns(
      mod,
      c.released_count as number,
      ["int", "int", "double"],
      (p, n) => this._raw.swmm_ptrack_get_released(h, p[0], p[1], p[2], n),
      check,
    );
    const [tris, edges, exitMass] = readColumns(
      mod,
      c.boundary_exit_count as number,
      ["int", "int", "double"],
      (p, n) => this._raw.swmm_ptrack_get_boundary_exits(h, p[0], p[1], p[2], n),
      check,
    );
    const [cells, couplingMass] = readColumns(
      mod,
      c.coupling_exit_count as number,
      ["int", "double"],
      (p, n) => this._raw.swmm_ptrack_get_coupling_exits(h, p[0], p[1], n),
      check,
    );
    return {
      outputPath: readText(
        mod,
        (b, cap, r) => this._raw.swmm_ptrack_output_path(h, b, cap, r),
        check,
      ),
      outputFrames: c.output_frames as number,
      particleCount: c.particle_count as number,
      unplaced: c.unplaced as number,
      heldWarnings: c.held_warnings as number,
      targetCount: c.target_count as number,
      balance: balanceOf(c.balance as number[]),
      released: ids.map((sourceId, i) => ({ sourceId, particles: counts[i], mass: masses[i] })),
      boundaryExits: tris.map((triangle, i) => ({ triangle, edge: edges[i], mass: exitMass[i] })),
      couplingExits: cells.map((cell, i) => ({ cell, mass: couplingMass[i] })),
    };
  }
}

/** Read a particle trace file written by {@link ParticleTracker.run}. */
export class ParticleTrace {
  private readonly _raw: RawApi;
  private _handle = 0;
  /** The trace file the reader was opened with. */
  readonly path: string;

  /**
   * Open a trace file.
   *
   * @throws {@link FileError} if the file cannot be opened.
   * @throws {@link BadParamError} if the file is not a particle trace.
   */
  constructor(
    private readonly _mod: OpenSwmmWasmModule,
    path: string,
  ) {
    this._raw = rawOf(_mod);
    this.path = text(path, "trace path");
    const out = checkedAlloc(_mod, 4);
    try {
      _mod.HEAPU32[out >> 2] = 0;
      const status = this._raw.swmm_ptrace_open(this.path, out);
      this._handle = _mod.HEAPU32[out >> 2];
      if (status === ErrorCode.IO) {
        throw new FileError(ErrorCode.OUTFILE, this._raw.swmm_ptrack_error());
      }
      this._check(status);
    } finally {
      _mod._free(out);
    }
  }

  /** Release the file; repeated closes are harmless. */
  close(): void {
    if (this._handle) {
      this._raw.swmm_ptrace_close(this._handle);
      this._handle = 0;
    }
  }

  /** {@link close}, for `using`. */
  [Symbol.dispose](): void {
    this.close();
  }

  /** @internal */
  private get _h(): number {
    if (!this._handle) throw new StaleObjectError("ParticleTrace is closed");
    return this._handle;
  }

  /** @internal */
  private _check(status: number): void {
    if (status) raiseForCode(status, this._raw.swmm_ptrack_error());
  }

  /** @internal */
  private _c(): StructValue {
    const h = this._h;
    return withStruct(this._mod, "SWMM_ParticleTraceInfo", (p) => {
      this._check(this._raw.swmm_ptrace_get_info(h, p));
      return readStruct(this._mod, "SWMM_ParticleTraceInfo", p);
    });
  }

  /** The trace header. */
  get info(): ParticleTraceInfo {
    const h = this._h;
    const c = this._c();
    const check = (status: number) => this._check(status);
    const pair = (v: unknown) => (v as number[]).slice(0, 2) as [number, number];
    return {
      formatVersion: c.format_version as number,
      resultsPath: readText(
        this._mod,
        (b, cap, r) => this._raw.swmm_ptrace_results_path(h, b, cap, r),
        check,
      ),
      crs: readText(this._mod, (b, cap, r) => this._raw.swmm_ptrace_crs(h, b, cap, r), check),
      resultsFrames: c.results_frames as number,
      cellCount: c.cell_count as number,
      frameCount: c.frame_count as number,
      sourceCount: c.source_count as number,
      targetCount: c.target_count as number,
      particleCount: c.particle_count as number,
      unplaced: c.unplaced as number,
      heldWarnings: c.held_warnings as number,
      hasArrivalMass: Boolean(c.has_arrival_mass),
      metresPerModelUnit: c.metres_per_model_unit as number,
      timeOriginDays: c.time_origin_days as number,
      resultsSize: c.results_size as number,
      resultsModifiedMs: c.results_modified_ms as number,
      extent: c.has_extent ? (c.extent as number[]).slice() : [],
      rangeAge: pair(c.range_age),
      rangeMass: pair(c.range_mass),
      rangeSpeed: pair(c.range_speed),
      rangeDepth: pair(c.range_depth),
      rangeConcentration: pair(c.range_concentration),
    };
  }

  /** The settings the trace was run with. */
  get settings(): ParticleSettings {
    const h = this._h;
    return withStruct(this._mod, "SWMM_ParticleSettings", (p) => {
      this._check(this._raw.swmm_ptrace_get_settings(h, p));
      return settingsFromC(readStruct(this._mod, "SWMM_ParticleSettings", p));
    });
  }

  /** The release schedule the trace was run with. */
  get schedule(): ParticleSchedule {
    const h = this._h;
    return withStruct(this._mod, "SWMM_ParticleSchedule", (p) => {
      this._check(this._raw.swmm_ptrace_get_schedule(h, p));
      return scheduleFromC(readStruct(this._mod, "SWMM_ParticleSchedule", p));
    });
  }

  /** The release sources as the user gave them. */
  get sources(): ParticleSource[] {
    const mod = this._mod;
    const h = this._h;
    const n = this._c().source_count as number;
    const out: ParticleSource[] = [];
    for (let i = 0; i < n; ++i) {
      out.push(
        withStruct(mod, "SWMM_ParticleSource", (sp) =>
          scratch(mod, 4, (countPtr) => {
            mod.HEAP32[countPtr >> 2] = 0;
            this._check(this._raw.swmm_ptrace_get_source(h, i, sp, 0, 0, countPtr));
            const count = mod.HEAP32[countPtr >> 2];
            const ring: [number, number][] = [];
            if (count) {
              const ringPtr = checkedAlloc(mod, 16 * count);
              try {
                this._check(this._raw.swmm_ptrace_get_source(h, i, sp, ringPtr, count, countPtr));
                const v = new Float64Array(mod.HEAPU8.buffer, ringPtr, 2 * count);
                for (let k = 0; k < count; ++k) ring.push([v[2 * k], v[2 * k + 1]]);
              } finally {
                mod._free(ringPtr);
              }
            }
            return sourceFromC(readStruct(mod, "SWMM_ParticleSource", sp), ring);
          }),
        ),
      );
    }
    return out;
  }

  /** The arrival targets. */
  get targets(): ArrivalTarget[] {
    const mod = this._mod;
    const h = this._h;
    const n = this._c().target_count as number;
    const out: ArrivalTarget[] = [];
    for (let i = 0; i < n; ++i) {
      out.push(
        scratch(mod, 8, (p) => {
          const req = p;
          const cnt = p + 4;
          mod.HEAPU32[req >> 2] = 0;
          mod.HEAP32[cnt >> 2] = 0;
          this._check(this._raw.swmm_ptrace_get_target(h, i, 0, 0, req, 0, 0, cnt));
          const bytes = mod.HEAPU32[req >> 2];
          const count = mod.HEAP32[cnt >> 2];
          const name = checkedAlloc(mod, Math.max(bytes, 1));
          const cells = checkedAlloc(mod, 4 * Math.max(count, 1));
          try {
            this._check(
              this._raw.swmm_ptrace_get_target(
                h,
                i,
                name,
                bytes,
                req,
                count ? cells : 0,
                count,
                cnt,
              ),
            );
            return {
              name: mod.UTF8ToString(name, bytes),
              cells: Array.from(new Int32Array(mod.HEAPU8.buffer, cells, count)),
            };
          } finally {
            mod._free(name);
            mod._free(cells);
          }
        }),
      );
    }
    return out;
  }

  /** Particles and mass each source id placed. */
  get released(): ReleaseTotal[] {
    const h = this._h;
    const [ids, counts, masses] = readColumns(
      this._mod,
      this._c().released_count as number,
      ["int", "int", "double"],
      (p, n) => this._raw.swmm_ptrace_get_released(h, p[0], p[1], p[2], n),
      (s) => this._check(s),
    );
    return ids.map((sourceId, i) => ({ sourceId, particles: counts[i], mass: masses[i] }));
  }

  /** Output frame times, days since 1899-12-30. */
  get timesDays(): Float64Array {
    const h = this._h;
    const n = this._c().frame_count as number;
    const p = checkedAlloc(this._mod, 8 * Math.max(n, 1));
    try {
      this._check(this._raw.swmm_ptrace_times(h, p, n));
      return new Float64Array(this._mod.HEAPU8.buffer, p, n).slice();
    } finally {
      this._mod._free(p);
    }
  }

  /** The results frame index each output frame was taken at. */
  get resultFrames(): Int32Array {
    const h = this._h;
    const n = this._c().frame_count as number;
    const p = checkedAlloc(this._mod, 4 * Math.max(n, 1));
    try {
      this._check(this._raw.swmm_ptrace_result_frames(h, p, n));
      return new Int32Array(this._mod.HEAPU8.buffer, p, n).slice();
    } finally {
      this._mod._free(p);
    }
  }

  /** Particle records stored for one output frame. */
  frameSize(frame: number): number {
    const h = this._h;
    return scratch(this._mod, 4, (p) => {
      this._mod.HEAP32[p >> 2] = 0;
      this._check(this._raw.swmm_ptrace_frame_size(h, frame, p));
      return this._mod.HEAP32[p >> 2];
    });
  }

  /** The particles of one output frame. */
  readFrame(frame: number): ParticleFrame {
    const mod = this._mod;
    const h = this._h;
    const n = this.frameSize(frame);
    const layout = STRUCTS.SWMM_ParticleRecord;
    const f = layout.fields;
    const out: ParticleFrame = {
      timeDays: this.timesDays[frame],
      resultFrame: this.resultFrames[frame],
      length: n,
      id: new Int32Array(n),
      source: new Int32Array(n),
      state: new Int32Array(n),
      cell: new Int32Array(n),
      x: new Float64Array(n),
      y: new Float64Array(n),
      ageS: new Float64Array(n),
      mass: new Float64Array(n),
      speedMps: new Float64Array(n),
      depthM: new Float64Array(n),
    };
    const p = checkedAlloc(mod, layout.size * Math.max(n, 1));
    try {
      scratch(mod, 4, (countPtr) => {
        mod.HEAP32[countPtr >> 2] = 0;
        this._check(this._raw.swmm_ptrace_read_frame(h, frame, n ? p : 0, n, countPtr));
      });
      const i32 = (at: number) => mod.HEAP32[at >> 2];
      const f64 = (at: number) => mod.HEAPF64[at >> 3];
      for (let k = 0; k < n; ++k) {
        const at = p + k * layout.size;
        out.id[k] = i32(at + f.id.offset);
        out.source[k] = i32(at + f.source.offset);
        out.state[k] = i32(at + f.state.offset);
        out.cell[k] = i32(at + f.cell.offset);
        out.x[k] = f64(at + f.x.offset);
        out.y[k] = f64(at + f.y.offset);
        out.ageS[k] = f64(at + f.age_s.offset);
        out.mass[k] = f64(at + f.mass.offset);
        out.speedMps[k] = f64(at + f.speed_mps.offset);
        out.depthM[k] = f64(at + f.depth_m.offset);
      }
    } finally {
      mod._free(p);
    }
    return out;
  }

  /** One output frame's concentration per cell, mass per m³ of water (0 when dry). */
  concentration(frame: number): Float32Array {
    const h = this._h;
    const n = this._c().cell_count as number;
    const p = checkedAlloc(this._mod, 4 * Math.max(n, 1));
    try {
      this._check(this._raw.swmm_ptrace_read_concentration(h, frame, p, n));
      return new Float32Array(this._mod.HEAPU8.buffer, p, n).slice();
    } finally {
      this._mod._free(p);
    }
  }

  /** The mass balance of every output frame, in frame order. */
  balance(): ParticleBalance[] {
    const h = this._h;
    const frames = this._c().frame_count as number;
    const width = 7;
    const p = checkedAlloc(this._mod, 8 * Math.max(frames * width, 1));
    try {
      this._check(this._raw.swmm_ptrace_read_balance(h, p, frames * width));
      const rows = new Float64Array(this._mod.HEAPU8.buffer, p, frames * width);
      return Array.from({ length: frames }, (_, i) =>
        balanceOf(Array.from(rows.subarray(i * width, (i + 1) * width))),
      );
    } finally {
      this._mod._free(p);
    }
  }

  /** @internal Two-phase (count, then copy) column reader. */
  private _counted(
    kinds: ("int" | "double")[],
    fill: (ptrs: number[], capacity: number, countPtr: number) => number,
  ): number[][] {
    const mod = this._mod;
    return scratch(mod, 4, (countPtr) => {
      mod.HEAP32[countPtr >> 2] = 0;
      this._check(
        fill(
          kinds.map(() => 0),
          0,
          countPtr,
        ),
      );
      const count = mod.HEAP32[countPtr >> 2];
      if (!count) return kinds.map(() => []);
      return readColumns(
        mod,
        count,
        kinds,
        (p, n) => fill(p, n, countPtr),
        (s) => this._check(s),
      );
    });
  }

  /** Mass that left through each outflow boundary edge. */
  boundaryExits(): BoundaryExit[] {
    const h = this._h;
    const [tris, edges, masses] = this._counted(["int", "int", "double"], (p, n, c) =>
      this._raw.swmm_ptrace_read_boundary_exits(h, p[0], p[1], p[2], n, c),
    );
    return tris.map((triangle, i) => ({ triangle, edge: edges[i], mass: masses[i] }));
  }

  /** Mass removed into the 1D network per cell. */
  couplingExits(): CouplingExit[] {
    const h = this._h;
    const [cells, masses] = this._counted(["int", "double"], (p, n, c) =>
      this._raw.swmm_ptrace_read_coupling_exits(h, p[0], p[1], n, c),
    );
    return cells.map((cell, i) => ({ cell, mass: masses[i] }));
  }

  /**
   * First arrival (seconds since the results start) and the mass then held, per particle,
   * for one target; NaN = never. The mass array is null for a trace written before it was
   * stored.
   */
  arrivals(target: number): [Float32Array, Float32Array | null] {
    const mod = this._mod;
    const h = this._h;
    const c = this._c();
    const n = c.particle_count as number;
    const withMass = Boolean(c.has_arrival_mass);
    const first = checkedAlloc(mod, 4 * Math.max(n, 1));
    const mass = withMass ? checkedAlloc(mod, 4 * Math.max(n, 1)) : 0;
    try {
      this._check(this._raw.swmm_ptrace_read_arrivals(h, target, n ? first : 0, n ? mass : 0, n));
      return [
        new Float32Array(mod.HEAPU8.buffer, first, n).slice(),
        withMass ? new Float32Array(mod.HEAPU8.buffer, mass, n).slice() : null,
      ];
    } finally {
      mod._free(first);
      if (mass) mod._free(mass);
    }
  }
}
