# Changelog

All notable changes to `@hydrocouple/openswmm-engine-wasm` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The package version carries the qualifier of the `openswmm` Python package
built from the pinned engine (`tools/check_version.py`): Python
`6.0.0a4.dev2` is published here as `6.0.0-alpha.4.dev.2`. A development build
may add its own counter to a pin without one: `6.0.0a4` → `6.0.0-alpha.4.dev.3`.
Entries can be drafted with [git-cliff](https://git-cliff.org) (config: `cliff.toml`).

## [Unreleased]

The engine pin moves from 6d1a6f9e to e9f0a267. Its Python members have a
TypeScript counterpart, apart from a few that only make sense in Python and 84
that are pending: the newer project history calls and the 2D wind stress arrays,
which the raw layer reaches.

Groundwater on the 2D mesh is experimental until it has been validated: check its
results against measurements or another model before relying on them.

### Added

- Optional result series of `[REPORT] SERIES`, such as RDII by unit hydrograph
  group and pollutant washoff by land use: `solver.setRunSeries(family)`,
  `solver.statistics.reportSeries()` and `reportSeriesValues()` while a run
  goes, and `OutputReader.reportSeries()`, `reportSeriesValues(index, range?)`,
  `reportSeriesAt(period)` and `hasNodeVariable(code)` on a `.out`.
- Runs stored in a GeoPackage or an HDF5 file: `gpkg.resultObjects`,
  `resultVariables`, `resultTimes`, `readResultStep`, `runFacts` and
  `runSurfaceFile`. `readResultTs` and `readSummary` take a part of an object as
  their last argument.
- Scenario history in an `.h5` project: `GeoPackage` and `History` take a model saved as `.h5`,
  which keeps its scenarios, revisions and runs inside the one file.
- `compatibilityKey(mod)`.
- `FilePathRole.LID_REPORT_ALL`, the one detailed report file that `[REPORT] LID_REPORT`
  names for every LID unit (HydroCouple/openswmm.engine#127).
- Groundwater aquifer settings `SIGMA_LAYERS`, `TOP_LAYER`, `GW_SOLVER`,
  `GW_TOLERANCE`, `GW_CHECK_MARGIN` and `ZONE_CLOCKS`.
- Subcatchments that deliver to 2D cells (`[2D_SUBCATCHMENT_CELL_MAP]`):
  `solver.surface2d.setSubcatchCells`, `clearSubcatchCells`,
  `getSubcatchCells` and `subcatchCellRows`, and `holeCells` (`HoleCells2D`), which finds the cells
  around a building on any mesh.
- 2D rainfall by region and in bulk (HydroCouple/openswmm.engine#411).
  `solver.surface2d.rainfallTags` (`Rainfall2DTags`, `Rainfall2DRow`) is a live
  mapping of the `[2D_RAINFALL]` rows, which give the cells of a region tag
  their own gage and factor; `surface2d.forceRainfallBulk(values, idx?, options?)`
  forces every cell, or the listed ones, in one call.
- `history.attach(kind, content, author, ref?, who?)` and
  `history.attachments(ref?, kind?)` (`Attachment`) keep text with a revision,
  such as a map view.
- Merges and updates of scenario history, mirroring Python's `_geopackage`:
  `history.merge(theirs)` combines a revision into the working copy and
  `history.resolve(seq, choice)` answers one conflict (`MergeResult`,
  `MergeConflict`, `MergeChoice`); `history.updateFrom(source, targets, options)`
  carries a source's revisions into the scenarios built on it by rebase or
  merge, with a dry run and answers to conflicts, and `history.updateUndo(batch)`
  takes an update back (`UpdateResult`, `UpdateScenario`, `UpdateChange`,
  `UpdateOptions`, `UpdateAnswer`). `gpkg.controlActions(run)` and
  `gpkg.runEvents(run)` read what a run's rules and API calls set and the rule
  changes made while it ran (`ControlAction`, `RunEvent`);
  `solver.setRunController(name, version?, digest?, uri?)` names what drives a
  run, stored with its GeoPackage results. Struct fields of type `long long`
  and `int64_t` are read and written (exact to 2^53). Tests:
  `tests/wave_s.test.ts` and `tests/wave_p.test.ts` on the heap mock,
  `tests/wasm/wave_s.test.ts` and `tests/wasm/wave_p.test.ts` on the real module.
- `ParticleTracker` and `ParticleTrace` (`src/js/ParticleTracking.ts`): particle
  tracking on a saved 2D results file through the engine's
  `openswmm_particle_tracking.h` (settings, release schedule, point / segment /
  triangle / cell / polygon sources, arrival targets, `locate`, `run` with a
  cancellable progress callback and the run summary), and the `.ptrace-<n>.h5`
  trace reader (header, settings, sources, targets, released totals, frame
  times, particle frames, concentration, balance, exits, arrivals). Enums
  `ParticleDispersion`, `ParticleRelease`, `ParticleSourceKind`,
  `ParticleState`, `ParticleBalanceTerm`. Real-module test
  `tests/wasm/particle_tracking.test.ts` over the smoke 2D deck's results.
- `History.switch(ref, onDirty, author, who)` parks uncommitted changes as a
  revision by `author`, with `who.agentSession` and `who.app`, through
  `swmm_scn_switch_as`; their journal entries keep their own authors. Without
  an author or `who` it calls `swmm_scn_switch` as before.
- Wave P: `History.journal(revisionId?)` and `JournalEntry`;
  `GeoPackage.queryText`; `gpuDevices`, `gpuDevice`, `gpuSetDevice`,
  `gpuActiveDevice` and `GpuDevice` (the WebAssembly module loads no backend
  plugin, so `gpuDevices` is empty); and on `Solver`, `pluginsCount`,
  `pluginGet`, `pluginSet` and `pluginRemove` for `[PLUGINS]` rows,
  `requestCancel` (the next step throws `EngineError` with `CANCELLED`; a
  progress callback may call it) and `setRunWriters`.
- Raw bindings for the C API the new pin adds (1639 → 1647 functions, 1351 →
  1359 without the 2D headers): `swmm_scn_switch_as`, the scenario journal
  `swmm_scn_journal`, `_count`, `_get` and `_free`, `swmm_gpkg_query_text`,
  `swmm_engine_request_cancel` and `swmm_engine_set_run_writers`; the enums
  `UnitsChangeMode` and `UnitsChangeDetailKind`; and the struct layouts of
  `SWMM_ScnJournalEntry`, `SWMM_BackendInfo` and `SWMM_GpuDeviceInfo` (86 → 89).
  The catalog has 409 properties, 186 of them as fields.

- Scenario history and patches: `History` on a `GeoPackage` project (revisions,
  scenarios, milestones, the edit journal, patches, `.inp` and PROV-JSON
  export), `inspectPatch`, `applyPatchToInp`, and `HistoryError` with its
  `reason`.
- 2D mesh refinement: `RefinementForest` for meshers, and
  `refinementRows`, `setRefinement`, `refinementCheck` and
  `getNodeSpillWithheldBulk` on `Surface2D`.
- POLYGON cross-sections: `setPolygon`, `setBoundary`, `polygon` and `boundary`
  on `link.xsect`, `XSectionGeometry.fromBoundary`, `validateBoundary`,
  `boundaryErrorName`, `SectionBoundary`, `BoundaryCheck` and `GeometryError`.
- `Curve.vertices`, `addVertex` and `setVertices` for `XPOLYGON` curves, and
  `TimeSeries.quantity`.
- `Spatial.storagePolygon` and `setStoragePolygon`.
- `ModelEditor.changeFlowUnits`, which returns a `UnitsChange`.
- `Solver.setRunActor` and `Solver.openErrorLocations`.
- Guide pages for scenarios and patches and for cross-sections, and sections on
  mesh refinement and flow units, each with a script that runs.

### Changed

- `massBalance.qualityContinuityError` returns the pollutant continuity error the
  report prints (HydroCouple/openswmm.engine#488).
- `SWMM_ERR_GEOMETRY` throws `GeometryError`, a subclass of `EngineError`,
  instead of `EngineError` itself, and `CrossSection.geomLabels` names the
  parameters of a `POLYGON` section.
- Releases also check the submodule pin, the Python surface and the host-compiled
  signatures, and run the real-module tests. A weekly workflow reports when the
  engine's API has moved past the pin.

## [6.0.0-alpha.4.dev.6]

A development build from the engine pinned at 6d1a6f9e, whose Python bindings
are still `6.0.0a4`. The SWMM2D workbench vendors it; it is not published to
npm.

### Added

- Raw bindings for the C API the pin adds (1555 → 1639 functions, 1351 without
  the 2D headers; 74 → 86 struct layouts; regenerated with `npm run gen`):
  - Scenario history, `openswmm_scenario.h`: the 42 `swmm_scn_*` functions
    (enable, adopt, status, commit, switch, revert, create, tag, refs, compare,
    changes, log, run revision, the intent journal, PROV export, patches with
    their check and apply, `.inp` export) and the layouts of `SWMM_ScnActor`,
    `SWMM_ScnStatus`, `SWMM_ScnChange`, `SWMM_ScnRevision`, `SWMM_ScnRef`,
    `SWMM_ScnPatchFilter`, `SWMM_ScnPatchInfo`, `SWMM_ScnResolution`,
    `SWMM_ScnApplyOptions`, `SWMM_ScnApplySummary` and `SWMM_ScnApplyChange`.
  - 2D adaptive mesh refinement: `swmm_2d_refinement_count`, `_get`, `_set`
    and `_check` for an open model's `[2D_REFINEMENT]` rows, the standalone
    forest `swmm_2d_forest_*` (19 functions) for meshers, and the spill-cap
    statistics `swmm_2d_get_node_spill_withheld_bulk`.
  - Polygon cross-sections and section boundaries: `swmm_xsect_create_polygon`,
    `swmm_xsect_validate_boundary`, `swmm_xsect_boundary_error_name`,
    `swmm_link_get_polygon`, `swmm_link_set_polygon`,
    `swmm_link_get_section_boundary` and `swmm_link_set_section_boundary`.
  - `swmm_curve_add_vertex`, `swmm_curve_get_vertex`, `swmm_curve_set_vertices`
    and `swmm_timeseries_get_quantity`; `swmm_spatial_set_storage_polygon`,
    `swmm_spatial_get_storage_polygon_count` and
    `swmm_spatial_get_storage_polygon`; `swmm_model_change_flow_units`,
    `swmm_model_units_change_detail` and `swmm_model_units_change_detail_count`
    with the `SWMM_UnitsChangeSummary` layout; `swmm_engine_set_run_actor`;
    `swmm_get_error_location_at`.
- The enums `BoundaryCode`, `GeomChangePolicy` and `SeriesQuantity`, and the
  catalog field `table.quantity` (186 of 408 catalog properties as fields).

### Changed

- The engine pin moves from d0f2e199 to 6d1a6f9e on swmm6_rel (309 commits).
  Among what this package's users see (the engine's CHANGELOG has the rest):
  - Seven setters refuse an object of another type instead of storing nothing:
    a link's length, roughness or seepage rate when it is not a conduit, its
    crest height when it is neither a weir nor an outlet, its discharge
    coefficient on a conduit or a pump, its end contractions when it is not a
    weir, and a storage seepage rate on a node that is not a storage unit now
    throw (HydroCouple/openswmm.engine#352).
  - Editing a SHAPE curve, street or transect in an open model rebuilds the
    sections of the conduits that use it (HydroCouple/openswmm.engine#319), and
    deleting a curve that a conduit, pump, outlet, divider or storage unit uses
    is refused.
  - A GeoPackage or HDF5 model opens from a read-only folder, and the error
    message names the reason when an open fails.
  - Input errors are reported as SWMM 5 reports them, in file order with the
    line of each bad row, and rows SWMM 5 refuses are errors in OpenSWMM 6.0 too.
  - A storage unit keeps its footprint polygon from `[POLYGONS]`.
- 102 Python entries the pin adds have no TypeScript counterpart yet and are
  listed as pending in `tools/python_surface_map.json`, each with the facade
  wave that will bind it: `History`, `HistoryError`, `apply_patch_to_inp` and
  `inspect_patch` (wave S); `RefinementForest`, `ForestNode`, `ForestClosure`
  and `Surface2D.refinement_rows`, `set_refinement`, `refinement_check` and
  `get_node_spill_withheld_bulk` (wave R); `BoundaryCheck`, `SectionBoundary`,
  `XSection.polygon`, `boundary`, `set_polygon` and `set_boundary`,
  `XSectionGeometry.from_boundary`, `validate_boundary` and
  `boundary_error_name` (wave X); `Curve.vertices`, `add_vertex` and
  `set_vertices`, `TimeSeries.quantity`, `Spatial.storage_polygon` and
  `set_storage_polygon`, `ModelEditor.change_flow_units`, `UnitsChange`,
  `Solver.set_run_actor` and `GeometryError` (wave T). Their raw bindings are
  generated.

### Build

- `npm run gen`, `npm run check` and the CI drift gates fail when the engine
  submodule is not checked out at the recorded pin
  (`tools/check_submodule.py`). The generators read the checkout, not the pin,
  so a checkout behind or ahead of it would regenerate the raw layer, the field
  tables and the Python surface fixture for the wrong engine.
- `-DOPENSWMM_WASM_GEOPACKAGE=OFF` is documented as not a supported build: the
  export lists name the `swmm_gpkg_*` and, since this pin, the `swmm_scn_*`
  functions, and the link fails without them.

## [6.0.0-alpha.4.dev.5]

A development build from the engine pinned at d0f2e199, whose Python bindings
are still `6.0.0a4`. The SWMM2D workbench vendors it; it is not published to
npm.

### Added

- TypeScript counterparts of the four Python entries 6.0.0-alpha.4.dev.4 listed
  as pending, so `tools/python_surface_map.json` has none left:
  - `Surface2D.getNodeLidState(node)` returns a node's sealed-lid state, the
    seconds it has been blown out and the seconds until it is capped again.
    `Surface2D.getNodeLidStates()` returns every node's state code.
  - `Pollutant.inflowConc` reads and sets the default concentration of direct
    FLOW inflows (the `[POLLUTANTS]` Cinflow column).
  - `Solver.fromHandle(mod, address, { owns })` wraps an engine a host created.
    By default it borrows the engine, as Python's `from_handle` does: the
    lifecycle calls, the callback setters, the runoff interface,
    `split.evaluate`, `materialSplit.bind` and `checkpoints.startSession` and
    `restore` throw `LifecycleError`, and `close()` only lets go of it. With
    `owns: true` the solver runs and destroys it.

### Changed

- The engine pin moves from ebc1dbdb to d0f2e199 on swmm6_rel. The C API is
  unchanged. A 2D-coupled storage shaft whose head stays above its rim no
  longer loses the pond water it books when it falls back below the rim
  (HydroCouple/openswmm.engine#254). The Rubinato S4_1 shaft, its outfall
  28 mm above the rim, had a 1D continuity error of 22 % at the default
  `HEAD_TOLERANCE`; it is now 0.000 %.

## [6.0.0-alpha.4.dev.4]

A development build from the engine pinned at ebc1dbdb, whose Python bindings
are still `6.0.0a4`. The SWMM2D workbench vendors it; it is not published to
npm.

### Added

- Raw bindings for the C API the pin adds (1546 → 1555 functions; regenerated
  with `npm run gen`): `swmm_node_get_2d_lid_state`,
  `swmm_node_get_2d_lid_states_bulk`, `swmm_gpu_set_device`,
  `swmm_gpu_get_device`, `swmm_gpu_device_count`, `swmm_gpu_device_info`,
  `swmm_gpu_active_device`, `swmm_pollutant_set_inflow_conc` and
  `swmm_pollutant_get_inflow_conc`, and the catalog field
  `pollutant.inflow_conc`.

### Changed

- The engine pin moves from 38015fd9 to ebc1dbdb on swmm6_rel. Among what a
  run sees (the engine's CHANGELOG has the rest):
  - The 2D results file names its NetCDF-4 dimensions (`time`, `nMesh2_face`,
    `nMesh2_node` and one per other axis) with HDF5 dimension scales, so
    `ncdump` and xarray no longer invent `phony_dim_N`. `Output2DReader`
    lists only the attributes it can read, and no dimension-only datasets
    (HydroCouple/openswmm.engine#252).
  - `[2D_OPTIONS] ORDER2_TIME_SCHEME RK2|HANCOCK` chooses the order-2 time
    scheme; RK2 stays the default (HydroCouple/openswmm.engine#251).
  - `FlowTracer`: a link's `absoluteVelocityMps` is the flow-weighted mean
    speed (trace algorithm version 3), so `travelS` no longer grows with the
    length of the run; the wave F test's 30 m conduit takes 7.5 s, not 10 s.
- Four Python entries the pin adds have no TypeScript counterpart yet and are
  listed as pending in `tools/python_surface_map.json`:
  `Surface2D.get_node_lid_state`, `Surface2D.get_node_lid_states`,
  `Pollutant.inflow_conc` and `Solver.from_handle`. Their raw bindings are
  generated.

## [6.0.0-alpha.4.dev.3]

A development build after 6.0.0-alpha.4, from the engine pinned at 38015fd9,
whose Python bindings are still `6.0.0a4`. It is published under the npm
dist-tag `dev`, so `next` and `latest` stay on 6.0.0-alpha.4.

### Changed

- The engine pin moves from fdef8d32 to 38015fd9. The C API is unchanged, so
  the raw layer, fields and Python surface fixture are too; the engine's
  CHANGELOG has the details of what a run sees:
  - A 2D cell that names a `[2D_VERTICES]` vertex never defined fails the
    open (`2D mesh validation failed: Triangle 0 has out-of-range vertex
    index 4 (mesh has 4 vertices)`) instead of reading past the vertex arrays.
  - `THREADS` values outside `int` are ERROR 211, and an explicit request
    above 8 threads per logical processor (never fewer than 256) is lowered
    to that ceiling with a warning.
  - The profiling accumulators are written only when `OPENSWMM_PERF` is set;
    no output changes.
  - The engine's portable 2D math (`OPENSWMM_PORTABLE_2D_MATH`) is new and off
    by default; this build leaves it off.

### Build

- `tools/check_version.py` accepts a development build's own `.dev.N` on a pin
  whose Python version has none (the engine commits release versions only);
  `RELEASING.md` describes it.

## [6.0.0-alpha.4]

Built from the engine pinned at fdef8d32, whose Python bindings are `6.0.0a4`.
A first cut of this version, built from the 4c286864 pin, was on GitHub
Releases and GitHub Packages for a few hours on 2026-11-28 and was withdrawn;
this release replaces it.

### Added

- **Restart records**, mirroring Python: `solver.restart` (`RestartSettings`,
  the `[RESTART]` section), `probeRestartFile()` and `inspectRestartFile()`
  (`tests/wasm/restart_records.test.ts`).
- `backendInfo()`, `solver.fvDeviceSupported()` and
  `massBalance.routingReportContinuityError`, the routing continuity error as
  the report prints it.

### Changed

- The engine pin moves from 4c286864, the first cut, to fdef8d32 (still
  `6.0.0a4`). The C API is unchanged, so the raw layer, fields and Python
  surface fixture are too; the engine's CHANGELOG has the details of what a
  run sees:
  - `[2D_NODE_COUPLING] H_EPS` sets the `WEIR_ORIFICE` law's regularization
    head per node (0.02 m unless authored).
  - A `WEIR_ORIFICE` coupling whose sewer head stands within that head of the
    crest has its weir drowned at the crest; results change for such nodes.
  - `[OPTIONS] RUNOFF_ODE_SOLVER EXACT` and
    `[2D_OPTIONS] LAZY_SOURCE_LANDING REBUILD` are new and opt-in.
    `[2D_OPTIONS] INFIL_MEMORY` is new; its default, `APPLIED`, changes 2D
    infiltration results, and `OFFER` reproduces the earlier ones.
  - Results change for the seven masonry conduit shapes and for the
    closed-form soil column.
  - Input is checked as SWMM 5 checks it (keyword prefixes, short node rows,
    unknown types and pollutant units, a `REPORT_STEP` shorter than the
    `ROUTING_STEP`), so some decks that ran before now stop with an error.

### Fixed

- A threads build (`-DOPENSWMM_WASM_THREADS=ON`) loads on Node 20. Its
  worker pool was sized from `navigator.hardwareConcurrency`, which Node 20
  does not define; it now takes the core count Emscripten gives the OpenMP
  team (`os.cpus()` under Node.js, `navigator` in a browser or worker).
- The generated raw layer and Python surface fixture are current for the
  pinned engine again; pins since 9965040 had moved the engine without
  regenerating them, which failed the "Generated binding drift" check.
- Since engine 4c286864, a WebGPU 2D run budgets a coupled node's
  1D-to-2D spill from the pond the node's depth holds, as the CPU marcher
  does. Before it, six Rubinato shaft rows were throttled on WebGPU only.

## [6.0.0-alpha.4.dev.2]

First release of the package.

### Added

- **Raw C API** generated from the engine headers (`tools/gen_bindings.py`):
  1,535 functions (1,272 without the 2D headers), struct layouts and the
  callback typedefs with their `addFunction()` signatures, exported as
  `@hydrocouple/openswmm-engine-wasm/raw`.
- **TypeScript layer** mirroring the Python API member for member (all 2,484
  public members, checked by `tests/python_surface.test.ts`), the 97 enum
  classes and the engine error hierarchy; the entries below list it by area.
- **2D surface routing** built in; with HDF5 (below) the `OUTPUT_FILE` results
  file is written as well.
- **GeoPackage** support, with SQLite compiled from the pinned amalgamation.
- **Smoke tests** for 1D and 2D runs that compare against native reference
  reports built with the WASM arithmetic (`tools/native_reference.sh`).
- **Frozen ground**, mirroring Python: `solver.frozenGroundRows()`,
  `setFrozenGround()` and `removeFrozenGround()` for the `[FROZEN_GROUND]`
  and (with `mesh`) `[2D_FROZEN_GROUND]` rows, `Subcatchment.frozenGround`
  (temperature, frozen fraction and infiltration factor, or `null` without a
  row) and `surface2d.infiltration.frozenGround()` per triangle
  (`tests/wasm/frozen_ground.test.ts`, identical to native Python).
- **Coupling family** (wave F), mirroring Python's `_coupling`, `_split`,
  `_passive_exchange` and `_trace`; with it, every one of the 2,484 public
  Python members has a TypeScript counterpart (`pending` is empty).
  `solver.coupling` (`Coupling`: providers, `applyFrame` of sources,
  boundaries, forcing and clears, `capabilities`) and `DomainSources`
  (sources, receipts, runtime boundaries, forcing, infiltration receipts,
  surface species ledger), also reached as `surface2d.sources` and
  `groundwater2d.sources` with the Python shortcuts (`setWaterSource`,
  `setHeatSource`, `setSpeciesSource`, `setHeadBoundary`, `setFlowBoundary`,
  `boundaryReceipt`, `sourceReceipt`, `clearSource`, ...). `solver.split`
  (`SplitParticipant`, `SplitFrame`) runs a network and a surface peer in one
  module; `solver.passiveExchange` copies the V1 status, pool, receipt, row
  and leg observations; `solver.materialSplit` covers the material codec and
  pair checkpoints; `FlowTracer` traces over supplied averages or a saved
  output, with its HDF5 cache. The material peer and the split packet codec
  need an engine built with HydroCouple and raise `PluginError` in WASM.
- **HDF5 in the WASM build** (`-DOPENSWMM_WASM_HDF5=ON`, the default): HDF5
  2.1.1, the native engine's vcpkg release, is downloaded and built during
  configure. The 2D `[2D_OPTIONS] OUTPUT_FILE` results file is now written and
  readable through `swmm_output2d_*`, and `.h5` model output and HDF5
  checkpoints are available. Without zlib, like the native build, so the files
  open in native readers. About 3.3 MB more `.wasm`. Smoke test:
  `tests/smoke/hdf5.mjs`, which also reopens the `.h5` model with
  `org.hydrocouple.openswmm.plugins.hdf5` and runs it like the `.inp`.
- **Tables, patterns, cross-sections and dates** mirroring Python's
  `_tables`, `_xsect`, `_geometry`, `_dates` and `_datetime`:
  `solver.tables` (`TimeSeries`, `Curve`, point editing, validated replacement,
  lookup), `solver.patterns`, `XSectionGeometry` (shapes, transects, shape
  curves, streets, a link's geometry; scalar or array queries), `CrossSection`,
  `oadateToDatetime`/`datetimeToOadate` and the engine's DateTime functions
  (`encodeDate(mod, ...)` ...). Also `GeoPackageError`. The parity gate maps
  Python's `ModelBuilder.add_subcatch`, `get_file_path`, `set_file_path` and
  `userflag_def_count` onto the existing `addSubcatchment`, `filePathGet`,
  `filePathSet` and `getUserflagDefCount`.
- **Gages, controls, forcing and snow** (wave B, part 1), mirroring Python:
  `Gages.add/rename/ids/has/reloadRainFiles`, `Gage.setFile/setTimeseries/
  setRainInterval/rainfallSeries/solver`; `Controls.append/insert/set/delete/
  clear/replaceProgram/findReferences/validateMessage`; forcing by id or index
  for subcatchment rainfall/evaporation/snowfall, node and link quality,
  climate temperature/wind/evaporation/dry-only and element climate;
  `solver.snow` (`Snow`: model, step, UEB options and monthly ranges, packs,
  `applyPacks`, snow state, UEB ledger, radiation, cloud, meteorology preview).
  As in Python, adding or renaming an element invalidates that collection's
  earlier views.
- **Groundwater** (wave E, part 6), mirroring Python: `solver.groundwater2d`;
  `AquiferOptions` and `GroundwaterTransportOptions` (key iteration,
  `setProcessOptions`), node and link beds with `replaceNodes`, authored
  boundaries and receipts, species, concentrations, layer quality, species
  ledgers and execution status; on `transport` the parameter, sorption,
  initial-quality and boundary tables, XY sources (`sources` rows now carry
  `byXy`, `x`, `y`) and the initial-quality file. The runtime source members
  wait for the coupling wave.
- **2D surface remainder** (wave E, part 5), mirroring Python: initial,
  initial-bed and boundary quality rows, species and per-cell
  concentrations, edge exterior test, boundary groups and concentrations,
  wall drag, initial HGL, node coupling records and parameters, surface
  owners (get, preview with token, replace), `setResultsFile`,
  `setAutoBackendCpu`, `geometryScaleToSi`, `getReportRainfallBulk`, and on
  `surface2d.infiltration` authored rows and ownership. `defaults` is now a
  live `Infil2DDefaults` mapping (get/set/delete/has, iterates tags; was a
  `Map` snapshot). The runtime source members wait for the coupling wave.
- **Heat** (wave E, part 4), mirroring Python: `solver.heat` with `modules`,
  `radiative`, `solar`, `cloud`, `sources`, `sediment`, `nodeOverrides` and
  `elementOverrides`, shortwave mode and series, `effectiveElement`, mesh,
  ground and channel-ground status and values, `previewChannelGroundMap`
  (paged, with a cancellable progress callback), `HeatSnapshot` and
  `editAtomic` (rolled back natively when the callback throws). Results
  match native Python on the engine's heat test deck.
- **Lifecycle guard**, as in Python: open/initialize/start/step/end/report/
  close/destroy/write and the callback setters throw `LifecycleError` while
  a native call that can run JavaScript callbacks is in progress, so a
  callback cannot free or re-enter the engine mid-call.
- The generator now emits every callback typedef's `addFunction()`
  signature, including those declared next to their API (heat edit, staged
  output, split, material transport, surface-owner progress, trace
  progress): 14 in `CALLBACK_SIGNATURES`.
- **Reactions** (wave E, part 3), mirroring Python: `solver.reactions` with
  `species`, `coefficients` and `terms` (live views: expressions, initial
  and rainfall concentrations, values), `initial` rows, options, `validate`,
  and the `.rxn` text contract (`serialize`, `checkText`, `applyText`,
  `save`), plus the model-free `Reactions.hydraulicVariables` and
  `Reactions.functions`. Serialized text matches native Python byte for
  byte.
- **Process components, water age, mesh snow and surface quality** (wave E,
  part 2), mirroring Python: `solver.processComponents` (register, remove,
  arguments, `known`, `libraries`, `addSearchPath`), `solver.waterAge`
  (`globals`, `nodeOverrides`, `save`), `surface2d.snow` (`MeshSnow`) and
  `surface2d.quality` (`SurfaceQuality` with coverage, loading and
  curb-length rows and `buildup`), plus `capabilities(mod)`, which returns
  the same JSON document as Python's `capabilities()`, and `VERSION`
  (checked against package.json by `tools/check_version.py`).
- **Transport, threads and the catalog** (wave E, part 1), mirroring Python:
  `Transport.previewMatrix`, `detailedOutput`, conduit dispersion, boundary
  and source rows; `solver.transportMatrix`, `solver.threadInfo`,
  `solver.effectiveThreads()` and the module functions (`transportMatrix`,
  `threadInfo`, `effectiveThreads`, `transportDomainName`,
  `transportClassName`); `catalog` (`lookup`, `members`, `targets`,
  `resolve`, `canonical`, `unitLabel`, `UNIT_KINDS`, revisions), with the
  engine's `catalog.json` embedded by `tools/gen_fields.py`
  (`src/js/catalog.generated.ts`, about 600 KB, parsed on first use).
- **GeoPackage** (wave D, part 4), mirroring Python: `GeoPackage` (simulation
  ids and object counts, result series and summaries, observed series with
  single and bulk writes, transactions, read-only SQL), `registerGeoPackage` /
  `isGeoPackageRegistered` (Python `_geopackage.register` / `is_registered`)
  and `solver.writeGeopackage(path, crs)`. The written model matches a
  natively written GeoPackage table for table.
- **Infrastructure** (wave D, part 3), mirroring Python:
  `solver.infrastructure` with `transects` (stations, roughness, banks,
  encroachment, modifiers, comments, remove/rename), `streets`, `inlets`
  (parameters, full designs with `validateDesign`, comments), `inletUsages`
  (conduit and inlet-junction placements) and `lids` (control layers,
  removals, extra fields, storage-node stacks with treatments and Richards
  flow options, node assignments, bottoms, outlet anchors, snapshots and
  `[LID_USAGE]` records), plus `LidNodeLayer`, `LidNodeLayerKind` and
  `LidLayerTreatment`. Nine more structs join the generated layouts. Checked
  against native Python running the same edits.
- **Spatial data and the model editor** (wave D, part 2), mirroring Python:
  `solver.spatial` (`Spatial`: CRS, `[MAP]` dimensions and units, annotation
  sections, node/link/subcatchment/gage coordinates, link polylines and
  subcatchment polygons as `[n, 2]` arrays) and `solver.editor` /
  `new ModelEditor(builder)` (impact analysis and deletes for every object
  kind, batch and recorded deletes with `DeleteRecord.restore()`, node/link
  conversion, batch `convertTypes` preview, virtual and inlet junction split
  and fuse, counts and dates). Checked against native Python running the same
  edits.
- **Saved results** (wave D, part 1), mirroring Python: `OutputReader` (binary
  `.out`: metadata, ids, period times, per-period results, series, attribute
  maps, node statistics; `live` reading with `refresh()`), `Output2DReader`
  (2D HDF5 results: datasets, attributes, shapes, numpy-style selections) and
  the `Results` facade (`ResultCollection`, `SeriesField`, `SurfaceResults`,
  `SurfaceField`, mesh, species, 2D mass balance), opened from a run by
  `solver.openResults()`. Reads return `NDArray` (`{ shape, data }`);
  `slice()` and `ELLIPSIS` build selections. Checked against native Python
  reading the same files.
- **Report snapshot** (wave C, part 5), mirroring Python `_report.py`:
  `getReportSnapshot(solver)` returns runoff, routing and quality continuity
  (errors in percent), routing diagnostics, flooded nodes, storage, link flow,
  pumping and subcatchment summaries. Its routing continuity error is the
  engine's exact ledger; the printed report uses legacy half-step totals, so
  the two can differ.
- **Hot starts and checkpoints** (wave C, part 4), mirroring Python:
  `HotStart` (save from a solver, open native or legacy files, metadata,
  node/link/subcatchment records with species, state edits, apply;
  `close()`/`using`), `solver.saveSchedule` (`[SAVE HOTSTART]` entries and
  formats) and `solver.checkpoints` (capabilities, session start/status,
  inspect, save, restore). Saving never replaces an existing file: under
  Emscripten the engine claims the destination with an exclusive create and
  renames onto the claim (engine `118c552a`), so the capabilities include
  SAVE_NEW and BUNDLE_EXPORT.
- **Inflows** (wave C, part 3), mirroring Python: `solver.inflows` for
  external inflows (time series, scale, baseline, pattern), dry-weather
  inflows (average and four patterns), RDII rows, unit-hydrograph groups
  (R/T/K, initial abstraction, gages, rename/remove) and RDII decay.
- **Climate and statistics** (wave C, part 2), mirroring Python:
  `solver.climate` (temperature source, evaporation, wind, humidity, snowmelt,
  areal depletion and monthly adjustments; `previewEvaporation` from the model
  or a draft configuration) and `solver.statistics` (node, link and
  subcatchment statistics as arrays or per element; report summary tables
  with titles, columns, rows and values).
- **Pollutants, quality, initial quality and mass balance** (wave C, part 1),
  mirroring Python: `solver.pollutants` (`Pollutant` concentrations, decay,
  units, snow-only, co-pollutant; add/rename, node and link quality),
  `solver.quality` (land uses with sweeping, buildup and washoff per land use
  and pollutant or reaction species, node treatment and its validator),
  `solver.initialQuality` (`[INITIAL_QUALITY]` rows incl. water age and
  temperature, file path) and `solver.massBalance` (continuity errors,
  runoff/routing totals, routing diagnostics, Courant, quality losses).
- **Subcatchments, aquifers and snowpacks** (wave B, part 3), mirroring
  Python: subcatchment roughness, depression storage, scale factors, tag,
  snowpack, gage, outlet (node or subcatchment), aquifer and groundwater node,
  groundwater parameters and state, snow state, rainfall/evaporation/
  infiltration/snow depth, quality and ponded quality, and the `infiltration`,
  `coverage`, `loadings` (pollutants or reaction species) and `stats`
  sub-views; collection `add`/`rename`/`ids`/`has`, bulk values and custom
  groundwater flow expressions; `solver.aquifers` and `solver.snowpacks`.
- **Nodes and links** (wave B, part 2), mirroring Python: node tag, virtual
  and inlet flags with their eligibility codes, rim/surcharge/ponded/initial
  depths, crown elevation, full volume, degree, quality and mass flux, and the
  `storage`, `outfall` (incl. `exportReceipt`) and `divider` sub-views; link
  geometry and hydraulics (length, roughness, offsets, losses, flap gate,
  seepage, culvert, barrels, ...), `fromNode`/`toNode`/`setNodes`, the `xsect`,
  `stats`, `pump`, `weir`, `orifice` and `outlet` sub-views; collection
  `add`/`popLast`/`rename`/`ids`/`has`, bulk inflows/outflows/losses,
  volumes, settings, hydraulic power, qualities and pump statistics. Sub-views
  of the wrong element type throw `TypeError`.
- **Structs by layout:** `readStruct`/`writeStruct`/`withStruct` read and write
  engine structs through the generated wasm32 layouts; the generator now
  handles nested structs and lays out the snow and radiation structs (all
  checked by `static_assert` under wasm32).
- **Solver members from Python's `_solver`** (wave A4): `options` (with
  `ext`), `userflags`, `events`; `openMetadata`, `openSimulationPeriod`,
  `advanceTo`, `until`, `steps()`, `elapsed`; `write`, `writeWithPlugin`,
  `writeCompat`, `writeStaged`; runoff interface files; diagnostics (`crs`,
  `openErrors`, `openWarnings`, `unitSystem`, `eventCount`, ...); and progress,
  warning, step-begin/end and phase callbacks through `addFunction`. A
  callback's error is kept and rethrown when the engine call returns, so it
  never unwinds through the engine. Module functions `run`, `runWithCallback`
  and `abiTag`. Accessors for later facade waves (climate, heat, coupling ...)
  are listed as pending in the parity gate.
- **Python API parity gate.** `tools/gen_python_surface.py` records the
  pinned engine's public Python surface (stubs and pure-Python modules) in
  `tests/fixtures/python_surface.json`; `tests/python_surface.test.ts` checks
  every member against the TypeScript classes, module by module, with aliases,
  reasoned exclusions and pending facade waves in `tools/python_surface_map.json`.
  Coverage per module is written to `tests/_work/python_parity_report.json`.
- **Real-module test tier** (`tests/wasm/`, vitest): runs the built
  `dist/` module; skipped with the reason in the title when `dist/` has no
  build. CI runs it after the Emscripten build. First test: the report summary
  tables after a full run.
- **`solver.fields`: engine fields by catalog path.** `fields.get("node.max_depth", "J1")`,
  `fields.set("link.roughness", "C1", 0.012)` and `fields.getAll("node.depth")`
  use the dotted paths of the engine catalog, the same names the Python
  bindings, the MCP server and the gymnasium use. The table is generated from
  the catalog (`tools/gen_fields.py`, run by `npm run gen` and checked in CI):
  181 of the catalog's 389 properties, every one that maps onto a single C
  getter and setter. `tests/fixtures/facade_coverage.json` records that
  coverage per target, and `tools/verify_fields_native.py` checks the table
  against the native engine and the Python bindings.
- **Trivial 2D example** (`examples/trivial_2d.inp`, `examples/trivial_2d.mjs`,
  shipped in the package): rain on a two-triangle sloped plane draining
  through one edge, with no 1D network. Featured in the README and run by
  `npm run smoke`.

### Changed

- License changed from MIT to Apache-2.0.
- **`Solver.startDatetime` / `endDatetime` are the configured `[OPTIONS]`
  dates**, as Python's `start_datetime` / `end_datetime`, and are now
  settable; `simStartTime` / `simEndTime` give the resolved times the engine
  runs (what `startDatetime` returned before; the two agree once a model is
  open). Dates are rounded to the millisecond.
- **Engine pin advanced** from `ed32a16f` to `swmm6_rel` `d07ac62e`. The raw
  layer grows from 1,414 to 1,535 C functions (1,272 without the 2D headers):
  hot-start contents and legacy hot starts, recorded deletes and type
  conversion (`swmm_convert_types`), LID extras and storage LIDs, summary
  tables (`swmm_summary_*`), divider parameters, 2D initial HGL and results
  path, process-component arguments, frozen ground (`swmm_frozen_ground_*`,
  `swmm_subcatch_get_frozen_ground`, `swmm_infil2d_get_frozen_ground_bulk`),
  compute-backend information (`swmm_backend_info`,
  `swmm_fv_device_supported`), and the new split, material-split, split
  packet and passive-exchange headers. Adds the `SWMM_PhaseCallback` typedef
  (`"viiddi"`) and the `SplitRole`, `SplitPhase`, `LidExtraField`,
  `SummaryTable` and `SummaryObject` enums; `GroundwaterVariable` gains `QX`
  and `QY`. No function was removed or changed signature.
- **Snow records use camelCase keys** like every other record (`sweM`,
  `forestFraction`, `stepSeconds`, `geometryEnergyKj`; mesh snow rows
  `groundHeatWm2`, `extinctionDepthM`, `slopeDeg`, `aspectDeg`; snowpack rows
  `removalSubcatch`). Reads convert the engine's C field names and writes map
  back through each struct's own field list, so a C name is refused.
- **Version qualifier follows the Python bindings**: `6.0.0-alpha.4.dev.2`
  for Python `6.0.0a4.dev2`; dev-qualified versions publish under the `dev`
  dist-tag.

### Fixed

- **Raw functions with 64-bit integer arguments threw** "Cannot convert … to
  a BigInt": the module passes `uint64_t` by value as a wasm i64, which only a
  `bigint` fills. The six such functions (`swmm_passive_exchange_enable`,
  `_receipt_v1`, `_row_v1`, `_leg_v1`, `_leg_v2`, `swmm_split_material_bind`)
  now take `bigint` in `RawApi`.
- **A string argument over about 1 MB corrupted memory**: cwrap copies
  strings onto the 1 MB stack, so a larger one overran it silently and a later
  call trapped with "memory access out of bounds". Strings over 16,384
  characters are now copied to the heap (`tests/wasm/raw_layer.test.ts`).
- **The 1D-only build (`-DOPENSWMM_WASM_2D=OFF`) did not link**: its export
  list named the 17 `openswmm_coupling.h` and 3 `openswmm_surface_ownership.h`
  functions, which the engine implements in its 2D module. Both headers are now
  optional 2D headers, so the 1D-only export list has 1,265 functions.
- **Bit-flag enums were missing**: the enum generator skipped Python `IntFlag`
  classes, so `TraceFlags` and `TraceNodeFlags` were absent from the package.
  All 97 Python enum classes are now generated.
- **`Solver.currentDatetime`** returned 1900-era dates: `swmm_get_current_time`
  reports elapsed seconds, not an OADate. It is now start + elapsed, as in
  Python's `current_datetime`.

### Build

- Engine pinned to the published `swmm6_rel` branch.
- ESLint 9, Prettier and Ruff; CI workflows for build/test (Node 20, 22,
  24), lint, CLA and tag-driven releases to npm, GitHub Packages and GitHub
  Releases.
