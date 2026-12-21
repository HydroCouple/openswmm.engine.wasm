/**
 * Real module, wave P: History.journal and GeoPackage.queryText, the GPU
 * device functions, Solver's [PLUGINS] rows, Solver.requestCancel and
 * Solver.setRunWriters, on tests/fixtures/smoke.inp.
 *
 * The project and the results file the run writers made are written to
 * tests/_work/wasm/p/ for review.
 */
import { describe, it, expect } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { built, fixtures, load, title, work } from "./load.js";

const SMOKE = readFileSync(resolve(fixtures, "smoke.inp"), "utf8");
const GEOPACKAGE = "org.hydrocouple.openswmm.plugins.geopackage";
const ADA = "Ada Modeler";
const out = resolve(work, "p");
const keep = (name: string, data: string | Uint8Array) => {
  mkdirSync(out, { recursive: true });
  writeFileSync(resolve(out, name), data);
};

async function opened() {
  const { mod, pkg } = await load();
  const solver = new pkg.Solver(mod);
  solver.writeFile("/p.inp", SMOKE);
  solver.open("/p.inp", "/p.rpt", "/p.out");
  return { mod, pkg, solver };
}

/** The error `fn` throws. */
function thrown(fn: () => unknown): Error & { codeEnum?: number } {
  try {
    fn();
  } catch (e) {
    return e as Error & { codeEnum?: number };
  }
  throw new Error("nothing was thrown");
}

describe.skipIf(!built)(title("real module: wave P (journal, devices, plugins, cancel)"), () => {
  it("lists journal entries whole and reads text from a query", async () => {
    const { mod, pkg, solver } = await opened();
    solver.writeGeopackage("/project.gpkg");
    let gpkg = new pkg.GeoPackage(mod, "/project.gpkg");
    try {
      let history = new pkg.History(gpkg);
      history.commit("Imported", ADA);
      history.journalAppend("s1", "Raised J1; lowered J2", ADA, [{ kind: "node", id: "J1" }]);
      history.journalAppend("s1", "Allowed ponding", ADA, null, {
        agentSession: "mcp-1",
        app: "wave_p",
      });
      history.journalAppend("s1", "Moved J1", ADA);
      history.journalUndo("s1");
      const entries = history.journal();
      expect(entries.map((e) => e.description)).toEqual([
        "Raised J1; lowered J2",
        "Allowed ponding",
        "Moved J1",
      ]);
      expect(entries.map((e) => [e.sessionId, e.seq, e.undone])).toEqual([
        ["s1", 1, false],
        ["s1", 2, false],
        ["s1", 3, true],
      ]);
      expect(entries[0]).toMatchObject({ actor: ADA, agentSession: null, revisionId: null });
      expect(entries[0].objectRefs).toContain('"J1"');
      expect(entries[1]).toMatchObject({ agentSession: "mcp-1", objectRefs: null });
      expect(entries[0].at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);

      // A commit takes the standing entries; the undone one stays out of it.
      gpkg.close();
      solver.options.set("ALLOW_PONDING", "YES");
      solver.writeGeopackage("/project.gpkg");
      gpkg = new pkg.GeoPackage(mod, "/project.gpkg");
      history = new pkg.History(gpkg);
      const second = history.commit("Ponding", ADA);
      const committed = history.journal(second);
      expect(committed.map((e) => e.seq)).toEqual([1, 2]);
      expect(committed.every((e) => e.revisionId === second)).toBe(true);
      expect(history.journal().map((e) => e.description)).toEqual(["Moved J1"]);
      expect(history.journal("no such revision")).toEqual([]);

      expect(gpkg.queryText("SELECT 'six; seven'")).toBe("six; seven");
      expect(gpkg.queryText("SELECT 'Zürich – Genève'")).toBe("Zürich – Genève");
      expect(gpkg.queryText("SELECT NULL")).toBe("");
      expect(gpkg.queryText("SELECT hex(zeroblob(1500))")).toBe("0".repeat(3000));
      expect(
        gpkg.queryText("SELECT revision_id FROM prov_revisions WHERE message = 'Ponding'"),
      ).toBe(second);
      expect(() => gpkg.queryText("SELECT 1 WHERE 0")).toThrow(pkg.GeoPackageError);
      keep("project.gpkg", solver.readFile("/project.gpkg"));
    } finally {
      gpkg.close();
      solver.destroy();
    }
  });

  it("lists no GPU device and keeps the device choice of the module", async () => {
    const { mod, pkg } = await load();
    const before = pkg.gpuDevice(mod);
    try {
      pkg.gpuSetDevice(mod, 1);
      expect(pkg.gpuDevice(mod)).toBe(1);
      pkg.gpuSetDevice(mod, -1);
      expect(pkg.gpuDevice(mod)).toBe(-1);
      expect(thrown(() => pkg.gpuSetDevice(mod, -2)).codeEnum).toBe(pkg.ErrorCode.BADPARAM);
      for (const backend of ["OMP", "CUDA", "HIP", "SYCL", "cuda"]) {
        expect(pkg.gpuDevices(mod, backend)).toEqual([]);
        expect(pkg.gpuActiveDevice(mod, backend)).toBe(-1);
      }
      expect(pkg.backendInfo(mod, pkg.BackendSolver.FV_NETWORK, "OMP").usable).toBe(false);
      expect(() => pkg.gpuDevices(mod, "CPU")).toThrow(pkg.EngineError);
      expect(() => pkg.gpuActiveDevice(mod, "CPU")).toThrow(pkg.EngineError);
    } finally {
      pkg.gpuSetDevice(mod, before);
    }
  });

  it("adds, replaces and removes [PLUGINS] rows", async () => {
    const { pkg, solver } = await opened();
    try {
      const base = solver.pluginsCount();
      solver.pluginSet("my_plugin", "--level 2");
      expect(solver.pluginsCount()).toBe(base + 1);
      expect(solver.pluginGet(base)).toEqual({ path: "my_plugin", args: "--level 2" });
      solver.pluginSet("my_plugin", "--level 3"); // same key: args replaced, no new row
      expect(solver.pluginsCount()).toBe(base + 1);
      expect(solver.pluginGet(base).args).toBe("--level 3");
      solver.pluginRemove("my_plugin");
      expect(solver.pluginsCount()).toBe(base);
      solver.pluginRemove("my_plugin"); // nothing to remove: no error
      expect(() => solver.pluginGet(base)).toThrow(pkg.BadIndexError);
    } finally {
      solver.destroy();
    }
  });

  it("cancels the next step once, and the run goes on", async () => {
    const { pkg, solver } = await opened();
    try {
      solver.initialize();
      solver.start();
      const first = solver.step();
      expect(first).toBeGreaterThan(0);
      solver.requestCancel();
      expect(thrown(() => solver.step()).codeEnum).toBe(pkg.ErrorCode.CANCELLED);
      expect(solver.state).toBe(pkg.EngineState.RUNNING);
      expect(solver.step()).toBeGreaterThan(first);
      solver.requestCancel();
      expect(thrown(() => solver.stride(5)).codeEnum).toBe(pkg.ErrorCode.CANCELLED);

      // A progress callback may ask too: a later step is cancelled.
      let asked = 0;
      solver.setProgressCallback(() => {
        if (!asked++) solver.requestCancel();
      });
      let cancelled: Error & { codeEnum?: number } = new Error("not cancelled");
      for (;;) {
        try {
          if (solver.step() <= 0) break;
        } catch (e) {
          cancelled = e as Error & { codeEnum?: number };
          break;
        }
      }
      expect(asked).toBeGreaterThan(0);
      expect(cancelled.codeEnum).toBe(pkg.ErrorCode.CANCELLED);
      solver.setProgressCallback(null);
      while (solver.step() > 0);
      solver.end();
      expect(solver.state).toBe(pkg.EngineState.ENDED);
    } finally {
      solver.destroy();
    }
  });

  it("writes a run's results with plugin writers named for that run only", async () => {
    const { mod, pkg } = await load();
    const solver = new pkg.Solver(mod);
    try {
      expect(() => solver.setRunWriters(GEOPACKAGE)).toThrow(pkg.LifecycleError);
      solver.writeFile("/wp.inp", SMOKE);
      solver.open("/wp.inp", "/wp.rpt", "/wp.out");
      expect(() => solver.setRunWriters("org.example.no-such-writer")).toThrow(pkg.PluginError);
      solver.setRunWriters(GEOPACKAGE, GEOPACKAGE, "wp_runs.gpkg");
      // Not stored in the model.
      solver.write("/wp_written.inp");
      expect(solver.readFile("/wp_written.inp", "utf8")).not.toContain(GEOPACKAGE);
      solver.initialize();
      solver.start();
      expect(() => solver.setRunWriters(GEOPACKAGE)).toThrow(pkg.LifecycleError);
      while (solver.step() > 0);
      solver.end();
      solver.report();
      solver.close();
      using gpkg = new pkg.GeoPackage(mod, "/wp_runs.gpkg");
      expect(gpkg.simulationIds()).toHaveLength(1);
      expect(solver.readFile("/wp.out").length).toBeGreaterThan(0);
      keep("runs.gpkg", solver.readFile("/wp_runs.gpkg"));
    } finally {
      solver.destroy();
    }
  });

  it("keeps the run's controller and what its rules and API calls set", async () => {
    const { mod, pkg } = await load();
    const solver = new pkg.Solver(mod);
    const rule = "RULE LATE\nIF NODE J1 DEPTH > 20\nTHEN CONDUIT C1 STATUS = CLOSED";
    try {
      expect(() => solver.setRunController("tank-mpc")).toThrow(pkg.LifecycleError);
      solver.writeFile("/wc.inp", SMOKE);
      solver.open("/wc.inp", "/wc.rpt", "/wc.out");
      solver.setRunController("tank-mpc", "1.2.0", "3f2a9c1");
      solver.setRunWriters(GEOPACKAGE, GEOPACKAGE, "wc_runs.gpkg");
      solver.initialize();
      solver.start();
      expect(() => solver.setRunController("late")).toThrow(pkg.LifecycleError);
      for (let step = 1; solver.step() > 0; step++) {
        // Set twice: only the change is kept.
        if (step === 3) for (let i = 0; i < 2; i++) solver.links.get("C1").targetSetting = 0;
        else if (step === 8) solver.controls.append(rule);
      }
      solver.end();
      solver.report();
      solver.close();
      using gpkg = new pkg.GeoPackage(mod, "/wc_runs.gpkg");
      const [run] = gpkg.simulationIds();
      expect(
        gpkg.queryText(
          "SELECT controller_name || ' ' || controller_version || ' ' || controller_digest || ' ' || " +
            `coalesce(controller_uri, '-') FROM simulations WHERE simulation_id = '${run}'`,
        ),
      ).toBe("tank-mpc 1.2.0 3f2a9c1 -");
      const actions = gpkg.controlActions(run);
      expect(
        actions.map((a) => [a.seq, a.linkId, a.source, a.ruleName, a.kind, a.before, a.after]),
      ).toEqual([[1, "C1", "api", null, "target_setting", 1, 0]]);
      expect(actions[0].elapsedSeconds).toBeGreaterThan(0);
      const events = gpkg.runEvents(run);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        seq: 1,
        call: "swmm_control_add_rule",
        ruleName: "LATE",
        ruleTextBefore: null,
      });
      expect(events[0].ruleTextAfter).toContain("RULE LATE");
      expect(events[0].elapsedSeconds).toBeGreaterThan(actions[0].elapsedSeconds);
      expect(gpkg.controlActions("no such run")).toEqual([]);
      keep("controlled.gpkg", solver.readFile("/wc_runs.gpkg"));
    } finally {
      solver.destroy();
    }
  });
});
