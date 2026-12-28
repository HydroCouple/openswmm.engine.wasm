/**
 * Real module: the optional series of [REPORT] SERIES (RDII by unit hydrograph
 * group, buildup and washoff by land use) read live, from the `.out`, and from
 * runs stored in a GeoPackage and in an HDF5 file.
 *
 * The files the run writes are kept in tests/_work/wasm/result_series/ for
 * review.
 */
import { describe, it, expect } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { built, fixtures, load, title, work } from "./load.js";

const DECK = readFileSync(resolve(fixtures, "report_series.inp"), "utf8");
const PLAIN = DECK.replace(/^SERIES .*\n/gm, "");
const GEOPACKAGE = "org.hydrocouple.openswmm.plugins.geopackage";
const HDF5 = "org.hydrocouple.openswmm.plugins.hdf5";
const out = resolve(work, "result_series");

/** Run `deck`; the live series and their values after each step. */
async function run(deck: string, name: string, writer: string, path: string, series?: string) {
  const { mod, pkg } = await load();
  const solver = new pkg.Solver(mod);
  solver.writeFile(`/${name}.inp`, deck);
  solver.open(`/${name}.inp`, `/${name}.rpt`, `/${name}.out`);
  solver.setRunWriters(writer, writer === GEOPACKAGE ? writer : null, path);
  if (series) solver.setRunSeries(series);
  expect(solver.statistics.reportSeries()).toEqual([]);
  solver.initialize();
  solver.start();
  expect(() => solver.setRunSeries("RDII")).toThrow(pkg.LifecycleError);
  const live = solver.statistics.reportSeries();
  let peak = 0;
  while (solver.step() > 0) {
    const now = solver.statistics.reportSeriesValues();
    expect(now).toHaveLength(live.length);
    peak = Math.max(peak, ...now);
  }
  solver.end();
  solver.report();
  solver.close();
  mkdirSync(out, { recursive: true });
  for (const f of [`${name}.out`, path])
    writeFileSync(resolve(out, f), solver.readFile(`/${f}`) as Uint8Array);
  solver.destroy();
  return { mod, pkg, live, peak };
}

describe.skipIf(!built)(title("real module: optional result series"), () => {
  it.each([
    ["GeoPackage", GEOPACKAGE, "series.gpkg"],
    ["HDF5", HDF5, "series.h5"],
  ])("reads the same series live, from the .out and from %s", async (_, writer, path) => {
    const { mod, pkg, live, peak } = await run(DECK, `series_${_}`, writer, path);
    expect(peak).toBeGreaterThan(0);
    using reader = new pkg.OutputReader(mod, `/series_${_}.out`);
    expect(reader.hasNodeVariable(pkg.OutNodeVar.RDII_INFLOW)).toBe(true);
    const columns = reader.reportSeries();
    // The .out keeps the RDII inflow of a whole node among the node variables.
    expect(columns).toEqual(live.filter((s) => s.objectType !== "NODE"));
    expect(new Set(columns.map((c) => c.objectType))).toEqual(
      new Set(["RDII", "COVERAGE", "SUBCATCH"]),
    );
    expect(columns.filter((c) => c.objectId === "J1").map((c) => c.subId)).toContain("UH2");
    expect(columns.map((c) => c.variable)).toContain("washoff:TSS");

    using gpkg = new pkg.GeoPackage(mod, `/${path}`);
    const [sim] = gpkg.simulationIds();
    const times = gpkg.resultTimes(sim);
    expect(times).toHaveLength(reader.periodCount);
    expect(gpkg.runFacts(sim)).toMatchObject({
      flowUnits: reader.flowUnits,
      reportStep: reader.reportStep,
      stepCount: reader.periodCount,
    });
    expect(gpkg.runSurfaceFile(sim)).toBeNull();
    const last = reader.periodCount - 1;
    const at = reader.reportSeriesAt(last);
    let compared = 0;
    columns.forEach((c, i) => {
      const fromOut = reader.reportSeriesValues(i);
      const [t, stored] = gpkg.readResultTs(sim, c.objectType, c.objectId, c.variable, c.subId);
      expect(t).toEqual(times);
      expect(Float32Array.from(stored)).toEqual(fromOut);
      expect(at[i]).toBe(fromOut[last]);
      expect(reader.reportSeriesValues(i, { start: 1, end: 2 })).toEqual(fromOut.slice(1, 3));
      const row = gpkg
        .resultObjects(sim, c.objectType)
        .findIndex((o) => o.objectId === c.objectId && o.subId === c.subId);
      expect(gpkg.readResultStep(sim, c.objectType, c.variable, last)[row]).toBe(stored[last]);
      expect(gpkg.resultVariables(sim, c.objectType).map((v) => v.name)).toContain(c.variable);
      compared += stored.length;
    });
    expect(compared).toBeGreaterThan(columns.length);
    using results = pkg.Results.open(mod, `/series_${_}.out`);
    expect(results.rdii.ids).toContain("J1 UH2");
    expect(results.rdii.length + results.coverages.length + results.series("SUBCATCH").length).toBe(
      new Set(columns.map((c) => `${c.objectType} ${c.objectId} ${c.subId}`)).size,
    );
    columns.forEach((c, i) => {
      const all = results.series(c.objectType);
      const id = c.subId ? `${c.objectId} ${c.subId}` : c.objectId;
      const field = all.variables.get(c.variable)!;
      expect(field.units).toBe(c.units);
      const series = reader.reportSeriesValues(i);
      expect(all.get(id).variables.get(c.variable)!.read().data).toEqual(series);
      expect(field.read({ periods: last }).data[all.ids.indexOf(id)]).toBe(series[last]);
    });
    expect(() => reader.reportSeriesValues(columns.length)).toThrow(RangeError);
    expect(() => reader.reportSeriesAt(-1)).toThrow(RangeError);
    expect(() => gpkg.runFacts("no such run")).toThrow(pkg.GeoPackageError);
    expect(gpkg.resultObjects("no such run", "NODE")).toEqual([]);
  });

  it("adds a series for one run only, and none unless asked", async () => {
    const plain = await run(PLAIN, "plain", GEOPACKAGE, "plain.gpkg");
    expect(plain.live).toEqual([]);
    using none = new plain.pkg.OutputReader(plain.mod, "/plain.out");
    expect(none.reportSeries()).toEqual([]);
    expect(none.reportSeriesAt(0)).toEqual(new Float32Array(0));
    expect(none.hasNodeVariable(plain.pkg.OutNodeVar.RDII_INFLOW)).toBe(false);
    using results = plain.pkg.Results.open(plain.mod, "/plain.out");
    expect(results.rdii.length).toBe(0);
    expect(results.nodes!.variables.has("rdii_inflow")).toBe(false);

    const asked = await run(PLAIN, "asked", GEOPACKAGE, "asked.gpkg", "RDII");
    expect(asked.live.map((s) => s.objectType)).toContain("RDII");
    expect(asked.pkg.compatibilityKey(asked.mod)).toMatch(/^openswmm-engine-compat\/1:.+:.+$/);
  });
});
