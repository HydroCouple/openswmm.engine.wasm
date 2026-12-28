/**
 * @file Solver.ts
 * @brief Main engine lifecycle controller for the OpenSWMM WASM bindings.
 *
 * @details Mirrors the Python `_solver.pyi` specification. `Solver` wraps the
 * full lifecycle of a SWMM engine context:
 *
 * ```
 * create → open → initialize → start → [step/stride …] → end → report → close → destroy
 * ```
 *
 * The class also exposes typed accessors for nodes, links, subcatchments,
 * gages, controls, forcing, transport and the 2D surface ({@link Solver.surface2d}).
 *
 * ### Virtual filesystem
 * The WASM engine uses the Emscripten MEMFS virtual filesystem. Call
 * {@link Solver.writeFile} to upload .inp, hot-start, and other files before
 * opening the engine. After the simulation you can read the .rpt/.out files
 * back with {@link Solver.readFile}.
 *
 * ### Example
 * ```ts
 * import createOpenSwmmModule from "./dist/openswmm_engine.js";
 * import { Solver } from "@hydrocouple/openswmm-engine-wasm";
 *
 * const mod = await createOpenSwmmModule();
 * const solver = new Solver(mod);
 *
 * solver.writeFile("/model.inp", inpBytes);
 * solver.open("/model.inp", "/model.rpt", "/model.out");
 * solver.initialize();
 * solver.start(true);
 *
 * while (solver.step() > 0) {
 *   const depths = solver.nodes.depths;
 *   // … react to state …
 * }
 *
 * solver.end();
 * solver.report();
 * solver.close();
 * solver.destroy();
 *
 * const rpt = solver.readFile("/model.rpt", "utf8");
 * console.log(rpt);
 * ```
 *
 * @author   Caleb Buahin <caleb.buahin@gmail.com>
 * @copyright Copyright (c) 2026 Caleb Buahin. All rights reserved.
 * @license  Apache-2.0
 */

import { BackendSolver, EngineState, FilePathRole, FlowUnits, InpProfile } from "./enums.js";
import { BadHandleError, EngineError, LifecycleError, raiseForCode } from "./errors.js";
import { Nodes } from "./Nodes.js";
import { Links } from "./Links.js";
import { Subcatchments } from "./Subcatchments.js";
import { Gages } from "./Gages.js";
import { SECONDS_PER_DAY } from "./units.js";
import { Controls } from "./Controls.js";
import {
  Transport,
  effectiveThreads,
  threadInfo,
  transportMatrix,
  type EffectiveThreads,
  type ThreadInfo,
  type TransportMatrix,
} from "./Transport.js";
import { Forcing } from "./Forcing.js";
import { Fields } from "./Fields.js";
import { Surface2D } from "./Surface2D.js";
import { Patterns, Tables } from "./Tables.js";
import type { OpenSwmmWasmModule } from "./types.js";
import { CALLBACK_SIGNATURES, type RawApi } from "./raw.js";
import {
  checkedAlloc,
  rawOf,
  scratch,
  withCString,
  withCStrings,
  withDouble,
  withDoubleInput,
  withInt,
} from "./mem.js";
import { datetimeToOadate, oadateToDatetime } from "./dates.js";
import { EventsView, SimulationOptions, UserFlags } from "./SolverViews.js";
import { Snow } from "./Snow.js";
import { Aquifers, Snowpacks } from "./NamedObjects.js";
import { InitialQuality } from "./InitialQuality.js";
import { MassBalance } from "./MassBalance.js";
import { Pollutants } from "./Pollutants.js";
import { Quality } from "./Quality.js";
import { Climate } from "./Climate.js";
import { Statistics } from "./Statistics.js";
import { Inflows } from "./Inflows.js";
import { Checkpoints } from "./Checkpoints.js";
import { RestartSettings, SaveSchedule } from "./HotStart.js";
import { Results } from "./Results.js";
import { Spatial } from "./Spatial.js";
import { ModelEditor } from "./Edit.js";
import { Infrastructure } from "./Infrastructure.js";
import { ProcessComponents } from "./ProcessComponents.js";
import { WaterAge } from "./WaterAge.js";
import { Reactions } from "./Reactions.js";
import { Heat } from "./Heat.js";
import { Coupling } from "./Coupling.js";
import { MaterialSplitParticipant, SplitParticipant } from "./Split.js";
import { PassiveExchange } from "./PassiveExchange.js";
import type { Groundwater } from "./Groundwater.js";
import type { PluginEntry } from "./ModelBuilder.js";
import { readRecord, withStruct } from "./structs.js";

/** Plugin id of the built-in GeoPackage model writer. */
const GEOPACKAGE_PLUGIN_ID = "org.hydrocouple.openswmm.plugins.geopackage";

// =============================================================================
// Solver
// =============================================================================

/**
 * Lifecycle controller for a SWMM engine instance.
 *
 * Each `Solver` manages exactly one `SWMM_Engine` handle. The handle is
 * created in the constructor and destroyed in {@link Solver.destroy} (or when
 * used as a `using` resource in environments that support the TC39
 * Explicit Resource Management proposal).
 */
export class Solver {
  /** @internal */
  private readonly _mod: OpenSwmmWasmModule;
  private readonly _raw: RawApi;

  /**
   * Opaque engine handle (integer pointer into WASM heap).
   *
   * This is the value passed as the first argument to every C API call.
   * Reading `handle` from JavaScript is possible but manipulating it
   * directly is unsupported.
   */
  private _handle: number;

  get handle(): number {
    this._assertAlive();
    return this._handle;
  }

  private _assertAlive(): void {
    if (!this._handle) {
      throw new BadHandleError(
        this._borrowed
          ? "This solver let go of its borrowed engine; wrap the engine again"
          : "Solver has been destroyed",
      );
    }
  }

  private _invalidateViews(): void {
    this._generation++;
    this.nodes.generation++;
    this.links.generation++;
    this.subcatchments.generation++;
    this.gages.generation++;
    this.tables.generation++;
    this.patterns.generation++;
  }

  // -------------------------------------------------------------------------
  // Domain collection lazily-created views
  // -------------------------------------------------------------------------

  /**
   * Node collection.
   *
   * Populated after {@link Solver.open} succeeds.
   */
  readonly nodes: Nodes;

  /**
   * Link collection.
   *
   * Populated after {@link Solver.open} succeeds.
   */
  readonly links: Links;

  /**
   * Subcatchment collection.
   *
   * Populated after {@link Solver.open} succeeds.
   */
  readonly subcatchments: Subcatchments;

  /**
   * Rain gage collection.
   *
   * Populated after {@link Solver.open} succeeds.
   */
  readonly gages: Gages;

  /**
   * Control rules collection.
   *
   * Populated after {@link Solver.open} succeeds.
   */
  readonly controls: Controls;

  /**
   * Runtime forcing interface.
   *
   * Available from {@link Solver.start} onward.
   */
  readonly forcing: Forcing;

  readonly transport: Transport;

  /**
   * 2D surface routing (Python `solver.surface2d`).
   *
   * Active once the model has a 2D mesh and {@link Solver.initialize} has
   * run; check {@link Surface2D.isActive}. Live results are read here; a
   * `[2D_OPTIONS] OUTPUT_FILE` is written to the virtual filesystem.
   */
  readonly surface2d: Surface2D;

  /**
   * Engine fields by catalog path (`"node.max_depth"`, `"link.stats.max_flow"`, ...),
   * the addressing the Python catalog, MCP server and gymnasium share.
   */
  readonly fields: Fields;

  /** Time series and curves (Python `solver.tables`). */
  readonly tables: Tables;

  /** Time patterns (Python `solver.patterns`). */
  readonly patterns: Patterns;

  /** The `[OPTIONS]` block and its typed shortcuts (Python `solver.options`). */
  readonly options: SimulationOptions;

  /** User flags (Python `solver.userflags`). */
  readonly userflags: UserFlags;

  /** The `[EVENTS]` periods (Python `solver.events`). */
  readonly events: EventsView;

  /** @internal */
  private _generation = 0;
  /** @internal The host's engine, wrapped by {@link Solver.fromHandle} without `owns`. */
  private _borrowed = false;
  /** @internal First error a JavaScript callback raised during the current native call. */
  private _callbackError: unknown = undefined;
  /** @internal Function-table slots of the registered callbacks, by kind. */
  private readonly _callbackSlots = new Map<string, number>();
  /** @internal Cleanup of the state a registered callback keeps, by kind. */
  private readonly _callbackReleases = new Map<string, () => void>();
  /** @internal Paths of the last open (Python `_inp`, `_out`). */
  private _inp = "";
  private _out = "";
  /** @internal Cached `editor` (Python `_editor`). */
  private _editor: ModelEditor | undefined;

  // -------------------------------------------------------------------------
  // Constructor
  // -------------------------------------------------------------------------

  /**
   * Create a new engine context and domain collection wrappers.
   *
   * @param mod             The Emscripten module returned by `createOpenSwmmModule()`.
   * @param existingHandle  Optional existing engine handle (e.g. from {@link ModelBuilder.toSolver}).
   *                        When provided, the solver takes ownership of this handle without
   *                        calling `swmm_engine_create`.
   * @throws {@link EngineError} if a new engine context cannot be allocated.
   */
  constructor(mod: OpenSwmmWasmModule, existingHandle?: number) {
    this._mod = mod;
    this._raw = rawOf(mod);
    let h: number;
    if (existingHandle !== undefined && existingHandle !== 0) {
      h = existingHandle;
    } else {
      h = rawOf(mod).swmm_engine_create();
      if (!h) throw new EngineError(7, "swmm_engine_create() returned NULL");
    }
    this._handle = h;
    this.nodes = new Nodes(mod, h, () => this._assertAlive(), this);
    this.links = new Links(mod, h, () => this._assertAlive(), this);
    this.subcatchments = new Subcatchments(mod, h, () => this._assertAlive(), this);
    this.gages = new Gages(mod, h, () => this._assertAlive(), this);
    this.controls = new Controls(mod, h, () => this._assertAlive());
    this.transport = new Transport(mod, h, () => this._assertAlive());
    this.forcing = new Forcing(mod, h, () => this._assertAlive());
    this.surface2d = new Surface2D(mod, h, () => this._assertAlive(), this);
    this.fields = new Fields(mod, () => this.handle);
    this.tables = new Tables(mod, h, this, () => this._assertAlive());
    this.patterns = new Patterns(mod, h, this, () => this._assertAlive());
    const host = {
      mod,
      raw: this._raw,
      solver: this as Solver,
      get handle(): number {
        return this.solver.handle;
      },
    };
    this.options = new SimulationOptions(host);
    this.userflags = new UserFlags(host);
    this.events = new EventsView(host);
  }

  /**
   * Wrap an engine that a host created (Python `Solver.from_handle`).
   *
   * With `owns: false` (the default) the solver borrows the engine: it reads and edits the
   * host's model, but the host keeps its lifecycle and its callbacks, so `create`,
   * `setLenientOpen`, the `open` calls, `initialize`, `start`, `advanceTo` (also through
   * `coupling` and `until`), `step`, `stride`, `end`, `report`, `run`, `destroy`,
   * `split.evaluate`, `checkpoints.startSession` and `checkpoints.restore`, the runoff interface
   * calls and every callback setter throw {@link LifecycleError}. {@link close} only lets go of
   * the engine and bumps {@link generation}, so views taken from the solver go stale; a `using`
   * declaration lets go of it the same way. With `owns: true` the solver runs and destroys the
   * engine like one it created.
   *
   * Unlike Python, there is no registry of the objects holding an engine (one JavaScript thread
   * drives the module): wrap each engine in one solver at a time.
   *
   * @param mod      The Emscripten module that holds the engine.
   * @param address  The host's `SWMM_Engine` pointer in that module.
   * @throws {@link BadHandleError} if `address` is 0.
   */
  static fromHandle(
    mod: OpenSwmmWasmModule,
    address: number,
    { owns = false }: { owns?: boolean } = {},
  ): Solver {
    if (!Number.isInteger(address)) throw new TypeError("address must be an integer");
    if (address <= 0) throw new BadHandleError("Engine address is null");
    const solver = new Solver(mod, address);
    solver._borrowed = !owns;
    return solver;
  }

  /** @internal Throw LifecycleError when the host owns this engine's lifecycle and callbacks. */
  _refuseBorrowed(what: string): void {
    if (this._borrowed) {
      throw new LifecycleError(
        `${what} is refused on a borrowed engine: its host owns the lifecycle and the ` +
          "callbacks; close() lets go of it",
      );
    }
  }

  // -------------------------------------------------------------------------
  // Virtual filesystem helpers
  // -------------------------------------------------------------------------

  /**
   * Write bytes or a string to the Emscripten virtual filesystem.
   *
   * @param path  Absolute path inside the WASM virtual filesystem.
   * @param data  File contents.
   */
  writeFile(path: string, data: Uint8Array | string): void {
    this._mod.FS.writeFile(path, data);
  }

  /**
   * Read a file from the virtual filesystem as a byte array.
   */
  readFile(path: string): Uint8Array;

  /**
   * Read a file from the virtual filesystem as a UTF-8 string.
   */
  readFile(path: string, encoding: "utf8"): string;

  /**
   * Read a file from the virtual filesystem.
   */
  readFile(path: string, encoding?: "utf8"): Uint8Array | string {
    if (encoding === "utf8") {
      return this._mod.FS.readFile(path, { encoding: "utf8" });
    }
    return this._mod.FS.readFile(path, { encoding: "binary" });
  }

  /** Save the currently opened model to a file in the virtual filesystem. */
  writeModel(path: string, outputPluginId = ""): void {
    this._requireIdle();
    const h = this.handle;
    const rc = this._operation(() =>
      outputPluginId
        ? this._raw.swmm_model_write_with_plugin(h, path, outputPluginId)
        : this._raw.swmm_model_write(h, path),
    );
    this._rethrowCallbackError();
    raiseForCode(rc, rc ? this._raw.swmm_get_last_error_msg(h) : undefined);
  }

  // -------------------------------------------------------------------------
  // Configuration
  // -------------------------------------------------------------------------

  /**
   * Allow the engine to continue past non-fatal parse errors.
   *
   * Must be called before {@link Solver.open}.
   *
   * @param on  `true` to enable lenient mode.
   */
  setLenientOpen(on: boolean): void {
    this._refuseBorrowed("setLenientOpen()");
    this._raw.swmm_engine_set_lenient_open(this.handle, on ? 1 : 0);
  }

  /**
   * Name the person, and any agent session acting for them, who starts this
   * run. A GeoPackage results file stores them with the run and in its
   * PROV-JSON.
   *
   * Call after {@link open} and before {@link start}; opening a model forgets
   * them, so each run names its own.
   *
   * @param author       Person responsible for the run; `""` records no one.
   * @param agentSession Script or AI agent session acting for them, if any.
   * @param app          Client that started the run, for example `"SWMM2D 2.1"`.
   * @throws {@link LifecycleError} before open, or once the run has started.
   */
  setRunActor(author: string, agentSession = "", app = ""): void {
    this._refuseBorrowed("setRunActor()");
    this._requireIdle();
    const h = this.handle;
    const rc = this._raw.swmm_engine_set_run_actor(h, author, agentSession, app);
    raiseForCode(rc, rc ? this._raw.swmm_get_last_error_msg(h) : undefined);
  }

  /**
   * Name what drives this run: a real-time controller, a script or an agent.
   * A GeoPackage results file stores it with the run, and the run's PROV-JSON
   * names it as an entity the run used. Call after {@link open} and before
   * {@link start}; opening a model forgets it, so each run names its own.
   *
   * @param name    The controller's name; `""` records nothing.
   * @param version Its version, if any.
   * @param digest  What identifies its code exactly, for example a Git commit
   *                or a file's SHA-256.
   * @param uri     Where to find it, if anywhere.
   * @throws {@link LifecycleError} before open, or once the run has started.
   */
  setRunController(name: string, version = "", digest = "", uri = ""): void {
    this._refuseBorrowed("setRunController()");
    this._requireIdle();
    const h = this.handle;
    const rc = this._raw.swmm_engine_set_run_controller(h, name, version, digest, uri);
    raiseForCode(rc, rc ? this._raw.swmm_get_last_error_msg(h) : undefined);
  }

  /**
   * Also write this run's results and report with plugin writers, for this
   * run only. The writers are not stored in the model, so the model and its
   * hash stay as they are; a role the model already gives a writer keeps it.
   * The `.out` and `.rpt` files given to {@link open} are written as well.
   *
   * Call after {@link open} and before {@link start}; opening a model forgets
   * them.
   *
   * @param outputWriter Plugin ID for the results, for example
   *                     `"org.hydrocouple.openswmm.plugins.geopackage"`; `""` adds none.
   * @param reportWriter Plugin ID for the summary statistics, if any.
   * @param path         Destination of both writers, relative to the input's
   *                     folder; `null` uses the input's name with the writer's extension.
   * @throws {@link LifecycleError} before open, or once the run has started.
   */
  setRunWriters(
    outputWriter: string,
    reportWriter: string | null = null,
    path: string | null = null,
  ): void {
    this._refuseBorrowed("setRunWriters()");
    this._requireIdle();
    const h = this.handle;
    const rc = this._raw.swmm_engine_set_run_writers(
      h,
      outputWriter,
      reportWriter ?? "",
      path ?? "",
    );
    raiseForCode(rc, rc ? this._raw.swmm_get_last_error_msg(h) : undefined);
  }

  /**
   * Write an optional series family of `[REPORT] SERIES`, for this run only.
   * The model and its hash stay as they are. Call after the model is open and
   * before {@link start}; opening a model forgets it.
   *
   * @param family `"RDII"` (RDII inflow by unit hydrograph group), `"LANDUSES"`
   *               (pollutant buildup and washoff by land use), `"INFLOWS"` (parts
   *               of a node's lateral inflow), `"NODEBALANCE"`, `"STORAGE"`,
   *               `"SETTINGS"`, `"REGIME"`, `"LINKLOSSES"`, `"LID"`, `"INLETS"`
   *               or `"SURFACE"`.
   * @throws {@link LifecycleError} before open, or once the run has started.
   */
  setRunSeries(family: string): void {
    this._refuseBorrowed("setRunSeries()");
    this._requireIdle();
    const h = this.handle;
    const rc = this._raw.swmm_engine_set_run_series(h, family);
    raiseForCode(rc, rc ? this._raw.swmm_get_last_error_msg(h) : undefined);
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /**
   * Open a SWMM model from .inp/.rpt/.out paths on the virtual filesystem.
   *
   * @param inp        Path to the SWMM input (.inp) file.
   * @param rpt        Path where the report (.rpt) file will be written.
   * @param out        Path where the binary output (.out) file will be written.
   * @param pluginLib  Optional path to a SWMM plugin library (pass `""` if none).
   *
   * @throws {@link FileError}   if any file path is inaccessible.
   * @throws {@link ParseError}  if the input file contains errors (unless
   *                              lenient mode is enabled).
   * @throws {@link LifecycleError} if the engine is not in `CREATED` state.
   */
  open(inp: string, rpt: string, out: string, pluginLib = ""): void {
    this._refuseBorrowed("open()");
    this._requireIdle();
    this._invalidateViews();
    this._inp = inp;
    this._out = out;
    const rc = this._operation(() =>
      this._raw.swmm_engine_open(this.handle, inp, rpt, out, pluginLib || null),
    );
    this._rethrowCallbackError();
    if (rc !== 0) {
      const msg = this._raw.swmm_get_last_error_msg(this.handle);
      raiseForCode(rc, msg);
    }
  }

  /**
   * Apply initial conditions to the opened model.
   *
   * @throws {@link LifecycleError} if not in `OPENED` state.
   */
  initialize(): void {
    this._refuseBorrowed("initialize()");
    this._requireIdle();
    const rc = this._operation(() => this._raw.swmm_engine_initialize(this.handle));
    this._rethrowCallbackError();
    if (rc !== 0) {
      raiseForCode(rc, this._raw.swmm_get_last_error_msg(this.handle));
    }
  }

  /**
   * Prepare the solver for time-stepping.
   *
   * @param saveResults  Write results to the binary output file (default: `true`).
   * @throws {@link LifecycleError} if not in `INITIALIZED` state.
   */
  start(saveResults = true): void {
    this._refuseBorrowed("start()");
    this._requireIdle();
    const rc = this._operation(() => this._raw.swmm_engine_start(this.handle, saveResults ? 1 : 0));
    this._rethrowCallbackError();
    if (rc !== 0) {
      raiseForCode(rc, this._raw.swmm_get_last_error_msg(this.handle));
    }
  }

  /**
   * Advance the simulation by one routing step.
   *
   * @returns Elapsed simulation time in seconds since the simulation start.
   *          Returns `0` when the simulation has reached its end time.
   *
   * @throws {@link NumericalError}  on divergence.
   * @throws {@link LifecycleError}  if not in `STARTED` or `RUNNING` state.
   */
  step(): number {
    this._refuseBorrowed("step()");
    this._requireIdle();
    const ptr = checkedAlloc(this._mod, 8);
    try {
      const rc = this._operation(() => this._raw.swmm_engine_step(this.handle, ptr));
      this._rethrowCallbackError();
      if (rc !== 0) {
        raiseForCode(rc, this._raw.swmm_get_last_error_msg(this.handle));
      }
      // Elapsed is in OA days; convert to seconds.
      return this._mod.getValue(ptr, "double") * SECONDS_PER_DAY;
    } finally {
      this._mod._free(ptr);
    }
  }

  /**
   * Advance the simulation by `nSteps` routing steps.
   *
   * @param nSteps  Number of routing steps to take.
   * @returns Elapsed simulation time in seconds after the stride.
   *          Returns `0` when the end time has been reached.
   */
  stride(nSteps: number): number {
    this._refuseBorrowed("stride()");
    this._requireIdle();
    const ptr = checkedAlloc(this._mod, 8);
    try {
      const rc = this._operation(() => this._raw.swmm_engine_stride(this.handle, nSteps, ptr));
      this._rethrowCallbackError();
      if (rc !== 0) {
        raiseForCode(rc, this._raw.swmm_get_last_error_msg(this.handle));
      }
      return this._mod.getValue(ptr, "double") * SECONDS_PER_DAY;
    } finally {
      this._mod._free(ptr);
    }
  }

  /**
   * Ask the running simulation to stop at its next step: that {@link step},
   * {@link stride} or {@link advanceTo} throws {@link EngineError} with
   * `ErrorCode.CANCELLED` before advancing and clears the request. The engine
   * stays running, so {@link end} finalizes the accepted steps and stepping may
   * resume. A callback the engine calls during a step may make this call.
   */
  requestCancel(): void {
    raiseForCode(this._raw.swmm_engine_request_cancel(this.handle));
  }

  /**
   * Finalize the simulation (compute mass balances, etc.).
   *
   * @throws {@link LifecycleError} if not in `RUNNING` or `STARTED` state.
   */
  end(): void {
    this._refuseBorrowed("end()");
    this._requireIdle();
    const rc = this._operation(() => this._raw.swmm_engine_end(this.handle));
    this._rethrowCallbackError();
    if (rc !== 0) {
      raiseForCode(rc, this._raw.swmm_get_last_error_msg(this.handle));
    }
  }

  /**
   * Write the human-readable report to the .rpt file.
   *
   * @throws {@link LifecycleError} if not in `ENDED` state.
   */
  report(): void {
    this._refuseBorrowed("report()");
    this._requireIdle();
    const rc = this._operation(() => this._raw.swmm_engine_report(this.handle));
    this._rethrowCallbackError();
    if (rc !== 0) {
      raiseForCode(rc, this._raw.swmm_get_last_error_msg(this.handle));
    }
  }

  /**
   * Release simulation memory (but keep the handle valid for re-open).
   *
   * On an engine borrowed with {@link Solver.fromHandle} this only lets go of it: the host's
   * engine stays as it is, and views taken from this solver go stale. Idempotent then.
   *
   * @throws {@link LifecycleError} if not in `ENDED` state.
   */
  close(): void {
    this._requireIdle();
    if (this._borrowed) {
      if (!this._handle) return;
      this._handle = 0;
      this._invalidateViews();
      return;
    }
    this._invalidateViews();
    const rc = this._operation(() => this._raw.swmm_engine_close(this.handle));
    this._rethrowCallbackError();
    if (rc !== 0) {
      raiseForCode(rc, this._raw.swmm_get_last_error_msg(this.handle));
    }
  }

  /**
   * Free the engine context. After calling `destroy` this `Solver` instance
   * must not be used.
   */
  destroy(): void {
    this._refuseBorrowed("destroy()");
    if (!this._handle) return;
    this._requireIdle();
    this._raw.swmm_engine_destroy(this._handle);
    this._handle = 0;
    for (const slot of this._callbackSlots.values()) this._mod.removeFunction(slot);
    this._callbackSlots.clear();
    for (const release of this._callbackReleases.values()) release();
    this._callbackReleases.clear();
    this._invalidateViews();
  }

  /**
   * Run a complete simulation from open to close in a single call.
   *
   * The engine is opened, initialized, started, stepped until completion,
   * ended, reported, and closed. The handle remains valid for inspection or
   * re-opening; call {@link Solver.destroy} when done.
   *
   * @param inp         .inp file path (virtual FS).
   * @param rpt         .rpt file path (virtual FS).
   * @param out         .out file path (virtual FS).
   * @param saveResults Write binary output (default `true`).
   * @param pluginLib   Optional plugin library path.
   */
  run(inp: string, rpt: string, out: string, saveResults = true, pluginLib = ""): void {
    this._refuseBorrowed("run()");
    let opened = false;
    try {
      this.open(inp, rpt, out, pluginLib);
      opened = true;
      this.initialize();
      this.start(saveResults);
      while (this.step() > 0) {
        /* step until completion */
      }
      this.end();
      this.report();
      this.close();
    } catch (error) {
      try {
        if (opened) this.close();
      } catch (cleanupError) {
        if (error instanceof Error) {
          error.message += `; cleanup also failed: ${String(cleanupError)}`;
        }
      } finally {
        this.destroy();
      }
      throw error;
    }
  }

  // -------------------------------------------------------------------------
  // State & time queries
  // -------------------------------------------------------------------------

  /**
   * Current lifecycle state of the engine.
   */
  get state(): EngineState {
    const ptr = checkedAlloc(this._mod, 4);
    try {
      raiseForCode(this._raw.swmm_engine_get_state(this.handle, ptr));
      return this._mod.getValue(ptr, "i32") as EngineState;
    } finally {
      this._mod._free(ptr);
    }
  }

  /** Configured simulation start (`[OPTIONS] START_DATE/TIME`, UTC wall clock). */
  get startDatetime(): Date {
    return this._oadate(this._raw.swmm_options_get_start_date);
  }
  set startDatetime(value: Date) {
    raiseForCode(this._raw.swmm_options_set_start_date(this.handle, datetimeToOadate(value)));
  }

  /** Configured simulation end (`[OPTIONS] END_DATE/TIME`). */
  get endDatetime(): Date {
    return this._oadate(this._raw.swmm_options_get_end_date);
  }
  set endDatetime(value: Date) {
    raiseForCode(this._raw.swmm_options_set_end_date(this.handle, datetimeToOadate(value)));
  }

  /** Configured report start (`[OPTIONS] REPORT_START_DATE/TIME`). */
  get reportStartDatetime(): Date {
    return this._oadate(this._raw.swmm_options_get_report_start);
  }
  set reportStartDatetime(value: Date) {
    raiseForCode(this._raw.swmm_options_set_report_start(this.handle, datetimeToOadate(value)));
  }

  /** Resolved simulation start the engine runs from (`swmm_get_start_time`). */
  get simStartTime(): Date {
    return this._oadate(this._raw.swmm_get_start_time);
  }

  /** Resolved simulation end (`swmm_get_end_time`). */
  get simEndTime(): Date {
    return this._oadate(this._raw.swmm_get_end_time);
  }

  /** @internal Read an OADate through `getter(engine, double*)`. */
  private _oadate(getter: (engine: number, out: number) => number): Date {
    return oadateToDatetime(withDouble(this._mod, (p) => getter(this.handle, p)));
  }

  /**
   * Current simulation date/time.
   * Only valid during and after the simulation loop.
   */
  get currentDatetime(): Date {
    // swmm_get_current_time reports ELAPSED SECONDS since the start, not an
    // OADate (Python's current_datetime makes the same correction).
    const ptr = checkedAlloc(this._mod, 8);
    try {
      raiseForCode(this._raw.swmm_get_current_time(this.handle, ptr));
      const elapsedSeconds = this._mod.getValue(ptr, "double");
      return new Date(this.simStartTime.getTime() + elapsedSeconds * 1000);
    } finally {
      this._mod._free(ptr);
    }
  }

  /**
   * Hydraulic routing time step (seconds).
   * Only valid after {@link Solver.initialize}.
   */
  get routingStep(): number {
    const ptr = checkedAlloc(this._mod, 8);
    try {
      raiseForCode(this._raw.swmm_get_routing_step(this.handle, ptr));
      return this._mod.getValue(ptr, "double");
    } finally {
      this._mod._free(ptr);
    }
  }

  /**
   * Flow unit system in use.
   * Only valid after {@link Solver.open}.
   */
  get flowUnits(): FlowUnits {
    const ptr = checkedAlloc(this._mod, 4);
    try {
      raiseForCode(this._raw.swmm_get_flow_units(this.handle, ptr));
      return this._mod.getValue(ptr, "i32") as FlowUnits;
    } finally {
      this._mod._free(ptr);
    }
  }

  // -------------------------------------------------------------------------
  // Error helpers
  // -------------------------------------------------------------------------

  /**
   * Return the last C API error code (0 = no error).
   */
  get lastErrorCode(): number {
    return this._raw.swmm_get_last_error(this.handle);
  }

  /**
   * Return the last C API error message string (empty if no error).
   */
  get lastErrorMessage(): string {
    return this._raw.swmm_get_last_error_msg(this.handle) ?? "";
  }

  /**
   * Translate a numeric error code to a human-readable message string.
   */
  errorMessage(code: number): string {
    return this._raw.swmm_error_message(code) ?? "";
  }

  // -------------------------------------------------------------------------
  // Python Solver members (wave A4)
  // -------------------------------------------------------------------------

  /** Model generation: bumped on open/close; views from an older generation are stale. */
  get generation(): number {
    return this._generation;
  }

  /** @internal The WASM module this solver runs in. */
  get module(): OpenSwmmWasmModule {
    return this._mod;
  }

  /** @internal Native calls in progress that can run JavaScript callbacks. */
  private _active = 0;

  /**
   * @internal Run a native call that may call back into JavaScript (Python
   * `_operation`); lifecycle calls are refused until it returns.
   */
  _operation<T>(fn: () => T): T {
    this._active++;
    try {
      return fn();
    } finally {
      this._active--;
    }
  }

  /** @internal Python `require_idle`: no lifecycle change from a native call or callback. */
  _requireIdle(): void {
    if (this._active) {
      throw new LifecycleError("Cannot change lifecycle during a native call or callback");
    }
  }

  /** @internal A structural edit happened: invalidate views, as Python's `_bump_generation`. */
  _bumpGeneration(): void {
    this._invalidateViews();
  }

  /** Snow model, UEB packs, radiation and snow state (Python `solver.snow`). */
  get snow(): Snow {
    return new Snow(this);
  }

  /** The `[AQUIFERS]` entries (Python `solver.aquifers`). */
  get aquifers(): Aquifers {
    return new Aquifers(this);
  }

  /** The `[SNOWPACKS]` entries (Python `solver.snowpacks`). */
  get snowpacks(): Snowpacks {
    return new Snowpacks(this);
  }

  /** The `[POLLUTANTS]` entries (Python `solver.pollutants`). */
  get pollutants(): Pollutants {
    return new Pollutants(this);
  }

  /** Land uses, buildup, washoff and treatment (Python `solver.quality`). */
  get quality(): Quality {
    return new Quality(this);
  }

  /** The `[INITIAL_QUALITY]` rows (Python `solver.initial_quality`). */
  get initialQuality(): InitialQuality {
    return new InitialQuality(this);
  }

  /** Continuity errors and totals (Python `solver.mass_balance`). */
  get massBalance(): MassBalance {
    return new MassBalance(this);
  }

  /** Temperature, evaporation, wind, humidity and snowmelt settings (Python `solver.climate`). */
  get climate(): Climate {
    return new Climate(this);
  }

  /** Run statistics and report summary tables (Python `solver.statistics`). */
  get statistics(): Statistics {
    return new Statistics(this);
  }

  /** External, dry-weather and RDII inflows and unit hydrographs (Python `solver.inflows`). */
  get inflows(): Inflows {
    return new Inflows(this);
  }

  /**
   * Delete objects with their references, undo recorded deletes, convert
   * types, split and fuse conduits (Python `solver.editor`).
   */
  get editor(): ModelEditor {
    this._assertAlive();
    return (this._editor ??= new ModelEditor(this));
  }

  /** The `[PROCESS_COMPONENTS]` registrations (Python `solver.process_components`). */
  get processComponents(): ProcessComponents {
    return new ProcessComponents(this);
  }

  /** Two-zone aquifer authoring and runtime snapshots (Python `solver.groundwater2d`; `surface2d.groundwater`). */
  get groundwater2d(): Groundwater {
    return this.surface2d.groundwater;
  }

  /** Heat-transport configuration and diagnostics (Python `solver.heat`). */
  get heat(): Heat {
    return new Heat(this);
  }

  /**
   * Authored frozen-ground rows as `{ name: values }`: `[FROZEN_GROUND]`
   * (subcatchments or `*`), or with `mesh` `[2D_FROZEN_GROUND]` (mesh tags or
   * `*`). Each row has ten values: thickness (m), conductivity (W/m/K), heat
   * capacity (J/m³/K), freezable water content, deep temperature (°C), deep
   * depth (m), initial temperature (°C), exponent, snow conductivity (W/m/K)
   * and snow density (kg/m³).
   */
  frozenGroundRows(mesh = false): Record<string, number[]> {
    const h = this.handle;
    const target = mesh ? 1 : 0;
    const n = withInt(this._mod, (p) => this._raw.swmm_frozen_ground_count(h, target, p));
    const values = checkedAlloc(this._mod, 80);
    try {
      const rows: Record<string, number[]> = {};
      for (let i = 0; i < n; i++) {
        const name = withCString(this._mod, 256, (buf, len) =>
          this._raw.swmm_frozen_ground_get(h, target, i, buf, len, values),
        );
        rows[name] = Array.from(this._mod.HEAPF64.subarray(values >> 3, (values >> 3) + 10));
      }
      return rows;
    } finally {
      this._mod._free(values);
    }
  }

  /**
   * Add or replace one frozen-ground row (see {@link frozenGroundRows}). The
   * row is authored input and takes effect when the model is next initialized.
   */
  setFrozenGround(name: string, values: ArrayLike<number>, mesh = false): void {
    if (values.length !== 10) throw new RangeError("a frozen-ground row has ten values");
    const h = this.handle;
    withDoubleInput(this._mod, Array.from(values), (p) =>
      this._raw.swmm_frozen_ground_set(h, mesh ? 1 : 0, name, p),
    );
  }

  /** Remove the frozen-ground row with this name. */
  removeFrozenGround(name: string, mesh = false): void {
    raiseForCode(this._raw.swmm_frozen_ground_remove(this.handle, mesh ? 1 : 0, name));
  }

  /** Runtime exchange sources, boundaries and forcing of the default provider (Python `solver.coupling`). */
  get coupling(): Coupling {
    return new Coupling(this);
  }

  /** Experimental native water peer and owned phase snapshots (Python `solver.split`). */
  get split(): SplitParticipant {
    return new SplitParticipant(this);
  }

  /** Experimental in-process material peer and schema-10 packet codec (Python `solver.material_split`). */
  get materialSplit(): MaterialSplitParticipant {
    return new MaterialSplitParticipant(this);
  }

  /** Experimental integrated passive exchange and exact V1 observations (Python `solver.passive_exchange`). */
  get passiveExchange(): PassiveExchange {
    return new PassiveExchange(this);
  }

  /** The multi-species reaction system, `[REACTION_*]` / `.rxn` (Python `solver.reactions`). */
  get reactions(): Reactions {
    return new Reactions(this);
  }

  /** The `[WATER_AGE_SOURCES]` table (Python `solver.water_age`). */
  get waterAge(): WaterAge {
    return new WaterAge(this);
  }

  /**
   * Whether the model's options are in the 1D finite volume device backend's
   * scope: `[supported, why]`, where `why` names the first option out of scope
   * and is empty when supported. A model out of scope still runs; the CPU
   * solver integrates it.
   */
  fvDeviceSupported(): [boolean, string] {
    const flag = checkedAlloc(this._mod, 4);
    try {
      this._mod.HEAP32[flag >> 2] = 0;
      const why = withCString(this._mod, 256, (buf, len) =>
        rawOf(this._mod).swmm_fv_device_supported(this.handle, flag, buf, len),
      );
      return [this._mod.HEAP32[flag >> 2] !== 0, why];
    } finally {
      this._mod._free(flag);
    }
  }

  /** Process-wide hardware and OpenMP limits (Python `solver.thread_info`). */
  get threadInfo(): ThreadInfo {
    return threadInfo(this._mod);
  }

  /** Thread team sizes for this model; 0 requests automatic selection. */
  effectiveThreads(requested = 0): EffectiveThreads {
    return effectiveThreads(this, requested);
  }

  /** Transport capability matrix keyed by domain and species class, with reasons. */
  get transportMatrix(): TransportMatrix {
    return transportMatrix(this);
  }

  /** Transects, streets, inlets, inlet placements and LIDs (Python `solver.infrastructure`). */
  get infrastructure(): Infrastructure {
    return new Infrastructure(this);
  }

  /**
   * Write the model to an OGC GeoPackage (`.gpkg`) with the built-in writer:
   * nodes, links, subcatchments and rain gages as feature layers. A `crs`
   * (e.g. `"EPSG:2284"`) is applied through `spatial.crs` first so features
   * carry that SRS; without one the model's CRS is kept.
   */
  writeGeopackage(path: string, crs: string | null = null): void {
    if (crs !== null) this.spatial.crs = crs;
    this.writeWithPlugin(path, GEOPACKAGE_PLUGIN_ID);
  }

  /** Coordinates, polygons, `[MAP]` and the CRS (Python `solver.spatial`). */
  get spatial(): Spatial {
    return new Spatial(this);
  }

  /** Engine checkpoint sessions (Python `solver.checkpoints`). */
  get checkpoints(): Checkpoints {
    return new Checkpoints(this);
  }

  /** The `[SAVE HOTSTART]` schedule (Python `solver.save_schedule`). */
  get saveSchedule(): SaveSchedule {
    return new SaveSchedule(this);
  }

  /**
   * The `[RESTART]` section (Python `solver.restart`): the saved state the run
   * starts from and where it records its own.
   */
  get restart(): RestartSettings {
    return new RestartSettings(this);
  }

  /**
   * Python's `create()`. The constructor already creates the engine, so this
   * only checks it is alive; a destroyed solver cannot be recreated (make a new one).
   */
  create(): void {
    this._refuseBorrowed("create()");
    this._assertAlive();
    this._requireIdle();
  }

  /**
   * Open only the model's metadata (no simulation state), for inspecting or
   * editing a model without running it.
   */
  openMetadata(inp: string): void {
    this._refuseBorrowed("openMetadata()");
    this._requireIdle();
    this._invalidateViews();
    this._inp = inp;
    const rc = this._operation(() => this._raw.swmm_engine_open_metadata(this.handle, inp));
    this._rethrowCallbackError();
    if (rc !== 0) raiseForCode(rc, this._raw.swmm_get_last_error_msg(this.handle));
  }

  /**
   * Open the model only as far as its simulation period: the 2D mesh and the
   * rows that address its cells are skipped, so a large 2D model opens fast.
   */
  openSimulationPeriod(inp: string): void {
    this._refuseBorrowed("openSimulationPeriod()");
    this._requireIdle();
    this._invalidateViews();
    this._inp = inp;
    const rc = this._operation(() =>
      this._raw.swmm_engine_open_simulation_period(this.handle, inp),
    );
    this._rethrowCallbackError();
    if (rc !== 0) raiseForCode(rc, this._raw.swmm_get_last_error_msg(this.handle));
  }

  /**
   * Step until the elapsed time reaches `seconds` (or the run ends).
   * @returns Elapsed seconds actually reached.
   */
  advanceTo(seconds: number): number {
    this._refuseBorrowed("advanceTo()");
    this._requireIdle();
    const ptr = checkedAlloc(this._mod, 8);
    try {
      const rc = this._operation(() => this._raw.swmm_engine_advance_to(this.handle, seconds, ptr));
      this._rethrowCallbackError();
      if (rc !== 0) raiseForCode(rc, this._raw.swmm_get_last_error_msg(this.handle));
      return this._mod.HEAPF64[ptr >> 3];
    } finally {
      this._mod._free(ptr);
    }
  }

  /** Step to the end, yielding the elapsed seconds after each routing step. */
  *steps(): Generator<number, void, undefined> {
    for (;;) {
      const elapsed = this.step();
      if (!elapsed) return;
      yield elapsed;
    }
  }

  /**
   * Step until `target`: a `Date` (UTC wall clock) or elapsed seconds from the
   * configured start. Returns the elapsed seconds reached, which is less than
   * the target when the run ends first (0 at the end, like {@link step}).
   */
  until(target: Date | number): number {
    const targetSeconds =
      target instanceof Date ? (target.getTime() - this.startDatetime.getTime()) / 1000 : target;
    if (typeof targetSeconds !== "number" || Number.isNaN(targetSeconds)) {
      throw new TypeError("until(target) expects a Date or elapsed seconds");
    }
    const now = this.elapsed;
    if (targetSeconds <= now) return now;
    for (;;) {
      const elapsed = this.step();
      if (!elapsed || elapsed >= targetSeconds) return elapsed;
    }
  }

  /** Elapsed simulation time in seconds. */
  get elapsed(): number {
    return withDouble(this._mod, (p) => this._raw.swmm_engine_get_elapsed_seconds(this.handle, p));
  }

  /** Errors recorded while opening the model (lenient open keeps going). */
  get openErrors(): string[] {
    const h = this.handle;
    const n = this._raw.swmm_get_error_count(h);
    return Array.from({ length: n }, (_, i) => this._raw.swmm_get_error_at(h, i) ?? "");
  }

  /**
   * {@link openErrors} with the input row each was raised at. An error found
   * while reading an .inp file carries its section and 1-based file line;
   * another has the section `""` and line 0.
   */
  get openErrorLocations(): InputError[] {
    const h = this.handle;
    return this.openErrors.map((message, i) =>
      scratch(this._mod, 4, (p) => {
        this._mod.HEAP32[p >> 2] = 0;
        const section = this._raw.swmm_get_error_location_at(h, i, p) ?? "";
        return { message, section, line: this._mod.HEAP32[p >> 2] };
      }),
    );
  }

  /** Warnings recorded while opening or writing the model. */
  get openWarnings(): string[] {
    const h = this.handle;
    const n = this._raw.swmm_get_warning_count(h);
    return Array.from({ length: n }, (_, i) => this._raw.swmm_get_warning_at(h, i) ?? "");
  }

  /**
   * Open result readers for this solver's files (Python `open_results`).
   * Call after {@link end}; while the engine is alive the configured 2D
   * `OUTPUT_FILE` is found automatically (relative paths resolve against the
   * input file's folder), after {@link destroy} pass `surface`. With `live`,
   * only the binary 1D output is opened, during a run. The returned
   * {@link Results} owns its readers and is closed separately.
   */
  openResults({
    surface,
    live = false,
  }: { surface?: string | null; live?: boolean } = {}): Results {
    this._requireIdle();
    let surfacePath = surface ?? null;
    if (this._handle) {
      const state = this.state;
      if (!live && state !== EngineState.ENDED && state !== EngineState.CLOSED) {
        throw new LifecycleError(
          "Call end() before opening saved results, or use live for 1D output",
        );
      }
      if (surfacePath === null && !live) {
        let configured = "";
        try {
          const [absolute, original] = withCStrings(this._mod, 4096, 2, ([a, o], len) =>
            this._raw.swmm_file_path_get(this._handle, FilePathRole.OUTPUT_2D, "", a, len, o, len),
          );
          configured = absolute || original;
        } catch (err) {
          if (!(err instanceof EngineError)) throw err;
        }
        if (configured) {
          const slash = this._inp.lastIndexOf("/");
          const folder = slash < 0 ? "." : this._inp.slice(0, slash) || "/";
          surfacePath = configured.startsWith("/") ? configured : `${folder}/${configured}`;
        }
      }
    }
    return Results.open(this._mod, this._out || null, { surface: surfacePath, live });
  }

  /** Coordinate reference system of the model (empty when none). */
  get crs(): string {
    return withCString(this._mod, 1024, (buf, len) =>
      this._raw.swmm_get_crs(this.handle, buf, len),
    );
  }

  /**
   * True when the model has `[EVENTS]` periods. Despite the name, the engine
   * does not compare the clock with them.
   */
  get isBetweenEvents(): boolean {
    return withInt(this._mod, (p) => this._raw.swmm_is_between_events(this.handle, p)) !== 0;
  }

  /** Skip steady-state periods (`[OPTIONS] SKIP_STEADY_STATE`). */
  get steadyStateSkip(): boolean {
    return withInt(this._mod, (p) => this._raw.swmm_get_steady_state_skip(this.handle, p)) !== 0;
  }
  set steadyStateSkip(value: boolean) {
    raiseForCode(this._raw.swmm_set_steady_state_skip(this.handle, value ? 1 : 0));
  }

  /** Number of `[EVENTS]` entries. */
  get eventCount(): number {
    return withInt(this._mod, (p) => this._raw.swmm_get_event_count(this.handle, p));
  }

  /** `"US"` (CFS, GPM, MGD) or `"SI"` (CMS, LPS, MLD). */
  get unitSystem(): "US" | "SI" {
    return withInt(this._mod, (p) => this._raw.swmm_get_unit_system(this.handle, p)) === 1
      ? "SI"
      : "US";
  }

  /** Write the model to an `.inp` file (Python `write`). */
  write(path: string): void {
    this.writeModel(path);
  }

  /** Write the model through an output plugin (`""` = built-in INP writer). */
  writeWithPlugin(path: string, outputPluginId = ""): void {
    this.writeModel(path, outputPluginId);
  }

  // ---- [PLUGINS] rows --------------------------------------------------------

  /** Number of `[PLUGINS]` rows on the engine. */
  pluginsCount(): number {
    return withInt(this._mod, (p) => this._raw.swmm_plugins_count(this.handle, p));
  }

  /**
   * One `[PLUGINS]` row by index.
   * @param idx Index in `[0, pluginsCount())`.
   * @returns The library path or plugin id, and its arguments as one space-joined string.
   */
  pluginGet(idx: number): PluginEntry {
    const [path, args] = withCStrings(this._mod, 1024, 2, ([p, a], len) =>
      this._raw.swmm_plugin_get(this.handle, idx, p, len, a, len),
    );
    return { path, args };
  }

  /**
   * Add a `[PLUGINS]` row, or replace the args of the row with this path or id.
   * @param pathOrId Library path, plugin id, or `id:version`.
   * @param args     Space-separated argument tokens; `""` for none.
   */
  pluginSet(pathOrId: string, args = ""): void {
    raiseForCode(this._raw.swmm_plugin_set(this.handle, pathOrId, args));
  }

  /** Remove the `[PLUGINS]` row with this path or id; nothing when there is none. */
  pluginRemove(pathOrId: string): void {
    raiseForCode(this._raw.swmm_plugin_remove(this.handle, pathOrId));
  }

  /**
   * Write FULL, OpenSWMM-legacy or stock EPA SWMM 5 input ({@link InpProfile}).
   * Conversion warnings appear in {@link openWarnings}; the model is unchanged.
   */
  writeCompat(path: string, profile: InpProfile): void {
    this._requireIdle();
    const h = this.handle;
    const rc = this._operation(() => this._raw.swmm_model_write_compat(h, path, profile));
    this._rethrowCallbackError();
    if (rc !== 0) raiseForCode(rc, this._raw.swmm_get_last_error_msg(h));
  }

  /**
   * Write the built-in INP outputs to staging paths: `mapper(finalPath, kind)`
   * (kind 0 = model, 1 = mesh, 2 = component configuration) returns where to
   * write each output, or `null` to refuse it. References stay relative to
   * `finalPath`; publishing the staged files is up to the caller. The mapper
   * must not use the engine.
   */
  writeStaged(finalPath: string, mapper: (finalPath: string, kind: number) => string | null): void {
    const mod = this._mod;
    let current = 0;
    let failure: unknown = undefined;
    const release = () => {
      if (current) mod._free(current);
      current = 0;
    };
    const slot = mod.addFunction((_user: number, pathPtr: number, kind: number) => {
      release();
      if (failure !== undefined) return 0;
      try {
        const staged = mapper(mod.UTF8ToString(pathPtr), kind);
        if (!staged) return 0;
        const bytes = mod.lengthBytesUTF8(staged) + 1;
        current = checkedAlloc(mod, bytes);
        mod.stringToUTF8(staged, current, bytes);
        return current;
      } catch (err) {
        failure = err;
        return 0;
      }
    }, "iiii");
    try {
      const h = this.handle;
      const rc = this._operation(() => this._raw.swmm_model_write_staged(h, finalPath, slot, 0));
      if (failure !== undefined) throw failure;
      this._rethrowCallbackError();
      if (rc !== 0) raiseForCode(rc, this._raw.swmm_get_last_error_msg(h));
    } finally {
      release();
      mod.removeFunction(slot);
    }
  }

  /** Open a runoff interface file to save runoff results into. */
  openRunoffInterfaceWrite(path: string): void {
    this._refuseBorrowed("openRunoffInterfaceWrite()");
    raiseForCode(this._raw.swmm_runoff_iface_open_write(this.handle, path));
  }

  /** Open a runoff interface file to route previously saved runoff. */
  openRunoffInterfaceRead(path: string): void {
    this._refuseBorrowed("openRunoffInterfaceRead()");
    raiseForCode(this._raw.swmm_runoff_iface_open_read(this.handle, path));
  }

  /** Save the current runoff step (`dt` in seconds) to the interface file. */
  saveRunoffStep(dt: number): void {
    this._refuseBorrowed("saveRunoffStep()");
    raiseForCode(this._raw.swmm_runoff_iface_save_step(this.handle, dt));
  }

  /** Read the next runoff step; false when the file has no more data. */
  readRunoffStep(): boolean {
    this._refuseBorrowed("readRunoffStep()");
    return withInt(this._mod, (p) => this._raw.swmm_runoff_iface_read_step(this.handle, p)) !== 0;
  }

  /** Close the runoff interface file. */
  closeRunoffInterface(): void {
    this._refuseBorrowed("closeRunoffInterface()");
    raiseForCode(this._raw.swmm_runoff_iface_close(this.handle));
  }

  // ---- callbacks ------------------------------------------------------------
  //
  // A callback must not throw across the engine's C++ frames, so each one is
  // wrapped: its first error is kept, later callbacks of the same native call
  // are skipped, and the error is rethrown when that call returns. `null`
  // removes the callback. Callbacks may read the model; they must not change
  // it or call back into stepping.

  /** @internal Rethrow the first error a callback raised during the last native call. */
  _rethrowCallbackError(): void {
    if (this._callbackError !== undefined) {
      const err = this._callbackError;
      this._callbackError = undefined;
      throw err;
    }
  }

  /**
   * @internal Install (or with `fn === null`, remove) one kind of callback.
   * A callback that returns a status hands `failed` back to native code when
   * it throws, or when an earlier callback of the same native call did.
   * `release` runs once the registration is replaced, removed or destroyed.
   * `check` raises for a nonzero setter code (default: the engine's last error).
   */
  _setCallback(
    kind: string,
    setter: (engine: number, fn: number, user: number) => number,
    signature: string,
    fn: ((...args: number[]) => number | void) | null,
    {
      failed,
      release,
      check,
    }: { failed?: number; release?: () => void; check?: (rc: number) => void } = {},
  ): void {
    this._refuseBorrowed(`The ${kind} callback setter`);
    this._requireIdle();
    const h = this.handle;
    const previous = this._callbackSlots.get(kind);
    let slot = 0;
    if (fn) {
      slot = this._mod.addFunction((...args: number[]) => {
        if (this._callbackError !== undefined) return failed;
        try {
          return fn(...args);
        } catch (err) {
          this._callbackError = err;
          return failed;
        }
      }, signature);
    }
    const rc = setter(h, slot, 0);
    if (rc !== 0) {
      if (slot) this._mod.removeFunction(slot);
      release?.();
      if (check) check(rc);
      raiseForCode(rc, this._raw.swmm_get_last_error_msg(h));
    }
    if (previous) this._mod.removeFunction(previous);
    this._callbackReleases.get(kind)?.();
    this._callbackReleases.delete(kind);
    if (slot) this._callbackSlots.set(kind, slot);
    else this._callbackSlots.delete(kind);
    if (slot && release) this._callbackReleases.set(kind, release);
  }

  /** `callback(elapsedFraction)` as the run progresses, fraction in [0, 1]. */
  setProgressCallback(callback: ((elapsedFraction: number) => void) | null): void {
    this._setCallback(
      "progress",
      this._raw.swmm_set_progress_callback,
      CALLBACK_SIGNATURES.SWMM_ProgressCallback,
      callback && ((_engine, fraction) => callback(fraction)),
    );
  }

  /** `callback(code, message)` for each engine warning. */
  setWarningCallback(callback: ((code: number, message: string) => void) | null): void {
    this._setCallback(
      "warning",
      this._raw.swmm_set_warning_callback,
      CALLBACK_SIGNATURES.SWMM_WarningCallback,
      callback &&
        ((_engine, code, message) =>
          callback(code, message ? this._mod.UTF8ToString(message) : "")),
    );
  }

  /** `callback(simTime, dt)` before each routing step. */
  setStepBeginCallback(callback: ((simTime: number, dt: number) => void) | null): void {
    this._setCallback(
      "stepBegin",
      this._raw.swmm_set_step_begin_callback,
      CALLBACK_SIGNATURES.SWMM_StepBeginCallback,
      callback && ((_engine, simTime, dt) => callback(simTime, dt)),
    );
  }

  /** `callback(simTime, dt)` after each routing step. */
  setStepEndCallback(callback: ((simTime: number, dt: number) => void) | null): void {
    this._setCallback(
      "stepEnd",
      this._raw.swmm_set_step_end_callback,
      CALLBACK_SIGNATURES.SWMM_StepEndCallback,
      callback && ((_engine, simTime, dt) => callback(simTime, dt)),
    );
  }

  /** `callback(phase, startSeconds, endSeconds)` for each engine phase of a step. */
  setPhaseCallback(
    callback: ((phase: number, startSeconds: number, endSeconds: number) => void) | null,
  ): void {
    this._setCallback(
      "phase",
      this._raw.swmm_set_phase_callback,
      CALLBACK_SIGNATURES.SWMM_PhaseCallback,
      callback && ((_engine, phase, start, end) => callback(phase, start, end)),
    );
  }

  // -------------------------------------------------------------------------
  // Explicit resource management (TC39 proposal Stage 3)
  // -------------------------------------------------------------------------

  /**
   * Dispose of the engine context (alias for {@link Solver.destroy}; on an engine borrowed with
   * {@link Solver.fromHandle}, {@link Solver.close}, which lets go of it).
   *
   * Enables use of `await using solver = new Solver(mod)` in TypeScript 5.2+
   * environments that support the TC39 Explicit Resource Management proposal.
   */
  [Symbol.dispose](): void {
    if (this._borrowed) this.close();
    else this.destroy();
  }
}

// =============================================================================
// Module-level functions (Python `abi_tag`, `run`, `run_with_callback`)
// =============================================================================

/** One entry of {@link Solver.openErrorLocations}. */
export interface InputError {
  readonly message: string;
  /** Section name without brackets, such as `"XSECTIONS"`; `""` when the error has no row. */
  readonly section: string;
  /** 1-based line of the input file, or 0 when the error has no row. */
  readonly line: number;
}

/** Whether a compute backend is installed and usable (Python `backend_info`). */
export interface BackendInfo {
  /** True when a run can use the backend. */
  usable: boolean;
  /** Device the backend would run on; empty when none. */
  deviceName: string;
  /** Device memory in bytes; 0 when unknown or a host backend. */
  deviceMemBytes: number;
  /** Why the backend is not usable; empty when usable. */
  reason: string;
}

/**
 * Whether a compute backend is installed and usable, without a model. `backend`
 * is a name as written in an input file (`"CPU"`, `"AUTO"`, `"OMP"`, `"CUDA"`,
 * `"HIP"`, `"SYCL"`, ...). A model that asks for an unusable backend still runs
 * on the CPU solver.
 */
export function backendInfo(
  mod: OpenSwmmWasmModule,
  solver: BackendSolver,
  backend: string,
): BackendInfo {
  // SWMM_BackendInfo on wasm32: int usable @0, char device_name[128] @4,
  // unsigned long long device_mem_bytes @136, char reason[256] @144; 400 bytes.
  const p = checkedAlloc(mod, 400);
  try {
    mod.HEAPU8.fill(0, p, p + 400);
    raiseForCode(rawOf(mod).swmm_backend_info(solver, String(backend), p));
    return {
      usable: mod.HEAP32[p >> 2] !== 0,
      deviceName: mod.UTF8ToString(p + 4, 128),
      deviceMemBytes: mod.HEAPU32[(p + 136) >> 2] + mod.HEAPU32[(p + 140) >> 2] * 2 ** 32,
      reason: mod.UTF8ToString(p + 144, 256),
    };
  } finally {
    mod._free(p);
  }
}

/** One device a GPU backend's plugin can run on (Python `GpuDevice`); from {@link gpuDevices}. */
export interface GpuDevice {
  /** Index as {@link gpuSetDevice} takes it. */
  index: number;
  /** True when the plugin can run on the device. */
  usable: boolean;
  /** Device name, such as the GPU model. */
  name: string;
  /** Device memory in bytes; 0 when unknown or a host backend. */
  memBytes: number;
  /** Architecture, such as `"8.9"` or `"gfx90a"`; empty when unknown. */
  compute: string;
  /** PCI address, such as `"0000:65:00.0"`; empty when unknown. */
  pciBusId: string;
  /** Why the device cannot be used; empty when usable. */
  reason: string;
}

/**
 * Choose the GPU device this process's device backends (CUDA, HIP, SYCL) run
 * on, as {@link gpuDevices} numbers them, or -1 for each backend's first. The
 * choice belongs to the process (here, the module instance), not to a model.
 * @throws {@link EngineError} for an index below -1.
 */
export function gpuSetDevice(mod: OpenSwmmWasmModule, index: number): void {
  raiseForCode(rawOf(mod).swmm_gpu_set_device(index));
}

/** The GPU device index this process asks for; -1 for each backend's first device. */
export function gpuDevice(mod: OpenSwmmWasmModule): number {
  return withInt(mod, (p) => rawOf(mod).swmm_gpu_get_device(p));
}

/**
 * The devices a backend's plugin sees: `backend` is `"OMP"`, `"CUDA"`, `"HIP"`
 * or `"SYCL"`, in any case. Empty when the plugin is not installed, was built
 * for another engine or sees none ({@link backendInfo} gives the reason); the
 * WebAssembly module loads no backend plugin.
 * @throws {@link EngineError} for another backend name.
 */
export function gpuDevices(mod: OpenSwmmWasmModule, backend: string): GpuDevice[] {
  const raw = rawOf(mod);
  const name = String(backend);
  const n = withInt(mod, (p) => raw.swmm_gpu_device_count(name, p));
  return Array.from({ length: n }, (_, index) =>
    withStruct(mod, "SWMM_GpuDeviceInfo", (p) => {
      raiseForCode(raw.swmm_gpu_device_info(name, index, p));
      const row = readRecord(mod, "SWMM_GpuDeviceInfo", p);
      return { index, ...row, usable: row.usable !== 0 } as unknown as GpuDevice;
    }),
  );
}

/**
 * The device index a backend's plugin runs on in this process, or -1 when no
 * run has started the backend (or it is not installed).
 * @throws {@link EngineError} for a backend name other than OMP, CUDA, HIP or SYCL.
 */
export function gpuActiveDevice(mod: OpenSwmmWasmModule, backend: string): number {
  return withInt(mod, (p) => rawOf(mod).swmm_gpu_active_device(String(backend), p));
}

/** The engine's ABI tag, the identity plugins and bindings are checked against. */
export function abiTag(mod: OpenSwmmWasmModule): string {
  return rawOf(mod).swmm_engine_abi_tag() ?? "";
}

/**
 * The engine's stable compatibility key,
 * `openswmm-engine-compat/1:<api>:<toolchain>`. It stays the same from one
 * engine version to the next until the public API or the toolchain changes.
 */
export function compatibilityKey(mod: OpenSwmmWasmModule): string {
  return rawOf(mod).swmm_engine_compatibility_key() ?? "";
}

/** Run a whole simulation from files in the virtual filesystem. */
export function run(
  mod: OpenSwmmWasmModule,
  inp: string,
  rpt: string | null = null,
  out: string | null = null,
  { pluginLib = null }: { pluginLib?: string | null } = {},
): void {
  raiseForCode(rawOf(mod).swmm_engine_run(inp, rpt, out, pluginLib));
}

/**
 * {@link run} with `callback(elapsedFraction)` as the run progresses. An error
 * the callback throws is rethrown when the run returns.
 */
export function runWithCallback(
  mod: OpenSwmmWasmModule,
  inp: string,
  rpt: string | null = null,
  out: string | null = null,
  callback: ((elapsedFraction: number) => void) | null = null,
  { pluginLib = null }: { pluginLib?: string | null } = {},
): void {
  let failure: unknown = undefined;
  const slot = callback
    ? mod.addFunction((_engine: number, fraction: number) => {
        if (failure !== undefined) return;
        try {
          callback(fraction);
        } catch (err) {
          failure = err;
        }
      }, CALLBACK_SIGNATURES.SWMM_ProgressCallback)
    : 0;
  try {
    const rc = rawOf(mod).swmm_engine_run_with_callback(inp, rpt, out, pluginLib, slot, 0);
    if (failure !== undefined) throw failure;
    raiseForCode(rc);
  } finally {
    if (slot) mod.removeFunction(slot);
  }
}
