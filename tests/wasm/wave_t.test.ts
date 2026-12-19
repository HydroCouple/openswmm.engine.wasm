/**
 * Real module, wave T: XPOLYGON curve vertices, TimeSeries.quantity, storage
 * footprints, ModelEditor.changeFlowUnits, Solver.setRunActor and
 * Solver.openErrorLocations on tests/fixtures/smoke.inp, extended with a
 * storage node, a control rule and a series nothing uses.
 *
 * The converted and kept models and the results of the run with an actor are
 * written to tests/_work/wasm/t/ for review.
 */
import { describe, it, expect } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { built, fixtures, load, title, work } from "./load.js";

const SMOKE = readFileSync(resolve(fixtures, "smoke.inp"), "utf8");
const DECK = `${SMOKE}
[STORAGE]
ST1              88         6          0          FUNCTIONAL 1000 0 0 0 0

[CONDUITS]
C9               ST1              J3               400        0.01       0          0          0          0

[XSECTIONS]
C9               CIRCULAR     2    0    0    0    1

[TIMESERIES]
SPARE                       0:00       2.0
SPARE                       1:00       3.0

[CONTROLS]
RULE R1
IF NODE J1 DEPTH > 2
THEN CONDUIT C1 STATUS = OPEN
`;

const FT = 0.3048;
const out = resolve(work, "t");
const keep = (name: string, data: string | Uint8Array) => {
  mkdirSync(out, { recursive: true });
  writeFileSync(resolve(out, name), data);
};

async function opened(text = DECK) {
  const { mod, pkg } = await load();
  const solver = new pkg.Solver(mod);
  solver.writeFile("/t.inp", text);
  solver.open("/t.inp", "/t.rpt", "/t.out");
  return { mod, pkg, solver };
}

describe.skipIf(!built)(title("real module: wave T (tables, units, run actor)"), () => {
  it("edits an XPOLYGON curve's vertices and assigns it to a conduit", async () => {
    const { pkg, solver } = await opened();
    try {
      const { tables } = solver;
      const curve = tables.addCurve("PCIRC", pkg.TableType.CURVE_XPOLYGON);
      curve.addVertex(0, 0);
      curve.addVertex(3, 0, 0.25);
      curve.addVertex(3, 2);
      curve.addVertex(0, 2, -0.25);
      expect(curve.vertices).toEqual([
        [0, 0, 0],
        [3, 0, 0.25],
        [3, 2, 0],
        [0, 2, -0.25],
      ]);
      expect(curve.points).toEqual(curve.vertices.map(([x, y]) => [x, y]));
      expect(() => curve.addVertex(1, 1, 1.5)).toThrow(pkg.BadParamError);
      const bowtie: [number, number][] = [
        [0, 0],
        [2, 2],
        [0, 2],
        [2, 0],
      ];
      expect(() => curve.setVertices(bowtie)).toThrow(pkg.GeometryError);
      expect(curve.vertices.length).toBe(4); // refused: the curve keeps its chain
      expect(curve.vertices[1]).toEqual([3, 0, 0.25]);

      const arc = Math.tan(Math.PI / 8);
      curve.setVertices([
        [0, 0, arc],
        [2, 2, arc],
        [0, 4, arc],
        [-2, 2, arc],
      ]);
      solver.links.get("C1").xsect = [pkg.XSectShape.POLYGON, 1, 0, curve.index, 0];
      const { xsect } = solver.links.get("C1");
      expect(xsect.info().geomLabels).toEqual({ scale: 1, is_open: 0, curve_index: curve.index });
      using geometry = xsect.geometry();
      expect(geometry.fullArea).toBeCloseTo(4 * Math.PI, 6);
      expect(() => solver.editor.deleteTable("PCIRC")).toThrow(pkg.DependencyError);
      expect(solver.tables.asCurve("PCIRC").vertices.length).toBe(4); // refused: still there

      // Bulges belong to XPOLYGON curves alone.
      const storage = tables.addCurve("STORE");
      expect(() => storage.addVertex(0, 0)).toThrow(pkg.BadParamError);
      expect(() => storage.setVertices([[0, 0]])).toThrow(pkg.BadParamError);
      storage.addPoint(0, 1);
      expect(storage.vertices).toEqual([[0, 1, 0]]);
    } finally {
      solver.destroy();
    }
  });

  it("reads what a series is used for", async () => {
    const { pkg, solver } = await opened();
    try {
      const { SeriesQuantity } = pkg;
      const quantity = (id: string) => solver.tables.asTimeseries(id).quantity;
      expect(quantity("TS1")).toBe(SeriesQuantity.RAINFALL); // an INTENSITY gage
      expect(quantity("SPARE")).toBe(SeriesQuantity.UNUSED);
    } finally {
      solver.destroy();
    }
  });

  it("stores a storage node's footprint and saves it", async () => {
    const { pkg, solver } = await opened();
    try {
      const { spatial } = solver;
      expect(spatial.storagePolygon("ST1").shape).toEqual([0, 2]);
      const ring: [number, number][] = [
        [0, 0],
        [10, 0],
        [10, 5],
        [0, 5],
        [0, 0],
      ];
      spatial.setStoragePolygon("ST1", ring);
      expect(spatial.storagePolygon("ST1")).toEqual({
        shape: [5, 2],
        data: Float64Array.from(ring.flat()),
      });
      expect(() => spatial.setStoragePolygon("J1", ring)).toThrow(pkg.BadParamError);
      expect(() => spatial.storagePolygon("nope")).toThrow(pkg.ElementNotFoundError);
      solver.write("/saved.inp");
      const again = new pkg.Solver(solver.module);
      try {
        again.open("/saved.inp", "/saved.rpt", "/saved.out");
        expect(again.spatial.storagePolygon("ST1").shape[0]).toBe(5);
      } finally {
        again.destroy();
      }
      spatial.setStoragePolygon("ST1", []);
      expect(spatial.storagePolygon("ST1").shape).toEqual([0, 2]);
    } finally {
      solver.destroy();
    }
  });

  it("converts the flow units, there and back", async () => {
    const { pkg, solver } = await opened();
    try {
      const { FlowUnits } = pkg;
      const j1 = solver.nodes.get("J1");
      const invert = j1.invertElev;
      const dry = solver.editor.changeFlowUnits(FlowUnits.CMS, { dryRun: true });
      expect(dry.status).toBe(0);
      expect(dry.valuesChanged).toBeGreaterThan(0);
      expect(dry.sections.length).toBe(dry.sectionsChanged);
      expect(solver.flowUnits).toBe(FlowUnits.CFS);
      expect(j1.invertElev).toBe(invert); // a dry run leaves views valid

      const change = solver.editor.changeFlowUnits(FlowUnits.CMS);
      expect(change).toEqual({ ...dry, reloaded: false });
      expect(() => j1.invertElev).toThrow(pkg.StaleObjectError);
      expect(solver.flowUnits).toBe(FlowUnits.CMS);
      expect(solver.nodes.get("J1").invertElev).toBeCloseTo(invert * FT, 12);
      expect(change.rules.length).toBe(1);
      const [rule, before, after] = change.rules[0];
      expect(rule).toContain("R1");
      expect(Number(/DEPTH\s*>\s*([\d.]+)/i.exec(before)![1])).toBe(2);
      expect(Number(/DEPTH\s*>\s*([\d.]+)/i.exec(after)![1])).toBeCloseTo(2 * FT, 6);
      expect(change.reviews.length).toBe(change.reviewItems);
      expect(change.reviews.some((row) => row.join(" ").includes("SPARE"))).toBe(true);
      solver.write("/cms.inp");
      keep("convert_cms.inp", solver.readFile("/cms.inp"));

      solver.editor.changeFlowUnits(FlowUnits.CFS);
      expect(solver.nodes.get("J1").invertElev).toBe(invert);
      expect(() => solver.editor.changeFlowUnits(99 as number)).toThrow(pkg.BadParamError);
    } finally {
      solver.destroy();
    }
  });

  it("keeps the numbers and re-reads them in the new units", async () => {
    const { pkg, solver } = await opened();
    try {
      const invert = solver.nodes.get("J1").invertElev;
      const change = solver.editor.changeFlowUnits(pkg.FlowUnits.CMS, { convert: false });
      expect([change.status, change.reloaded]).toEqual([0, true]);
      expect(solver.flowUnits).toBe(pkg.FlowUnits.CMS);
      expect(solver.nodes.get("J1").invertElev).toBe(invert);
      solver.write("/kept.inp");
      keep("keep_cms.inp", solver.readFile("/kept.inp"));
    } finally {
      solver.destroy();
    }
  });

  it("stores who started a run with its results", async () => {
    const { mod, pkg } = await load();
    const solver = new pkg.Solver(mod);
    try {
      expect(() => solver.setRunActor("Bea Runner")).toThrow(pkg.LifecycleError);
      solver.writeFile(
        "/a.inp",
        SMOKE.replace(
          "[OPTIONS]\n",
          "[OPTIONS]\nIO_OUTPUT_WRITER org.hydrocouple.openswmm.plugins.geopackage\n" +
            "IO_OUTPUT_PATH /results.gpkg\n",
        ),
      );
      solver.open("/a.inp", "/a.rpt", "/a.out");
      solver.setRunActor("Bea Runner", "s9", "wave_t 1.0");
      solver.initialize();
      solver.start();
      expect(() => solver.setRunActor("Too Late")).toThrow(pkg.LifecycleError);
      while (solver.step() > 0);
      solver.end();
      solver.close();
      using gpkg = new pkg.GeoPackage(mod, "/results.gpkg");
      expect(
        gpkg.queryInt(
          "SELECT count(*) FROM simulations WHERE author = 'Bea Runner' " +
            "AND agent_session = 's9' AND app = 'wave_t 1.0'",
        ),
      ).toBe(1);
      keep("results.gpkg", solver.readFile("/results.gpkg"));
    } finally {
      solver.destroy();
    }
  });

  it("names the row of each error found while reading the input", async () => {
    const { mod, pkg } = await load();
    const solver = new pkg.Solver(mod);
    try {
      // S1 drains to a node that does not exist.
      const text = SMOKE.replace(/^(S1\s+G1\s+)\S+/m, "$1NOWHERE");
      expect(text).not.toBe(SMOKE);
      solver.writeFile("/bad.inp", text);
      solver.setLenientOpen(true);
      solver.open("/bad.inp", "/bad.rpt", "/bad.out");
      const [error] = solver.openErrorLocations;
      expect(error.message).toBe(solver.openErrors[0]);
      expect(error.message).toContain("NOWHERE");
      expect(error.section).toBe("SUBCATCHMENTS");
      expect(text.split("\n")[error.line - 1]).toContain("NOWHERE");
    } finally {
      solver.destroy();
    }
  });
});
