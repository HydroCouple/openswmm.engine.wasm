/**
 * Real module: scenario history in an `.h5` project. The scenarios, revisions
 * and runs stay inside the file: it is copied to a second module, as a page
 * that loads it later would, and read there.
 *
 * The project is kept in tests/_work/wasm/hdf5_history/ for review.
 */
import { describe, it, expect } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { built, fixtures, load, title, work } from "./load.js";

const HDF5 = "org.hydrocouple.openswmm.plugins.hdf5";
const GEOPACKAGE = "org.hydrocouple.openswmm.plugins.geopackage";
const PROJECT = "/project.h5";
const ADA = "Ada Modeler";
const out = resolve(work, "hdf5_history");
const deck = readFileSync(resolve(fixtures, "smoke.inp"), "utf8");

type Loaded = Awaited<ReturnType<typeof load>>;

/** Open the project's model, optionally change ALLOW_PONDING and save; its value. */
function ponding({ mod, pkg }: Loaded, value?: "YES" | "NO"): string {
  const solver = new pkg.Solver(mod);
  try {
    solver.open(PROJECT, "/p.rpt", "/p.out", HDF5);
    if (value) {
      solver.options.set("ALLOW_PONDING", value);
      solver.writeModel(PROJECT, HDF5);
    }
    return solver.options.get("ALLOW_PONDING") ?? "";
  } finally {
    solver.destroy();
  }
}

/** Run the project's model and keep the run in the project. */
function run({ mod, pkg }: Loaded): void {
  const solver = new pkg.Solver(mod);
  try {
    solver.open(PROJECT, "/p.rpt", "/p.out", HDF5);
    solver.setRunWriters(GEOPACKAGE, GEOPACKAGE, PROJECT);
    solver.initialize();
    solver.start();
    while (solver.step() > 0);
    solver.end();
    solver.report();
    solver.close();
  } finally {
    solver.destroy();
  }
}

describe.skipIf(!built)(title("real module: scenario history in an .h5 project"), () => {
  it("keeps scenarios, revisions and a run inside the file", async () => {
    const here = await load();
    const { mod, pkg } = here;
    const solver = new pkg.Solver(mod);
    solver.writeFile("/smoke.inp", deck);
    solver.open("/smoke.inp", "/smoke.rpt", "/smoke.out");
    solver.writeModel(PROJECT, HDF5);
    solver.destroy();
    const before = ponding(here);
    const changed = before === "YES" ? "NO" : "YES";

    let first: string;
    {
      using gpkg = new pkg.GeoPackage(mod, PROJECT);
      const history = new pkg.History(gpkg);
      first = history.commit("As built", ADA);
      expect(history.status()).toMatchObject({ scenario: "Baseline", dirty: false });
    }
    // A saved model is the working copy: the change shows, and goes to a scenario of its own.
    ponding(here, changed);
    let second: string;
    {
      using gpkg = new pkg.GeoPackage(mod, PROJECT);
      const history = new pkg.History(gpkg);
      expect(history.status()).toMatchObject({ dirty: true, baseRevisionId: first });
      expect(() => history.switch("nothere")).toThrow(pkg.HistoryError);
      history.create("option-b");
      history.switch("option-b");
      second = history.commit("Ponding", ADA);
      expect(second).not.toBe(first);
      expect(history.compare(first, second)).not.toEqual([]);
    }
    run(here);

    // Closing the project leaves the one file, which holds everything.
    const names = mod.FS.readdir("/");
    expect(names.filter((n) => n.startsWith("project"))).toEqual(["project.h5"]);
    const bytes = mod.FS.readFile(PROJECT, { encoding: "binary" });
    mkdirSync(out, { recursive: true });
    writeFileSync(resolve(out, "project.h5"), bytes);

    const there = await load();
    there.mod.FS.writeFile(PROJECT, bytes);
    expect(ponding(there)).toBe(changed);
    {
      using gpkg = new there.pkg.GeoPackage(there.mod, PROJECT);
      const history = new there.pkg.History(gpkg);
      expect(history.status()).toMatchObject({
        scenario: "option-b",
        dirty: false,
        baseRevisionId: second,
      });
      expect(history.refs().map((r) => [r.name, r.revisionId])).toEqual(
        expect.arrayContaining([
          ["Baseline", first],
          ["option-b", second],
        ]),
      );
      const runs = history.log().flatMap((r) => r.runs);
      expect(runs).toHaveLength(1);
      expect(history.runRevision(runs[0])).toBe(second);
      expect(gpkg.resultTimes(runs[0]).length).toBeGreaterThan(1);
      history.switch("Baseline");
    }
    // Switching wrote the other scenario's model into the file.
    expect(ponding(there)).toBe(before);
  });
});
