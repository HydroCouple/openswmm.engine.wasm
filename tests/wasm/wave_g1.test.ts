/**
 * Real module, wave G part 1: the four Python entries the ebc1dbdb pin added.
 *
 * - `Solver.fromHandle` (python/tests/engine/test_borrowed_solver.py): a raw-layer host creates,
 *   opens, runs and destroys its own engine; a borrowed solver reads and edits the model, is
 *   refused every lifecycle call and callback setter, and `close()` only lets go of it.
 * - `Surface2D.getNodeLidState` / `getNodeLidStates` (engine test
 *   SealedLid2D.TheApiReportsTheLidState, its re-cap deck with BLOWOUT_DURATION 0).
 * - `Pollutant.inflowConc` (the `[POLLUTANTS]` Cinflow column).
 *
 * Results go to tests/_work/wasm/g1/wave_g1.json.
 */
import { describe, it, expect, afterAll } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { built, load, title, work } from "./load.js";
import { RUNTIME_SURFACE_MODEL } from "./decks.js";

/** The engine test's re-cap deck: J1 sealed (SurDepth 0.5 m), its lid never capped again. */
const SEALED_LID = `[OPTIONS]
FLOW_UNITS           CMS
FLOW_ROUTING         DYNWAVE
START_DATE           01/01/2026
START_TIME           00:00:00
END_DATE             01/01/2026
END_TIME             00:40:00
REPORT_STEP          00:01:00
ROUTING_STEP         2
VARIABLE_STEP        0.85
ALLOW_PONDING        NO

[JUNCTIONS]
J1      0.0   1.0       0          0.5         0

[OUTFALLS]
O1     -0.5    TIMESERIES STAGE  NO

[CONDUITS]
C1      J1    O1  30.0    0.013      0         0          0

[XSECTIONS]
C1      CIRCULAR  0.3    0      0      0      1

[TIMESERIES]
STAGE   0:00  -0.5
STAGE   0:10  1.6
STAGE   0:12  0.2
STAGE   9:00  0.2

[2D_OPTIONS]
INTEGRATOR       EXPLICIT
LTS_TIERS        4
MAX_TIMESTEP     30
DRY_DEPTH        0.002
REPORT_2D        NO

[2D_VERTICES]
 0.0    0.0   1.0
10.0    0.0   1.0
10.0   10.0   1.0
 0.0   10.0   1.0

[2D_TRIANGLES]
0     1   2   0.03
0     2   3   0.03

[2D_VERTEX_NODE_MAP]
0         J1    0.7  0.05

[2D_NODE_COUPLING]
J1 MANHOLE BLOWOUT_DURATION=0
`;

describe.skipIf(!built)(title("real module: wave G1"), () => {
  const evidence: Record<string, unknown> = {};
  afterAll(() => {
    const out = resolve(work, "g1");
    mkdirSync(out, { recursive: true });
    writeFileSync(resolve(out, "wave_g1.json"), JSON.stringify(evidence, null, 1) + "\n");
  });

  /** A raw-layer host that creates and opens its own engine on the runtime surface deck. */
  async function host() {
    const { mod, pkg, mem } = await load();
    const api = mem.rawOf(mod);
    mod.FS.writeFile("/host.inp", RUNTIME_SURFACE_MODEL);
    const address = api.swmm_engine_create();
    expect(address).not.toBe(0);
    expect(api.swmm_engine_open(address, "/host.inp", "/host.rpt", "/host.out", "")).toBe(0);
    return { mod, pkg, api, address };
  }

  it("borrows a host's engine: reads and edits it, refuses its lifecycle, lets go on close", async () => {
    const { mod, pkg, api, address } = await host();
    try {
      const solver = pkg.Solver.fromHandle(mod, address);
      expect(solver.handle).toBe(address);
      expect(solver.state).toBe(pkg.EngineState.OPENED);
      expect(solver.nodes.length).toBe(api.swmm_node_count(address));
      solver.nodes.get("J1").invertElev = 0.25;
      const refused: Record<string, () => unknown> = {
        create: () => solver.create(),
        setLenientOpen: () => solver.setLenientOpen(true),
        open: () => solver.open("/host.inp", "/b.rpt", "/b.out"),
        openMetadata: () => solver.openMetadata("/host.inp"),
        openSimulationPeriod: () => solver.openSimulationPeriod("/host.inp"),
        initialize: () => solver.initialize(),
        start: () => solver.start(),
        advanceTo: () => solver.advanceTo(60),
        until: () => solver.until(60),
        step: () => solver.step(),
        stride: () => solver.stride(1),
        end: () => solver.end(),
        report: () => solver.report(),
        run: () => solver.run("/host.inp", "/b.rpt", "/b.out"),
        destroy: () => solver.destroy(),
        "coupling.advanceTo": () => solver.coupling.advanceTo(60),
        "checkpoints.startSession": () => solver.checkpoints.startSession(),
        "checkpoints.restore": () => solver.checkpoints.restore("/none.chk"),
        openRunoffInterfaceWrite: () => solver.openRunoffInterfaceWrite("/r.iface"),
        openRunoffInterfaceRead: () => solver.openRunoffInterfaceRead("/r.iface"),
        saveRunoffStep: () => solver.saveRunoffStep(1),
        readRunoffStep: () => solver.readRunoffStep(),
        closeRunoffInterface: () => solver.closeRunoffInterface(),
        setProgressCallback: () => solver.setProgressCallback(null),
        setWarningCallback: () => solver.setWarningCallback(null),
        setStepBeginCallback: () => solver.setStepBeginCallback(null),
        setStepEndCallback: () => solver.setStepEndCallback(null),
      };
      const messages: Record<string, string> = {};
      for (const [name, call] of Object.entries(refused)) {
        let error: unknown;
        try {
          call();
        } catch (e) {
          error = e;
        }
        expect(error, name).toBeInstanceOf(pkg.LifecycleError);
        messages[name] = String((error as Error).message);
        expect(messages[name], name).toMatch(/borrowed engine/);
      }
      evidence.refused = messages;
      // Nothing above touched the host's engine.
      expect(solver.state).toBe(pkg.EngineState.OPENED);
      const view = solver.nodes.get("J1");
      solver.close();
      solver.close(); // idempotent once let go
      expect(() => solver.handle).toThrow(/let go of its borrowed engine/);
      expect(() => view.invertElev).toThrow();
      expect(() => solver.destroy()).toThrow(pkg.LifecycleError);
      // The host's engine is as the borrower left it, and the host still runs it.
      const again = pkg.Solver.fromHandle(mod, address);
      expect(again.nodes.get("J1").invertElev).toBe(0.25);
      again.close();
      expect(api.swmm_engine_initialize(address)).toBe(0);
      expect(api.swmm_engine_start(address, 0)).toBe(0);
      expect(api.swmm_engine_end(address)).toBe(0);
    } finally {
      api.swmm_engine_close(address);
      api.swmm_engine_destroy(address);
    }
  });

  it("takes ownership with owns: true, and refuses a null or fractional address", async () => {
    const { mod, pkg, api, address } = await host();
    const solver = pkg.Solver.fromHandle(mod, address, { owns: true });
    solver.initialize();
    solver.start(false);
    expect(solver.step()).toBeGreaterThan(0);
    solver.end();
    solver.close();
    solver.destroy();
    expect(() => solver.handle).toThrow(/destroyed/);
    expect(() => pkg.Solver.fromHandle(mod, 0)).toThrow(pkg.BadHandleError);
    expect(() => pkg.Solver.fromHandle(mod, 1.5)).toThrow(TypeError);
    void api;
  });

  it("reads a sealed lid: sealed, then blown out and never capped again", async () => {
    const { mod, pkg } = await load();
    const solver = new pkg.Solver(mod);
    try {
      solver.writeFile("/lid.inp", SEALED_LID);
      solver.open("/lid.inp", "/lid.rpt", "");
      const surface = solver.surface2d;
      expect(() => surface.getNodeLidState(0)).toThrow(pkg.EngineError); // router not active
      solver.initialize();
      solver.start(false);
      const j1 = solver.nodes.getIndex("J1"),
        o1 = solver.nodes.getIndex("O1");
      expect(surface.getNodeLidState(j1)).toEqual([1, 0, 0]);
      expect(surface.getNodeLidState(o1)[0]).toBe(0);
      expect(() => surface.getNodeLidState(2)).toThrow(pkg.EngineError);
      let state = surface.getNodeLidState(j1);
      while (state[0] !== 2 && solver.step() > 0) state = surface.getNodeLidState(j1);
      expect(state[0]).toBe(2);
      expect(state[1]).toBeGreaterThan(0);
      expect(state[2]).toBe(-1);
      const codes = surface.getNodeLidStates();
      expect(codes).toBeInstanceOf(Int32Array);
      expect(Array.from(codes)).toEqual(j1 === 0 ? [2, 0] : [0, 2]);
      evidence.lid = { blownOut: state, codes: Array.from(codes) };
      solver.end();
      solver.close();
    } finally {
      solver.destroy();
    }
  });

  it("reads and sets a pollutant's default inflow concentration", async () => {
    const { mod, pkg } = await load();
    const solver = new pkg.Solver(mod);
    try {
      solver.writeFile("/p.inp", RUNTIME_SURFACE_MODEL);
      solver.open("/p.inp", "/p.rpt", "");
      const tss = solver.pollutants.get("TSS");
      expect(tss.inflowConc).toBe(0);
      tss.inflowConc = 12.5;
      expect(solver.pollutants.get("TSS").inflowConc).toBe(12.5);
      expect(() => (tss.inflowConc = -1)).toThrow(pkg.EngineError);
      expect(tss.inflowConc).toBe(12.5);
      evidence.inflowConc = tss.inflowConc;
    } finally {
      solver.destroy();
    }
  });
});
