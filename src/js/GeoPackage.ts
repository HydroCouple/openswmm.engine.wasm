/**
 * @file GeoPackage.ts
 * @brief `GeoPackage`: SWMM GeoPackage databases — simulation results,
 *        observed series and read-only SQL; `History`: the project's
 *        scenarios, revisions, edit journal and patches (Python
 *        `openswmm.engine._geopackage`).
 *
 * Paths name files in the module's file system. The module is built with
 * SQLite and the GeoPackage plugin unless configured with
 * `-DOPENSWMM_WASM_GEOPACKAGE=OFF`.
 *
 * @license  Apache-2.0
 */

import {
  ElementNotFoundError,
  GeoPackageError,
  HistoryError,
  type HistoryReason,
  LifecycleError,
  StaleObjectError,
} from "./errors.js";
import { checkedAlloc, rawOf, scratch, withCString } from "./mem.js";
import type { RawApi } from "./raw.js";
import { readRecord, type StructValue, withStruct, withStructs } from "./structs.js";
import type { OpenSwmmWasmModule } from "./types.js";

const TRANSACTION_STATE = ["No active transaction", "Transaction already active"];

/** Transaction misuse is a {@link LifecycleError}; other failures a {@link GeoPackageError}. */
function gpkgError(what: string, detail: string): Error {
  if (TRANSACTION_STATE.includes(detail)) return new LifecycleError(`${what}: ${detail}`);
  return new GeoPackageError(detail ? `${what}: ${detail}` : what);
}

/** One object a run reports; from {@link GeoPackage.resultObjects}. */
export interface ResultObjectRow {
  objectId: string;
  /** The part of the object, such as a unit hydrograph group; `null` for the object itself. */
  subId: string | null;
}

/** One variable a run reports; from {@link GeoPackage.resultVariables}. */
export interface ResultVariable {
  name: string;
  category: string;
  units: string | null;
  unitsUs: string | null;
}

/**
 * What a run was and how it ended; from {@link GeoPackage.runFacts}. Dates are
 * days since 12/30/1899, `reportStep` is seconds and the continuity errors are
 * percent. A number the file does not hold is NaN.
 */
export interface RunFacts {
  startDate: number;
  endDate: number;
  reportStep: number;
  continuityErrorRunoff: number;
  continuityErrorFlow: number;
  continuityErrorQuality: number;
  flowUnits: number | null;
  stepCount: number;
  status: string;
  engineVersion: string;
}

/** GeoPackage database access for SWMM models, results and observed data. */
export class GeoPackage {
  private readonly _raw: RawApi;
  private _handle: number;

  /**
   * Open (or create) a GeoPackage file.
   *
   * @throws {@link GeoPackageError} if the file cannot be opened.
   */
  constructor(
    /** @internal */
    readonly _mod: OpenSwmmWasmModule,
    path: string,
  ) {
    this._raw = rawOf(_mod);
    this._handle = this._raw.swmm_gpkg_open(path);
    if (!this._handle) throw gpkgError(`Failed to open GeoPackage ${path}`, "");
  }

  /** @internal */
  get _h(): number {
    if (!this._handle) throw new StaleObjectError("GeoPackage is closed");
    return this._handle;
  }

  /** Close the database; repeated calls are harmless. */
  close(): void {
    if (this._handle) {
      this._raw.swmm_gpkg_close(this._handle);
      this._handle = 0;
    }
  }

  [Symbol.dispose](): void {
    this.close();
  }

  /** The library's last error message (`""` when none). */
  get lastError(): string {
    return this._raw.swmm_gpkg_last_error(this._h) ?? "";
  }

  // ---- transactions ------------------------------------------------------------

  /** Begin a transaction for bulk operations. */
  begin(): void {
    if (this._raw.swmm_gpkg_begin(this._h) !== 0) {
      throw gpkgError("Transaction begin failed", this.lastError);
    }
  }

  commit(): void {
    if (this._raw.swmm_gpkg_commit(this._h) !== 0) {
      throw gpkgError("Transaction commit failed", this.lastError);
    }
  }

  rollback(): void {
    if (this._raw.swmm_gpkg_rollback(this._h) !== 0) {
      throw gpkgError("Transaction rollback failed", this.lastError);
    }
  }

  // ---- simulations ------------------------------------------------------------------

  simulationCount(): number {
    return this._raw.swmm_gpkg_simulation_count(this._h);
  }

  /** Every simulation id (rows that cannot be read are skipped, as in Python). */
  simulationIds(): string[] {
    const h = this._h;
    const n = this._raw.swmm_gpkg_simulation_count(h);
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
      let ok = true;
      const id = withCString(this._mod, 256, (buf, len) => {
        ok = this._raw.swmm_gpkg_simulation_id(h, i, buf, len) === 0;
        return 0;
      });
      if (ok) ids.push(id);
    }
    return ids;
  }

  /** Object counts of a simulation. */
  objectCounts(simId: string): {
    nodes: number;
    links: number;
    subcatchments: number;
    gages: number;
  } {
    const h = this._h;
    return {
      nodes: this._raw.swmm_gpkg_node_count(h, simId),
      links: this._raw.swmm_gpkg_link_count(h, simId),
      subcatchments: this._raw.swmm_gpkg_subcatch_count(h, simId),
      gages: this._raw.swmm_gpkg_gage_count(h, simId),
    };
  }

  /** Number of output variables defined. */
  variableCount(): number {
    return this._raw.swmm_gpkg_variable_count(this._h);
  }

  topologyEdgeCount(simId: string): number {
    return this._raw.swmm_gpkg_topology_edge_count(this._h, simId);
  }

  // ---- results ---------------------------------------------------------------------

  /** Records of a result series; `objType` is NODE, LINK, SUBCATCH or SYSTEM. */
  resultTsCount(simId: string, objType: string, objId: string, variable: string): number {
    return this._raw.swmm_gpkg_result_ts_count(this._h, simId, objType, objId, variable);
  }

  /**
   * A result series as `[times, values]`. `subId` names a part of the object as
   * {@link resultObjects} gives it: a unit hydrograph group for `RDII`, a land
   * use for `COVERAGE`.
   */
  readResultTs(
    simId: string,
    objType: string,
    objId: string,
    variable: string,
    subId: string | null = null,
  ): [Float64Array, Float64Array] {
    const h = this._h;
    // A part is in the run's blocks, which have every report step.
    const n = subId
      ? this._raw.swmm_gpkg_read_result_times(h, simId, 0, 0)
      : this._raw.swmm_gpkg_result_ts_count(h, simId, objType, objId, variable);
    if (n <= 0) return [new Float64Array(0), new Float64Array(0)];
    const mod = this._mod;
    const p = checkedAlloc(mod, 16 * n);
    try {
      const raw = this._raw;
      const v = p + 8 * n;
      const read = subId
        ? raw.swmm_gpkg_read_result_part_ts(h, simId, objType, objId, subId, variable, p, v, n)
        : raw.swmm_gpkg_read_result_ts(h, simId, objType, objId, variable, p, v, n);
      const count = Math.max(0, Math.min(read, n));
      return [
        new Float64Array(mod.HEAPU8.buffer, p, count).slice(),
        new Float64Array(mod.HEAPU8.buffer, p + 8 * n, count).slice(),
      ];
    } finally {
      mod._free(p);
    }
  }

  /** @internal */
  private _list<T>(
    name: string,
    struct: string,
    open: (out: number) => number,
    count: (list: number) => number,
    get: (list: number, index: number, out: number) => number,
    free: (list: number) => void,
  ): T[] {
    const mod = this._mod;
    const list = scratch(mod, 4, (p) => {
      if (open(p) !== 0) throw gpkgError(name, this.lastError);
      return mod.HEAPU32[p >> 2];
    });
    try {
      return withStruct(mod, struct, (p) =>
        Array.from({ length: count(list) }, (_, i) => {
          get(list, i, p);
          return readRecord(mod, struct, p) as T;
        }),
      );
    } finally {
      free(list);
    }
  }

  /**
   * The objects of one type a run reports, in the model's order; by ID for a
   * run stored by an engine before GeoPackage schema 1.4.0. An unknown run
   * gives an empty list.
   */
  resultObjects(simId: string, objType: string): ResultObjectRow[] {
    const raw = this._raw;
    return this._list(
      "resultObjects",
      "SWMM_GpkgResultObject",
      (out) => raw.swmm_gpkg_result_objects(this._h, simId, objType, out),
      raw.swmm_gpkg_result_object_count,
      raw.swmm_gpkg_result_object_get,
      raw.swmm_gpkg_result_objects_free,
    );
  }

  /** The variables a run reports for one object type; an unknown run gives an empty list. */
  resultVariables(simId: string, objType: string): ResultVariable[] {
    const raw = this._raw;
    return this._list(
      "resultVariables",
      "SWMM_GpkgResultVariable",
      (out) => raw.swmm_gpkg_result_variables(this._h, simId, objType, out),
      raw.swmm_gpkg_result_variable_count,
      raw.swmm_gpkg_result_variable_get,
      raw.swmm_gpkg_result_variables_free,
    );
  }

  /** @internal */
  private _doubles(name: string, n: number, read: (p: number) => number): Float64Array {
    if (n < 0) throw gpkgError(name, this.lastError);
    if (n === 0) return new Float64Array(0);
    return scratch(this._mod, 8 * n, (p) => {
      const count = read(p);
      if (count < 0) throw gpkgError(name, this.lastError);
      return new Float64Array(this._mod.HEAPU8.buffer, p, count).slice();
    });
  }

  /** A run's report dates, as days since 12/30/1899; an unknown run has none. */
  resultTimes(simId: string): Float64Array {
    const h = this._h;
    const n = this._raw.swmm_gpkg_read_result_times(h, simId, 0, 0);
    return this._doubles("resultTimes", n, (p) =>
      this._raw.swmm_gpkg_read_result_times(h, simId, p, n),
    );
  }

  /**
   * One variable of every reported object of a type at one report step (from
   * 0), in the order of {@link resultObjects}; empty when the run has no such
   * variable or step.
   */
  readResultStep(simId: string, objType: string, variable: string, step: number): Float64Array {
    const h = this._h;
    const n = this.resultObjects(simId, objType).length;
    return this._doubles("readResultStep", n, (p) =>
      this._raw.swmm_gpkg_read_result_step(h, simId, objType, variable, step, p, n),
    );
  }

  /**
   * A run's dates, report step, flow units, continuity errors and engine.
   *
   * @throws {@link GeoPackageError} if the file has no such run.
   */
  runFacts(simId: string): RunFacts {
    return withStruct(this._mod, "SWMM_GpkgRunFacts", (p) => {
      if (this._raw.swmm_gpkg_run_facts(this._h, simId, p) !== 0)
        throw gpkgError("runFacts", this.lastError);
      const f = readRecord(this._mod, "SWMM_GpkgRunFacts", p) as unknown as RunFacts;
      return { ...f, flowUnits: f.flowUnits! < 0 ? null : f.flowUnits };
    });
  }

  /**
   * The file with the 2D results a run kept beside its HDF5 results, or `null`.
   * The 2D results of any other run are in the file the model's `OUTPUT_FILE`
   * names, which each run replaces.
   */
  runSurfaceFile(simId: string): string | null {
    const h = this._h;
    const n = this._raw.swmm_gpkg_run_surface_file(h, simId, 0, 0);
    if (n < 0) throw gpkgError("runSurfaceFile", this.lastError);
    if (n === 0) return null;
    return scratch(this._mod, n + 1, (p) => {
      if (this._raw.swmm_gpkg_run_surface_file(h, simId, p, n + 1) !== n)
        throw gpkgError("runSurfaceFile", this.lastError);
      return this._mod.UTF8ToString(p);
    });
  }

  /**
   * One summary statistic; `subId` names a part as in {@link readResultTs}.
   *
   * @throws {@link ElementNotFoundError} if the summary does not exist.
   */
  readSummary(
    simId: string,
    objType: string,
    objId: string,
    variable: string,
    subId: string | null = null,
  ): number {
    const mod = this._mod;
    const p = checkedAlloc(mod, 8);
    try {
      mod.HEAPF64[p >> 3] = 0;
      const rc = subId
        ? this._raw.swmm_gpkg_read_part_summary(this._h, simId, objType, objId, subId, variable, p)
        : this._raw.swmm_gpkg_read_summary(this._h, simId, objType, objId, variable, p);
      if (rc !== 0) {
        throw new ElementNotFoundError(
          `${objType}/${objId}/${variable}`,
          `Summary not found: ${objType}/${objId}/${variable}`,
        );
      }
      return mod.HEAPF64[p >> 3];
    } finally {
      mod._free(p);
    }
  }

  // ---- observed data ----------------------------------------------------------------

  /** Create an observed series; empty optional fields are stored as none. Returns its id. */
  createObservedSeries(
    name: string,
    variable: string,
    objType = "",
    objId = "",
    source = "",
    units = "",
  ): number {
    const sid = this._raw.swmm_gpkg_create_observed_series(
      this._h,
      name,
      variable,
      objType || null,
      objId || null,
      source || null,
      units || null,
    );
    if (sid < 0) throw gpkgError("Failed to create series", this.lastError);
    return sid;
  }

  /** Write one observed value (ISO 8601 timestamp). */
  writeObservedValue(seriesId: number, timestamp: string, value: number, flag = ""): void {
    const rc = this._raw.swmm_gpkg_write_observed_value(
      this._h,
      seriesId,
      timestamp,
      value,
      flag || null,
    );
    if (rc !== 0) throw gpkgError("Write failed", this.lastError);
  }

  /** Write many observed values (wrap in {@link begin}/{@link commit} for speed). */
  writeObservedValues(
    seriesId: number,
    timestamps: readonly string[],
    values: ArrayLike<number>,
    flags: readonly string[] | null = null,
  ): void {
    const n = timestamps.length;
    const h = this._h;
    if (values.length !== n)
      throw new RangeError("timestamps and values must have the same length");
    if (flags && flags.length !== 0 && flags.length !== n) {
      throw new RangeError("flags must be empty or match the timestamp count");
    }
    if (n === 0) return;
    const mod = this._mod;
    const useFlags = !!flags && flags.length > 0;
    const strings: number[] = [];
    const text = (s: string) => {
      const bytes = mod.lengthBytesUTF8(s) + 1;
      const p = checkedAlloc(mod, bytes);
      mod.stringToUTF8(s, p, bytes);
      strings.push(p);
      return p;
    };
    const ts = checkedAlloc(mod, 4 * n);
    const fl = checkedAlloc(mod, 4 * n);
    const vs = checkedAlloc(mod, 8 * n);
    try {
      for (let i = 0; i < n; i++) {
        mod.HEAPU32[(ts >> 2) + i] = text(timestamps[i]);
        mod.HEAPU32[(fl >> 2) + i] = useFlags ? text(flags![i]) : 0;
        mod.HEAPF64[(vs >> 3) + i] = values[i];
      }
      const rc = this._raw.swmm_gpkg_write_observed_values(
        h,
        seriesId,
        ts,
        vs,
        useFlags ? fl : 0,
        n,
      );
      if (rc !== 0) throw gpkgError("Bulk write failed", this.lastError);
    } finally {
      for (const p of strings) mod._free(p);
      mod._free(ts);
      mod._free(fl);
      mod._free(vs);
    }
  }

  observedSeriesCount(): number {
    return this._raw.swmm_gpkg_observed_series_count(this._h);
  }

  observedValueCount(seriesId: number): number {
    return this._raw.swmm_gpkg_observed_value_count(this._h, seriesId);
  }

  /** An observed series as `[ISO 8601 timestamps, values]`. */
  readObservedValues(seriesId: number): [string[], Float64Array] {
    const h = this._h;
    const n = this._raw.swmm_gpkg_observed_value_count(h, seriesId);
    if (n <= 0) return [[], new Float64Array(0)];
    const tsLen = 32;
    const mod = this._mod;
    const ts = checkedAlloc(mod, n * tsLen);
    const vs = checkedAlloc(mod, 8 * n);
    try {
      mod.HEAPU8.fill(0, ts, ts + n * tsLen);
      const read = Math.max(
        0,
        Math.min(this._raw.swmm_gpkg_read_observed_values(h, seriesId, ts, tsLen, vs, n), n),
      );
      return [
        Array.from({ length: read }, (_, i) => mod.UTF8ToString(ts + i * tsLen, tsLen)),
        new Float64Array(mod.HEAPU8.buffer, vs, read).slice(),
      ];
    } finally {
      mod._free(ts);
      mod._free(vs);
    }
  }

  // ---- what a run kept of its controls ----------------------------------------------

  /**
   * What rules and API calls set during a run, in the order they set it.
   *
   * Rule actions with a numeric setting are always kept; curve, time-series
   * and PID actions only when the model set `RECORD_MODULATED_CONTROLS`. API
   * calls are kept when they changed a value; a status is 1 open, 0 closed. A
   * file written before runs kept them gives an empty list.
   * @throws {@link GeoPackageError} when the file cannot be read.
   */
  controlActions(simId: string): ControlAction[] {
    const raw = this._raw;
    return this._rows<ControlAction>(
      "Reading control actions failed",
      "SWMM_GpkgControlAction",
      (out) => raw.swmm_gpkg_control_actions(this._h, simId, out),
      (list) => raw.swmm_gpkg_control_action_count(list),
      (list, i, p) => raw.swmm_gpkg_control_action_get(list, i, p),
      (list) => raw.swmm_gpkg_control_actions_free(list),
    );
  }

  /**
   * The rule changes made while a run went, in order. A run with any had its
   * model changed while it went. A file written before runs kept them gives an
   * empty list.
   * @throws {@link GeoPackageError} when the file cannot be read.
   */
  runEvents(simId: string): RunEvent[] {
    const raw = this._raw;
    return this._rows<RunEvent>(
      "Reading run events failed",
      "SWMM_GpkgRunEvent",
      (out) => raw.swmm_gpkg_run_events(this._h, simId, out),
      (list) => raw.swmm_gpkg_run_event_count(list),
      (list, i, p) => raw.swmm_gpkg_run_event_get(list, i, p),
      (list) => raw.swmm_gpkg_run_events_free(list),
    );
  }

  /** Read every `struct` row of a list handle the engine allocates, then free it. */
  private _rows<T>(
    what: string,
    struct: string,
    open: (out: number) => number,
    count: (list: number) => number,
    get: (list: number, index: number, out: number) => number,
    free: (list: number) => void,
  ): T[] {
    const mod = this._mod;
    const out = checkedAlloc(mod, 4);
    try {
      mod.HEAPU32[out >> 2] = 0;
      if (open(out) !== 0) throw gpkgError(what, this.lastError);
      const list = mod.HEAPU32[out >> 2];
      try {
        return Array.from({ length: count(list) }, (_, i) =>
          withStruct(mod, struct, (p) => {
            get(list, i, p);
            return readRecord(mod, struct, p) as unknown as T;
          }),
        );
      } finally {
        free(list);
      }
    } finally {
      mod._free(out);
    }
  }

  // ---- SQL ---------------------------------------------------------------------------

  /** First integer of a read-only SQL query. */
  queryInt(sql: string): number {
    return this._raw.swmm_gpkg_query_int(this._h, sql);
  }

  /** First number of a read-only SQL query. */
  queryDouble(sql: string): number {
    const mod = this._mod;
    const p = checkedAlloc(mod, 8);
    try {
      mod.HEAPF64[p >> 3] = 0;
      if (this._raw.swmm_gpkg_query_double(this._h, sql, p) !== 0) {
        throw gpkgError("Query failed", this.lastError);
      }
      return mod.HEAPF64[p >> 3];
    } finally {
      mod._free(p);
    }
  }

  /**
   * First value of a read-only SQL query as text; `""` for a NULL value.
   * @throws {@link GeoPackageError} when the query fails or returns no row.
   */
  queryText(sql: string): string {
    const n = this._raw.swmm_gpkg_query_text(this._h, sql, 0, 0);
    if (n < 0) throw gpkgError("Query failed", this.lastError);
    const mod = this._mod;
    const buf = checkedAlloc(mod, n + 1);
    try {
      if (this._raw.swmm_gpkg_query_text(this._h, sql, buf, n + 1) < 0) {
        throw gpkgError("Query failed", this.lastError);
      }
      return mod.UTF8ToString(buf, n);
    } finally {
      mod._free(buf);
    }
  }
}

// ---- history ---------------------------------------------------------------------------

const REASONS: Record<number, HistoryReason> = {
  [-1]: "error",
  [-2]: "not_found",
  [-3]: "ambiguous",
  [-4]: "dirty",
  [-5]: "no_working_copy",
  [-6]: "exists",
  [-7]: "invalid",
  [-8]: "corrupt",
  [-9]: "conflict",
  [-10]: "model",
};
/** Uncommitted changes on {@link History.switch}: refuse, keep as a loose revision, or drop. */
export type OnDirty = "refuse" | "park" | "discard";
/** How a patch's conflicts are handled: stop, ask ({@link PatchOptions.resolutions}) or overwrite. */
export type PatchMode = "strict" | "interactive" | "three_way" | "force";
/** The answer to one conflict: the model's value, the patch's, or another text. */
export type PatchResolution = "keep" | "take" | readonly ["value", string];

const ON_DIRTY: Record<OnDirty, number> = { refuse: 0, park: 1, discard: 2 };
const PATCH_MODES: Record<PatchMode, number> = {
  strict: 0,
  interactive: 1,
  three_way: 2,
  force: 3,
};
const CHOICES: Record<"keep" | "take", number> = { keep: 0, take: 1 };
const MERGE_CHOICES: Record<"ours" | "theirs", number> = { ours: 0, theirs: 1 };
const MERGE_CHOICE_NAMES = ["ours", "theirs", "value"] as const;
const UPDATE_METHODS: Record<UpdateMethod, number> = { rebase: 0, merge: 1 };
const UPDATE_CHOICES: Record<"scenario" | "source", number> = { scenario: 0, source: 1 };
const UPDATE_CHOICE_NAMES = ["scenario", "source", "value"] as const;
const UPDATE_OUTCOMES = ["up_to_date", "clean", "conflict", "commit_first"] as const;

/** `[minX, minY, maxX, maxY]` */
export type Extent = [number, number, number, number];

/** Who acts for the author. */
export interface HistoryActor {
  /** Script or AI agent acting for the author. */
  agentSession?: string | null;
  /** Application name and version. */
  app?: string | null;
}

/** The working copy against the revision it started from. */
export interface HistoryStatus {
  /** Current scenario; `""` when on none. */
  scenario: string;
  baseRevisionId: string;
  baseModelHash: string;
  modelHash: string;
  hasWorkingCopy: boolean;
  dirty: boolean;
  objects: number;
  added: number;
  removed: number;
  modified: number;
  moved: number;
  renamed: number;
}

/** A scenario or milestone. */
export interface HistoryRef {
  name: string;
  kind: "scenario" | "milestone";
  revisionId: string;
  description: string | null;
  createdAt: string;
  updatedAt: string;
}

/** One difference between two states of the project. */
export interface HistoryChange {
  objectKind: string;
  objectId: string;
  /** `added`, `removed`, `modified`, `moved` or `renamed`. */
  change: string;
  tableName: string | null;
  columnName: string | null;
  oldValue: string | null;
  newValue: string | null;
  renamedFrom: string | null;
  extent: Extent | null;
  displayUnits: boolean;
}

/** One entry of {@link History.log}. */
export interface Revision {
  revisionId: string;
  snapshotId: string;
  modelHash: string;
  kind: string;
  message: string | null;
  author: string | null;
  agentSession: string | null;
  app: string | null;
  createdAt: string;
  rebasedFrom: string | null;
  parents: string[];
  scenarios: string[];
  milestones: string[];
  runs: string[];
}

/** One entry of the intent journal; from {@link History.journal}. */
export interface JournalEntry {
  /** Editing session that wrote it. */
  sessionId: string;
  /** Position in the session, from 1. */
  seq: number;
  /** UTC time it was appended, ISO 8601. */
  at: string;
  /** Author. */
  actor: string;
  /** Script or AI agent acting for the author; `null` when none. */
  agentSession: string | null;
  /** The command's text, or a tool name and its arguments. */
  description: string;
  /** The objects it touched, as the JSON array of `{kind, id}` it was appended with; `null` when none. */
  objectRefs: string | null;
  /** True when the edit was undone and is in no revision. */
  undone: boolean;
  /** Revision that committed it; `null` while uncommitted. */
  revisionId: string | null;
}

/** Content kept with a revision under a kind (Python `Attachment`). */
export interface Attachment {
  revisionId: string;
  /** What the content is, for example `"view"`. */
  kind: string;
  content: string;
  /** UTC, ISO 8601. */
  createdAt: string;
  actor: string;
}

/** The header and change counts of a patch file; absent text is `""`. */
export interface PatchInfo {
  patchId: string;
  title: string;
  author: string;
  agent: string;
  created: string;
  source: string;
  fromRevision: string;
  fromModel: string;
  toRevision: string;
  toModel: string;
  schema: string;
  hashVersion: number;
  units: string;
  crs: string;
  omitted: string;
  /** The patch-id is the SHA-256 of the body. */
  verified: boolean;
  /** Number of change blocks. */
  changes: number;
  added: number;
  removed: number;
  modified: number;
  renamed: number;
  moved: number;
  replaced: number;
}

/** One change of a {@link PatchReport}. */
export interface PatchChange {
  block: number;
  objectKind: string | null;
  objectId: string | null;
  targetId: string | null;
  change: string | null;
  tableName: string | null;
  columnName: string | null;
  key: string | null;
  expected: string | null;
  target: string | null;
  patch: string | null;
  status: string | null;
  reason: string | null;
  action: string | null;
  written: string | null;
  extent: Extent | null;
}

/** What checking or applying a patch found and did. */
export interface PatchReport {
  patchId: string | null;
  title: string | null;
  clean: number;
  already: number;
  conflicts: number;
  skipped: number;
  resolved: number;
  overwritten: number;
  written: number;
  applied: boolean;
  /** Why nothing was written: `"conflict"`, `"model"` or `null`. */
  refused: string | null;
  appliedIn: string | null;
  revisionId: string | null;
  error: string | null;
  warnings: string[];
  modelErrors: string[];
  modelWarnings: string[];
  changes: PatchChange[];
}

/** What a patch holds; see {@link History.patchText}. */
export interface PatchFilter extends HistoryActor {
  /** Object kinds to keep, such as `["node", "link"]`; all when left out. */
  kinds?: readonly string[] | null;
  /** Object IDs to keep, old or new for a rename; all when left out. */
  ids?: readonly string[] | null;
  /** The newest revision's message when left out. */
  title?: string | null;
  /** The newest revision's author when left out. */
  author?: string | null;
}

/** How a patch is checked or applied. */
export interface PatchOptions {
  mode?: PatchMode;
  /** Take the patch's changes back out. */
  reverse?: boolean;
  /** CSV file of source ID and target ID. */
  idMap?: string | null;
  /** Answers by change index, from {@link History.checkPatch} (`mode: "interactive"`). */
  resolutions?: Readonly<Record<number, PatchResolution>> | ReadonlyMap<number, PatchResolution>;
}

/** Options of {@link History.applyPatch}. */
export interface ApplyPatchOptions extends PatchOptions, HistoryActor {
  /** Commit a revision of kind `patch`; needs {@link author}. */
  commit?: boolean;
  /** Its message; `Apply patch: <title>` when left out. */
  message?: string | null;
  /** Who applies it; also names the apply's journal entry. */
  author?: string | null;
}

/** One setting a rule or an API call changed during a run; see {@link GeoPackage.controlActions}. */
export interface ControlAction {
  /** 1, 2, ... in the order the actions were taken. */
  seq: number;
  /** Seconds from the start date. */
  elapsedSeconds: number;
  /** Simulation date: days since 1899-12-30. */
  date: number;
  /** The link set; `null` when unknown. */
  linkId: string | null;
  /** `"rule"` or `"api"`. */
  source: string;
  /** The rule that set it; `null` for the API. */
  ruleName: string | null;
  /** `numeric`, `curve`, `timeseries` or `pid` for a rule; `setting`, `target_setting` or `status` for the API. */
  kind: string;
  /** The setting before; a status is 1 open, 0 closed. */
  before: number;
  /** The setting after. */
  after: number;
}

/** One rule change made while a run went; see {@link GeoPackage.runEvents}. */
export interface RunEvent {
  /** 1, 2, ... in the order the calls were made. */
  seq: number;
  /** Seconds from the start date. */
  elapsedSeconds: number;
  /** Simulation date: days since 1899-12-30. */
  date: number;
  /** The API call, for example `swmm_control_add_rule`. */
  call: string;
  /** The rule's name; `null` when it has none. */
  ruleName: string | null;
  /** The rule's text before; `null` for a new rule. */
  ruleTextBefore: string | null;
  /** The rule's text after; `null` for a removed rule. */
  ruleTextAfter: string | null;
}

/** The answer to one merge conflict: the working copy's value, theirs, or another text. */
export type MergeChoice = "ours" | "theirs" | readonly ["value", string];

/** One conflict of a merge; in {@link MergeResult.conflicts}. */
export interface MergeConflict {
  /** Names the conflict to {@link History.resolve}. */
  seq: number;
  /** `node`, `link`, `subcatchment`, `curve`, `option`, `section`, ... */
  objectKind: string;
  objectId: string;
  /** Table of a value or row; `null` for a whole object. */
  tableName: string | null;
  /** Column; `null` for a whole object. */
  columnName: string | null;
  /** Key of the row within its object; `null` for none. */
  key: string | null;
  /** The common ancestor's value. */
  ancestor: string | null;
  /** The working copy's value. */
  ours: string | null;
  /** Theirs' value. */
  theirs: string | null;
  /** Why it conflicts. */
  reason: string | null;
  /** The answer given so far; `null` while open. */
  choice: "ours" | "theirs" | "value" | null;
  /** The value of a `["value", text]` answer. */
  value: string | null;
  /** Theirs can be taken; known until the merge is written. */
  canTake: boolean;
  /** A value can be given; known until the merge is written. */
  canValue: boolean;
}

/** The merge in progress; from {@link History.merge} and {@link History.resolve}. */
export interface MergeResult {
  /** The revision the working copy is based on. */
  ours: string;
  /** The revision combined into it. */
  theirs: string;
  /** Their nearest common ancestor. */
  ancestor: string;
  /** When the merge started, UTC. */
  startedAt: string;
  /** Who started it. */
  actor: string;
  /** Conflicts without an answer. */
  open: number;
  /** The combined model is in the working copy and loads. */
  written: boolean;
  /** `"conflict"` while a conflict is open, `"model"` when the combined model does not load. */
  refused: "conflict" | "model" | null;
  conflicts: MergeConflict[];
  /** Theirs' changes checked or written, as {@link History.applyPatch} reports them. */
  report: PatchReport;
}

/** How {@link History.updateFrom} carries a source's revisions into a scenario. */
export type UpdateMethod = "rebase" | "merge";
/** The answer to one conflict of an update: the scenario's value, the source's, or another text. */
export type UpdateResolution = "scenario" | "source" | readonly ["value", string];

/** One answer of {@link UpdateOptions.resolutions}. */
export interface UpdateAnswer {
  /** The scenario, by name. */
  scenario: string;
  /** Index of the conflict in that scenario's {@link UpdateScenario.changes}, from a dry run. */
  change: number;
  choice: UpdateResolution;
}

/** Options of {@link History.updateFrom}. */
export interface UpdateOptions extends HistoryActor {
  /** `"rebase"` (the default) re-applies each scenario's own changes on the source; `"merge"` combines the source's changes into it. */
  method?: UpdateMethod;
  /** Only these revisions of the source (refs); every one a scenario lacks when left out. */
  revisions?: readonly string[] | null;
  /** Also update the scenarios built on an updated one, after it. */
  includeChildren?: boolean;
  /** Report the outcomes and write nothing. */
  dryRun?: boolean;
  /** Message of every new revision; one of each when left out. */
  message?: string | null;
  /** Author of the new revisions; the engine when left out. */
  author?: string | null;
  /** Answers to conflicts a dry run with the same method and revisions reported. */
  resolutions?: readonly UpdateAnswer[];
}

/** One change of a scenario's update; in {@link UpdateScenario.changes}. */
export interface UpdateChange {
  objectKind: string;
  objectId: string;
  tableName: string | null;
  columnName: string | null;
  key: string | null;
  /** The value both started from. */
  ancestor: string | null;
  /** The source's value. */
  source: string | null;
  /** The scenario's value. */
  scenario: string | null;
  /** `clean`, `already`, `conflict` or `skip`. */
  status: string;
  /** Why it conflicts or is skipped. */
  reason: string | null;
  choice: "scenario" | "source" | "value" | null;
  /** The value of a `["value", text]` answer. */
  value: string | null;
  canKeep: boolean;
  canTake: boolean;
  canValue: boolean;
}

/** What an update did to one scenario; in {@link UpdateResult.scenarios}. */
export interface UpdateScenario {
  name: string;
  /** The scenario it is updated onto when that one is in the update too; else the source's revision it is built on. */
  builtOn: string | null;
  outcome: "up_to_date" | "clean" | "conflict" | "commit_first";
  /** Its new head; `null` when it did not move or in a dry run. */
  revisionId: string | null;
  /** Why it is a conflict or must commit first. */
  reason: string | null;
  /** Under `"rebase"` the scenario's own changes, else the source's. */
  changes: UpdateChange[];
}

/** The outcome of {@link History.updateFrom}. */
export interface UpdateResult {
  /** `"update:<n>"`, or `null` when nothing moved or in a dry run. */
  batch: string | null;
  /** Parents first. */
  scenarios: UpdateScenario[];
}

const orNull = (s: string | null | undefined) => s ?? 0;

/** `strings` as a C array of C strings around `fn`; the pointer is 0 for none. */
function withStringArray<T>(
  mod: OpenSwmmWasmModule,
  strings: readonly string[],
  fn: (ptr: number) => T,
): T {
  if (!strings.length) return fn(0);
  const ptrs = checkedAlloc(mod, 4 * strings.length);
  const owned: number[] = [];
  try {
    strings.forEach((s, i) => {
      const bytes = mod.lengthBytesUTF8(s) + 1;
      const p = checkedAlloc(mod, bytes);
      owned.push(p);
      mod.stringToUTF8(s, p, bytes);
      mod.HEAPU32[(ptrs >> 2) + i] = p;
    });
    return fn(ptrs);
  } finally {
    for (const p of owned) mod._free(p);
    mod._free(ptrs);
  }
}

/** A `SWMM_ScnActor` around `fn`. */
function withActor<T>(
  mod: OpenSwmmWasmModule,
  author: string | null | undefined,
  who: HistoryActor,
  fn: (ptr: number) => T,
): T {
  return withStruct(mod, "SWMM_ScnActor", fn, {
    author: orNull(author),
    agent_session: orNull(who.agentSession),
    app: orNull(who.app),
  });
}

/** Read record `i` of a list handle through its C getter. */
function readRow<T>(mod: OpenSwmmWasmModule, struct: string, get: (out: number) => number): T {
  return withStruct(mod, struct, (p) => {
    get(p);
    return readRecord(mod, struct, p);
  }) as unknown as T;
}

/** The C extent fields of a change as one value. */
function foldExtent(row: Record<string, unknown>): Record<string, unknown> {
  const { hasExtent, minX, minY, maxX, maxY, ...rest } = row;
  return { ...rest, extent: hasExtent ? [minX, minY, maxX, maxY] : null };
}

const times = <T>(n: number, fn: (i: number) => T): T[] =>
  Array.from({ length: n }, (_, i) => fn(i));

/**
 * Scenarios, revisions and the edit journal of one GeoPackage project.
 *
 * Every `ref` argument takes a scenario or milestone name, a revision ID or a
 * unique prefix of one (four characters or more), or a run ID, which means the
 * revision that run used.
 *
 * ```ts
 * const gpkg = new GeoPackage(mod, "/project.gpkg");
 * const history = new History(gpkg);
 * history.commit("Upsized the trunk", "Ada Modeler");
 * history.create("option-b");
 * ```
 */
export class History {
  constructor(private readonly _gpkg: GeoPackage) {}

  private get _raw(): RawApi {
    return rawOf(this._gpkg._mod);
  }

  private _check(rc: number, what: string): number {
    if (rc < 0) {
      const detail = this._gpkg.lastError;
      throw new HistoryError(REASONS[rc] ?? "error", detail ? `${what}: ${detail}` : what);
    }
    return rc;
  }

  /** Call a function that writes a 64-character revision ID. */
  private _revisionId(what: string, call: (buf: number, size: number) => number): string {
    const mod = this._gpkg._mod;
    const buf = checkedAlloc(mod, 65);
    try {
      mod.HEAPU8[buf] = 0;
      this._check(call(buf, 65), what);
      return mod.UTF8ToString(buf, 65);
    } finally {
      mod._free(buf);
    }
  }

  /** Read every row of a list handle the engine allocates, then free it. */
  private _list<T>(
    what: string,
    open: (out: number) => number,
    read: (list: number) => T[],
    free: (list: number) => void,
  ): T[] {
    const mod = this._gpkg._mod;
    const out = checkedAlloc(mod, 4);
    try {
      mod.HEAPU32[out >> 2] = 0;
      this._check(open(out), what);
      const list = mod.HEAPU32[out >> 2];
      try {
        return read(list);
      } finally {
        free(list);
      }
    } finally {
      mod._free(out);
    }
  }

  /** Create the history tables; harmless when they exist. */
  enable(): void {
    this._check(this._raw.swmm_scn_enable(this._gpkg._h), "Enabling history failed");
  }

  /**
   * Turn the saved model and the runs of an older file into revisions.
   * @returns Revisions made; 0 when there was nothing to adopt.
   */
  adopt(): number {
    return this._check(this._raw.swmm_scn_adopt_history(this._gpkg._h), "Adopting history failed");
  }

  /** The working copy against the revision it started from. */
  status(): HistoryStatus {
    const mod = this._gpkg._mod;
    return withStruct(mod, "SWMM_ScnStatus", (p) => {
      this._check(this._raw.swmm_scn_status(this._gpkg._h, p), "Status failed");
      const row = readRecord(mod, "SWMM_ScnStatus", p);
      return { ...row, hasWorkingCopy: !!row.hasWorkingCopy, dirty: !!row.dirty };
    }) as unknown as HistoryStatus;
  }

  /**
   * Record the working copy as a revision of the current scenario.
   * @param message What changed and why, or `null`.
   * @param author  Person responsible.
   * @returns The new revision's ID; when nothing changed, the ID of the
   *          revision the working copy already equals.
   */
  commit(message: string | null, author: string, who: HistoryActor = {}): string {
    return withActor(this._gpkg._mod, author, who, (actor) =>
      this._revisionId("Commit failed", (buf, size) =>
        this._raw.swmm_scn_commit(this._gpkg._h, message, actor, buf, size),
      ),
    );
  }

  /**
   * Undo a revision: record a revision of kind `revert` that takes its
   * changes back out of the working copy.
   *
   * Nothing is written when a later change touched the same values
   * ({@link HistoryError} with reason `conflict`), when the working copy has
   * uncommitted changes (`dirty`), or for a first revision (`invalid`).
   *
   * @param message Commit message, or `null` for `Revert "<its first line>"`.
   * @returns The new revision's ID; when the working copy holds none of its
   *          changes, the ID of the working copy's base.
   */
  revert(ref: string, message: string | null, author: string, who: HistoryActor = {}): string {
    return withActor(this._gpkg._mod, author, who, (actor) =>
      this._revisionId(`Reverting ${ref} failed`, (buf, size) =>
        this._raw.swmm_scn_revert(this._gpkg._h, ref, message, actor, buf, size),
      ),
    );
  }

  /**
   * Make a revision the working copy, and its scenario current.
   * @param onDirty What to do with uncommitted changes: `"refuse"` throws
   *                {@link HistoryError} with reason `dirty`; `"park"` keeps
   *                them as a revision no scenario points at; `"discard"`
   *                drops them.
   * @param author  Who parked changes are by, as in {@link commit}; their
   *                journal entries keep their own authors. With no `author`
   *                and no `who`, they are by the newest uncommitted journal
   *                entry's author, or `openswmm.engine` when there is none.
   *                Parking with `who` but no author throws
   *                {@link HistoryError} with reason `invalid`.
   */
  switch(
    ref: string,
    onDirty: OnDirty = "refuse",
    author: string | null = null,
    who: HistoryActor = {},
  ): void {
    const code = ON_DIRTY[onDirty];
    if (code === undefined) {
      throw new RangeError(`onDirty must be one of ${Object.keys(ON_DIRTY)}, not ${onDirty}`);
    }
    const what = `Switch to ${ref} failed`;
    if (author == null && who.agentSession == null && who.app == null) {
      this._check(this._raw.swmm_scn_switch(this._gpkg._h, ref, code), what);
      return;
    }
    withActor(this._gpkg._mod, author, who, (actor) =>
      this._check(this._raw.swmm_scn_switch_as(this._gpkg._h, ref, code, actor), what),
    );
  }

  /** Start a scenario; `fromRef` is `null` for the working copy's base. */
  create(name: string, fromRef: string | null = null, description: string | null = null): void {
    this._check(
      this._raw.swmm_scn_create(this._gpkg._h, name, fromRef, description),
      `Creating scenario ${name} failed`,
    );
  }

  /** Name a revision (`null`: the working copy's base) with a milestone that never moves. */
  tag(name: string, ref: string | null = null, note: string | null = null): void {
    this._check(this._raw.swmm_scn_tag(this._gpkg._h, name, ref, note), `Tagging ${name} failed`);
  }

  /** Scenarios and milestones, by name. */
  refs(): HistoryRef[] {
    const raw = this._raw;
    const mod = this._gpkg._mod;
    return this._list(
      "Listing refs failed",
      (out) => raw.swmm_scn_refs(this._gpkg._h, out),
      (list) =>
        times(raw.swmm_scn_refs_count(list), (i) =>
          readRow<HistoryRef>(mod, "SWMM_ScnRef", (p) => raw.swmm_scn_refs_get(list, i, p)),
        ),
      (list) => raw.swmm_scn_refs_free(list),
    );
  }

  /**
   * What changed between two refs.
   * @param fromRef The older side; `null` for the working copy's base.
   * @param toRef   The newer side; `null` for the working copy.
   */
  compare(fromRef: string | null = null, toRef: string | null = null): HistoryChange[] {
    const raw = this._raw;
    const mod = this._gpkg._mod;
    return this._list(
      "Compare failed",
      (out) => raw.swmm_scn_compare(this._gpkg._h, fromRef, toRef, out),
      (list) =>
        times(raw.swmm_scn_changes_count(list), (i) => {
          const row = readRow<Record<string, unknown>>(mod, "SWMM_ScnChange", (p) =>
            raw.swmm_scn_changes_get(list, i, p),
          );
          return {
            ...foldExtent(row),
            displayUnits: !!row.displayUnits,
          } as unknown as HistoryChange;
        }),
      (list) => raw.swmm_scn_changes_free(list),
    );
  }

  /** A revision (`null`: the working copy's base) and its ancestors, newest first. */
  log(ref: string | null = null): Revision[] {
    const raw = this._raw;
    const mod = this._gpkg._mod;
    return this._list(
      "Log failed",
      (out) => raw.swmm_scn_log(this._gpkg._h, ref, out),
      (list) =>
        times(raw.swmm_scn_log_count(list), (i) => {
          const { parentCount, scenarioCount, milestoneCount, runCount, ...row } = readRow<
            Record<string, unknown>
          >(mod, "SWMM_ScnRevision", (p) => raw.swmm_scn_log_get(list, i, p));
          return {
            ...row,
            parents: times(Number(parentCount), (k) => raw.swmm_scn_log_parent(list, i, k)),
            scenarios: times(Number(scenarioCount), (k) => raw.swmm_scn_log_scenario(list, i, k)),
            milestones: times(Number(milestoneCount), (k) =>
              raw.swmm_scn_log_milestone(list, i, k),
            ),
            runs: times(Number(runCount), (k) => raw.swmm_scn_log_run(list, i, k)),
          } as unknown as Revision;
        }),
      (list) => raw.swmm_scn_log_free(list),
    );
  }

  /** The revision ID a run used, or `null` for a run of a file without history. */
  runRevision(simulationId: string): string | null {
    return (
      this._revisionId(`Run ${simulationId}`, (buf, size) =>
        this._raw.swmm_scn_run_revision(this._gpkg._h, simulationId, buf, size),
      ) || null
    );
  }

  /**
   * Keep content with a revision under a kind, such as SWMMVis's map view,
   * replacing what it had under that kind. The content is not part of the
   * model: the revision's ID and model hash do not change.
   * @param ref The revision; `null` for the working copy's base.
   */
  attach(
    kind: string,
    content: string,
    author: string,
    ref: string | null = null,
    who: HistoryActor = {},
  ): void {
    withActor(this._gpkg._mod, author, who, (p) =>
      this._check(
        this._raw.swmm_scn_attach(this._gpkg._h, ref, kind, content, p),
        `Attaching ${kind} failed`,
      ),
    );
  }

  /** The attachments of a revision (`null`: the working copy's base), by kind; `kind` picks one. */
  attachments(ref: string | null = null, kind: string | null = null): Attachment[] {
    const raw = this._raw;
    const mod = this._gpkg._mod;
    return this._list(
      "Listing attachments failed",
      (out) => raw.swmm_scn_attachments(this._gpkg._h, ref, kind, out),
      (list) =>
        times(raw.swmm_scn_attachments_count(list), (i) =>
          readRow<Attachment>(mod, "SWMM_ScnAttachment", (p) =>
            raw.swmm_scn_attachments_get(list, i, p),
          ),
        ),
      (list) => raw.swmm_scn_attachments_free(list),
    );
  }

  // ---- journal -----------------------------------------------------------------------

  /**
   * Record one edit in the journal of uncommitted changes.
   * @param session     Editing session (an undo stack).
   * @param description What the edit did, in words.
   * @param objectRefs  Objects touched, such as `{ kind: "node", id: "J1" }`;
   *                    `renamed_from` pairs a rename.
   */
  journalAppend(
    session: string,
    description: string,
    author: string,
    objectRefs: readonly Readonly<Record<string, string>>[] | null = null,
    who: HistoryActor = {},
  ): void {
    const refs = objectRefs === null ? null : JSON.stringify(objectRefs);
    withActor(this._gpkg._mod, author, who, (actor) =>
      this._check(
        this._raw.swmm_scn_journal_append(this._gpkg._h, session, description, refs, actor),
        "Journal append failed",
      ),
    );
  }

  /** Flag the newest standing entry of a session as undone; its number, or 0 when there is none. */
  journalUndo(session: string): number {
    return this._check(
      this._raw.swmm_scn_journal_undo(this._gpkg._h, session),
      "Journal undo failed",
    );
  }

  /** Clear the undone flag of a session's oldest undone entry; its number, or 0 when there is none. */
  journalRedo(session: string): number {
    return this._check(
      this._raw.swmm_scn_journal_redo(this._gpkg._h, session),
      "Journal redo failed",
    );
  }

  /** A commit message drafted from the standing uncommitted entries; `""` when none. */
  journalDraft(): string {
    return this._text("Journal draft failed", 256, (buf, size) =>
      this._raw.swmm_scn_journal_draft(this._gpkg._h, buf, size),
    );
  }

  /**
   * The journal entries of a revision, or the uncommitted ones (`null`), by
   * time, session and position, undone ones included. Each entry stays whole,
   * where {@link journalDraft} joins their descriptions.
   */
  journal(revisionId: string | null = null): JournalEntry[] {
    const raw = this._raw;
    const mod = this._gpkg._mod;
    return this._list(
      "Journal failed",
      (out) => raw.swmm_scn_journal(this._gpkg._h, revisionId, out),
      (list) =>
        times(raw.swmm_scn_journal_count(list), (i) => {
          const row = readRow<Record<string, unknown>>(mod, "SWMM_ScnJournalEntry", (p) =>
            raw.swmm_scn_journal_get(list, i, p),
          );
          return { ...row, undone: !!row.undone } as unknown as JournalEntry;
        }),
      (list) => raw.swmm_scn_journal_free(list),
    );
  }

  /** Text whose C function returns its full length: call again when it did not fit. */
  private _text(what: string, size: number, call: (buf: number, size: number) => number): string {
    const mod = this._gpkg._mod;
    for (;;) {
      const buf = checkedAlloc(mod, size);
      try {
        const n = this._check(call(buf, size), what);
        if (n < size) return mod.UTF8ToString(buf, n);
        size = n + 1;
      } finally {
        mod._free(buf);
      }
    }
  }

  // ---- patches -----------------------------------------------------------------------

  /** The C filter of `options` around `fn`. */
  private _withFilter<T>(options: PatchFilter, fn: (filter: number) => T): T {
    const mod = this._gpkg._mod;
    const { kinds, ids, title, author } = options;
    const strings: number[] = [];
    const idPtrs = ids?.length ? checkedAlloc(mod, 4 * ids.length) : 0;
    try {
      ids?.forEach((id, i) => {
        const bytes = mod.lengthBytesUTF8(id) + 1;
        const p = checkedAlloc(mod, bytes);
        strings.push(p);
        mod.stringToUTF8(id, p, bytes);
        mod.HEAPU32[(idPtrs >> 2) + i] = p;
      });
      return withActor(mod, author, options, (actor) =>
        withStruct(mod, "SWMM_ScnPatchFilter", fn, {
          kinds: kinds?.length ? kinds.join(",") : 0,
          ids: idPtrs,
          id_count: ids?.length ?? 0,
          title: orNull(title),
          who: author == null ? 0 : actor,
        }),
      );
    } finally {
      for (const p of strings) mod._free(p);
      if (idPtrs) mod._free(idPtrs);
    }
  }

  /**
   * The patch from one state of the project to another, as text.
   * @param fromRef Older state; `null` for the working copy's base.
   * @param toRef   Newer state; `null` for the working copy.
   */
  patchText(
    fromRef: string | null = null,
    toRef: string | null = null,
    options: PatchFilter = {},
  ): string {
    return this._withFilter(options, (filter) =>
      this._text("Patch failed", 64 * 1024, (buf, size) =>
        this._raw.swmm_scn_patch_text(this._gpkg._h, fromRef, toRef, filter, buf, size),
      ),
    );
  }

  /** Write the {@link patchText} of two states to a file, which is replaced. */
  patchCreate(
    path: string,
    fromRef: string | null = null,
    toRef: string | null = null,
    options: PatchFilter = {},
  ): void {
    this._withFilter(options, (filter) =>
      this._check(
        this._raw.swmm_scn_patch_create(this._gpkg._h, fromRef, toRef, filter, path),
        `Writing patch ${path} failed`,
      ),
    );
  }

  /**
   * Classify every change of a patch against the working copy; write nothing.
   * @throws {@link HistoryError} with reason `invalid` for a file that is not
   *         a patch, a patch-id that does not match its body or an unknown
   *         schema.
   */
  checkPatch(path: string, options: PatchOptions = {}): PatchReport {
    return this._patch(path, options, (o, out) =>
      this._raw.swmm_scn_patch_check(this._gpkg._h, path, o, out),
    );
  }

  /**
   * Apply a patch to the working copy.
   *
   * Writes the changes in one transaction, loads the result through the engine
   * and keeps the working copy as it was when it does not load. A refused
   * apply does not throw: it returns the report with `refused` set.
   *
   * @throws {@link HistoryError} as {@link checkPatch}; reason `dirty` when
   *         asked to commit a working copy with uncommitted changes.
   */
  applyPatch(path: string, options: ApplyPatchOptions = {}): PatchReport {
    return this._patch(path, options, (o, out) =>
      this._raw.swmm_scn_patch_apply(this._gpkg._h, path, o, out),
    );
  }

  private _patch(
    path: string,
    options: ApplyPatchOptions,
    call: (options: number, report: number) => number,
  ): PatchReport {
    const { rc, report } = patchCall(this._gpkg._mod, options, call);
    if (rc < 0 && !REFUSED.includes(rc)) this._check(rc, `Applying patch ${path} failed`);
    return report!;
  }

  // ---- merges and updates ------------------------------------------------------------

  /**
   * Combine another revision into the working copy (a three-way merge), or
   * report the merge in progress.
   *
   * A change only one side made since the common ancestor is taken, the same
   * change once; rules and text sections merge line by line. A value changed
   * both ways, an object deleted on one side and changed on the other, an
   * object added on both sides under one ID, a list changed both ways and
   * lines changed both ways are conflicts, which {@link resolve} answers. The
   * merge is kept in the file. Once no conflict is open, the combined model is
   * written to the working copy and {@link commit} makes a revision of kind
   * `merge` whose parents are the base and theirs. To give a merge up, switch
   * to the current scenario with `onDirty: "discard"`.
   *
   * @param theirs The revision to combine; `null` to report the merge in progress.
   * @returns `null` when there is nothing to combine (theirs is the working
   *          copy's base or one of its ancestors); else the merge, whose
   *          `refused` is `"conflict"` while a conflict is open and `"model"`
   *          when the combined model does not load.
   * @throws {@link HistoryError} with reason `dirty` when the working copy has
   *         uncommitted changes; `invalid` when theirs shares no history with
   *         it or changes the 2D mesh, or another merge is in progress;
   *         `not_found` with no `theirs` and no merge in progress.
   */
  merge(theirs: string | null = null): MergeResult | null {
    const raw = this._raw;
    const mod = this._gpkg._mod;
    const out = checkedAlloc(mod, 4);
    let handle = 0;
    try {
      mod.HEAPU32[out >> 2] = 0;
      const rc = raw.swmm_scn_merge(this._gpkg._h, theirs, out);
      handle = mod.HEAPU32[out >> 2];
      if (rc < 0 && !REFUSED.includes(rc)) {
        this._check(rc, theirs == null ? "Reading the merge failed" : `Combining ${theirs} failed`);
      }
      return rc === 1 ? null : readMerge(mod, handle, rc);
    } finally {
      if (handle) raw.swmm_scn_merge_free(handle);
      mod._free(out);
    }
  }

  /**
   * Answer one conflict of the merge in progress.
   *
   * @param conflict The conflict's `seq`, from {@link merge}.
   * @param choice   `"ours"` keeps the working copy's value; `"theirs"` takes
   *                 theirs (for an object deleted here, theirs' whole object);
   *                 `["value", text]` gives the value (for an object added on
   *                 both sides, a new ID for theirs').
   * @returns The merge after the answer, as {@link merge} reports it; the last
   *          answer writes the combined model.
   * @throws {@link HistoryError} with reason `invalid` for an unknown
   *         conflict, an answer the conflict cannot take or a merge already
   *         written; `not_found` with no merge in progress; `dirty` when the
   *         working copy changed during the merge.
   */
  resolve(conflict: number, choice: MergeChoice): MergeResult {
    let code: number;
    let value: string | null = null;
    if (Array.isArray(choice) && choice.length === 2 && choice[0] === "value") {
      code = 2;
      value = String(choice[1]);
    } else {
      code = MERGE_CHOICES[choice as keyof typeof MERGE_CHOICES];
      if (code === undefined) {
        throw new RangeError(
          `answer to conflict ${conflict} must be "ours", "theirs" or ["value", text], not ${String(choice)}`,
        );
      }
    }
    const rc = this._raw.swmm_scn_resolve(this._gpkg._h, conflict, code, value);
    if (rc < 0 && !REFUSED.includes(rc)) this._check(rc, `Answering conflict ${conflict} failed`);
    return this.merge() as MergeResult;
  }

  /**
   * Carry a source's revisions into the scenarios built on it.
   *
   * Each scenario gets one new revision holding the source's changes and its
   * own: under `"rebase"` its own changes are applied again on the source's
   * head (a revision of kind `rebase` that names the head it replaces); under
   * `"merge"` the source's changes are combined into it (kind `merge`, parents
   * the scenario's head and the source's). For the same answers both give one
   * model. A scenario built on another one of the update is updated after it,
   * onto its new head. A scenario with a conflict left, a model that does not
   * load, or (the open one) uncommitted changes is left as it is; the others
   * are updated, together one batch that {@link updateUndo} takes back.
   *
   * @param source  The scenario or revision to update from.
   * @param targets A scenario name, a list of them, or `null` for every
   *                scenario built on the source.
   * @throws {@link HistoryError} with reason `not_found` for an unknown source
   *         or scenario; `invalid` for a target that is no scenario or is the
   *         source, a revision the source does not hold, or an answer to a
   *         change that is no conflict (nothing is written then).
   */
  updateFrom(
    source = "Baseline",
    targets: string | readonly string[] | null = null,
    options: UpdateOptions = {},
  ): UpdateResult {
    const method = UPDATE_METHODS[options.method ?? "rebase"];
    if (method === undefined) {
      throw new RangeError(`method must be "rebase" or "merge", not ${String(options.method)}`);
    }
    const names = typeof targets === "string" ? [targets] : [...(targets ?? [])];
    const revisions = [...(options.revisions ?? [])];
    const answers = (options.resolutions ?? []).map(({ scenario, change, choice }): StructValue => {
      if (Array.isArray(choice) && choice.length === 2 && choice[0] === "value") {
        return { scenario, change, choice: 2, value: String(choice[1]) };
      }
      const code = UPDATE_CHOICES[choice as keyof typeof UPDATE_CHOICES];
      if (code === undefined) {
        throw new RangeError(
          `answer to change ${change} of ${scenario} must be "scenario", "source" or ["value", text], not ${String(choice)}`,
        );
      }
      return { scenario, change, choice: code };
    });
    const raw = this._raw;
    const mod = this._gpkg._mod;
    return withStringArray(mod, names, (targetPtr) =>
      withStringArray(mod, revisions, (revisionPtr) =>
        withActor(mod, options.author, options, (actor) =>
          withStructs(mod, "SWMM_ScnUpdateResolution", answers, (answerPtr) =>
            withStruct(
              mod,
              "SWMM_ScnUpdateOptions",
              (o) => {
                const out = checkedAlloc(mod, 4);
                let handle = 0;
                try {
                  mod.HEAPU32[out >> 2] = 0;
                  const rc = raw.swmm_scn_update_from(
                    this._gpkg._h,
                    source,
                    targetPtr,
                    names.length,
                    o,
                    out,
                  );
                  handle = mod.HEAPU32[out >> 2];
                  if (rc < 0 && rc !== -9) this._check(rc, `Updating from ${source} failed`);
                  return readUpdate(mod, handle);
                } finally {
                  if (handle) raw.swmm_scn_update_free(handle);
                  mod._free(out);
                }
              },
              {
                method,
                revisions: revisionPtr,
                revision_count: revisions.length,
                include_children: options.includeChildren ? 1 : 0,
                dry_run: options.dryRun ? 1 : 0,
                actor: options.author == null ? 0 : actor,
                batch_message: orNull(options.message),
                resolutions: answers.length ? answerPtr : 0,
                resolution_count: answers.length,
              },
            ),
          ),
        ),
      ),
    );
  }

  /**
   * Put every scenario of an update back where the update found it. The
   * update's revisions stay in the history; the pointers move back (a batch
   * `undo:<n>`), and the open scenario's working copy with them.
   *
   * @param batch The update's batch (`"update:<n>"`); `null` for the newest one not undone.
   * @throws {@link HistoryError} with reason `not_found` when there is no such
   *         update, or none left to undo; `invalid` for a batch that is no
   *         update, one undone already, or one with a scenario that moved
   *         since; `dirty` when the open scenario is one of them and has
   *         uncommitted changes.
   */
  updateUndo(batch: string | null = null): void {
    this._check(
      this._raw.swmm_scn_update_undo(this._gpkg._h, batch),
      `Undoing ${batch ?? "the last update"} failed`,
    );
  }

  // ---- export ------------------------------------------------------------------------

  /**
   * Write a revision's model, or the working copy, as an .inp file, without
   * switching to it.
   * @throws {@link HistoryError} with reason `not_found` or `ambiguous` for a
   *         reference that names no one revision; `invalid` when the model
   *         cannot be read or written.
   */
  exportInp(path: string, ref: string | null = null): void {
    this._check(
      this._raw.swmm_scn_export_inp(this._gpkg._h, ref, path),
      `Exporting ${path} failed`,
    );
  }

  /**
   * Write a W3C PROV-JSON document: a run's, or (`null`) the head revision's
   * lineage.
   * @throws {@link HistoryError} with reason `not_found` for no such run, a
   *         run that names no revision (call {@link adopt} first) or no
   *         revision yet.
   */
  exportProv(path: string, simulationId: string | null = null): void {
    this._check(
      this._raw.swmm_scn_export_prov(this._gpkg._h, simulationId, path),
      `Writing provenance ${path} failed`,
    );
  }
}

/** Results of an apply that wrote nothing and whose report says why. */
const REFUSED = [-9, -10];

function readReport(mod: OpenSwmmWasmModule, report: number): PatchReport {
  const raw = rawOf(mod);
  const { warningCount, modelErrorCount, modelWarningCount, ...row } = readRow<
    Record<string, unknown>
  >(mod, "SWMM_ScnApplySummary", (p) => raw.swmm_scn_apply_summary(report, p));
  const messages = (which: number, n: unknown) =>
    times(Number(n), (i) => raw.swmm_scn_apply_message(report, which, i));
  return {
    ...row,
    applied: !!row.applied,
    warnings: messages(0, warningCount),
    modelErrors: messages(1, modelErrorCount),
    modelWarnings: messages(2, modelWarningCount),
    changes: times(raw.swmm_scn_apply_count(report), (i) =>
      foldExtent(readRow(mod, "SWMM_ScnApplyChange", (p) => raw.swmm_scn_apply_get(report, i, p))),
    ),
  } as unknown as PatchReport;
}

/** Build the C options, check or apply a patch and read the report. */
function patchCall(
  mod: OpenSwmmWasmModule,
  options: ApplyPatchOptions,
  call: (options: number, report: number) => number,
): { rc: number; report: PatchReport | null } {
  const mode = PATCH_MODES[options.mode ?? "strict"];
  if (mode === undefined) {
    throw new RangeError(`mode must be one of ${Object.keys(PATCH_MODES)}, not ${options.mode}`);
  }
  const { resolutions = {} } = options;
  const items: [number | string, PatchResolution][] =
    resolutions instanceof Map ? [...resolutions] : Object.entries(resolutions);
  const answers = items.map(([index, choice]): StructValue => {
    if (Array.isArray(choice) && choice.length === 2 && choice[0] === "value") {
      return { change: Number(index), choice: 2, value: String(choice[1]) };
    }
    const code = CHOICES[choice as keyof typeof CHOICES];
    if (code === undefined) {
      throw new RangeError(
        `resolution for change ${index} must be "keep", "take" or ["value", text], not ${choice}`,
      );
    }
    return { change: Number(index), choice: code };
  });
  const raw = rawOf(mod);
  return withActor(mod, options.author, options, (actor) =>
    withStructs(mod, "SWMM_ScnResolution", answers, (answerPtr) =>
      withStruct(
        mod,
        "SWMM_ScnApplyOptions",
        (o) => {
          const out = checkedAlloc(mod, 4);
          let handle = 0;
          try {
            mod.HEAPU32[out >> 2] = 0;
            const rc = call(o, out);
            handle = mod.HEAPU32[out >> 2];
            return { rc, report: handle ? readReport(mod, handle) : null };
          } finally {
            if (handle) raw.swmm_scn_apply_free(handle);
            mod._free(out);
          }
        },
        {
          mode,
          reverse: options.reverse ? 1 : 0,
          id_map_path: orNull(options.idMap),
          commit: options.commit ? 1 : 0,
          message: orNull(options.message),
          who: options.author == null ? 0 : actor,
          resolutions: answers.length ? answerPtr : 0,
          resolution_count: answers.length,
        },
      ),
    ),
  );
}

function readMerge(mod: OpenSwmmWasmModule, merge: number, rc: number): MergeResult {
  const raw = rawOf(mod);
  const { conflicts: _count, ...summary } = readRow<Record<string, unknown>>(
    mod,
    "SWMM_ScnMergeSummary",
    (p) => raw.swmm_scn_merge_summary(merge, p),
  );
  const conflicts = times(raw.swmm_scn_merge_conflict_count(merge), (i) => {
    const row = readRow<Record<string, unknown>>(mod, "SWMM_ScnMergeConflict", (p) =>
      raw.swmm_scn_merge_conflict_get(merge, i, p),
    );
    return {
      ...row,
      choice: MERGE_CHOICE_NAMES[Number(row.choice)] ?? null,
      canTake: !!row.canTake,
      canValue: !!row.canValue,
    } as unknown as MergeConflict;
  });
  return {
    ...summary,
    written: !!summary.written,
    refused: rc === -9 ? "conflict" : rc === -10 ? "model" : null,
    conflicts,
    report: readReport(mod, raw.swmm_scn_merge_report(merge)),
  } as unknown as MergeResult;
}

function readUpdate(mod: OpenSwmmWasmModule, report: number): UpdateResult {
  if (!report) return { batch: null, scenarios: [] };
  const raw = rawOf(mod);
  const scenarios = times(raw.swmm_scn_update_count(report), (i) => {
    const row = readRow<Record<string, unknown>>(mod, "SWMM_ScnUpdateScenario", (p) =>
      raw.swmm_scn_update_get(report, i, p),
    );
    const changes = times(raw.swmm_scn_update_change_count(report, i), (k) => {
      const c = readRow<Record<string, unknown>>(mod, "SWMM_ScnUpdateChange", (p) =>
        raw.swmm_scn_update_change_get(report, i, k, p),
      );
      return {
        ...c,
        choice: UPDATE_CHOICE_NAMES[Number(c.choice)] ?? null,
        canKeep: !!c.canKeep,
        canTake: !!c.canTake,
        canValue: !!c.canValue,
      } as unknown as UpdateChange;
    });
    return {
      ...row,
      outcome: UPDATE_OUTCOMES[Number(row.outcome)] ?? "conflict",
      changes,
    } as unknown as UpdateScenario;
  });
  return { batch: raw.swmm_scn_update_batch(report) || null, scenarios };
}

/**
 * Read a patch file without a model.
 * @throws {@link HistoryError} with reason `invalid` when the file is not a
 *         patch (the message names the line), `error` when it cannot be read.
 */
export function inspectPatch(mod: OpenSwmmWasmModule, path: string): PatchInfo {
  return withStruct(mod, "SWMM_ScnPatchInfo", (p) => {
    const rc = rawOf(mod).swmm_scn_patch_inspect(path, p);
    const { error, ...info } = readRecord(mod, "SWMM_ScnPatchInfo", p);
    if (rc !== 0) throw new HistoryError(REASONS[rc] ?? "error", String(error));
    return { ...info, verified: !!info.verified };
  }) as unknown as PatchInfo;
}

/**
 * Apply a patch to a model kept as an .inp file.
 *
 * The model is read into a GeoPackage beside `inpOut`, patched there and
 * written back; an existing `inpOut` is kept as `<inpOut>.orig`.
 *
 * @param inpOut Where to write the patched model; `null` for `inpIn`.
 * @throws {@link HistoryError} with reason `invalid` when the model or the
 *         patch cannot be read.
 */
export function applyPatchToInp(
  mod: OpenSwmmWasmModule,
  inpIn: string,
  path: string,
  inpOut: string | null = null,
  options: PatchOptions = {},
): PatchReport {
  const { rc, report } = patchCall(mod, options, (o, out) =>
    rawOf(mod).swmm_scn_patch_apply_inp(inpIn, path, inpOut ?? inpIn, o, out),
  );
  if (rc < 0 && !REFUSED.includes(rc)) {
    throw new HistoryError(
      REASONS[rc] ?? "error",
      report?.error || `Applying patch ${path} failed`,
    );
  }
  return report!;
}

/** Register the GeoPackage plugin (Python `_geopackage.register`); empty fields are passed as none. */
export function registerGeoPackage(
  mod: OpenSwmmWasmModule,
  key = "",
  org = "",
  email = "",
  deploy = "",
): boolean {
  return (
    rawOf(mod).swmm_gpkg_register(key || null, org || null, email || null, deploy || null) !== 0
  );
}

/** Whether the GeoPackage plugin is registered (Python `_geopackage.is_registered`). */
export function isGeoPackageRegistered(mod: OpenSwmmWasmModule): boolean {
  return rawOf(mod).swmm_gpkg_is_registered() !== 0;
}
