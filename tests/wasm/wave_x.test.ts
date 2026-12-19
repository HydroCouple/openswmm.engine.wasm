/**
 * Real module, wave X: POLYGON cross-sections — XSection.setPolygon,
 * setBoundary, polygon and boundary, XSectionGeometry.fromBoundary,
 * validateBoundary and boundaryErrorName.
 *
 * The chains are those of the engine's python/tests/engine/test_links_pythonic.py
 * and test_xsect_geometry.py; the running case is the two-conduit FV model of
 * its test_link_polygon_runtime.cpp, kept in tests/_work/wasm/x/ for review.
 */
import { describe, it, expect } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { built, fixtures, load, title, work } from "./load.js";

// A 3 x 2 box with a peaked roof: counter-clockwise, lowest point at 0, and not
// symmetric under exchanging x with y.
const HOUSE_X = [0, 3, 3, 1.5, 0];
const HOUSE_Y = [0, 0, 2, 3, 2];
// Four quarter arcs trace a circle of radius 2.
const CIRCLE_X = [0, 2, 0, -2];
const CIRCLE_Y = [0, 2, 4, 2];
const ARCS = Array(4).fill(Math.tan(Math.PI / 8));
const BOWTIE_X = [0, 2, 0, 2];
const BOWTIE_Y = [0, 2, 2, 0];

const FV_MODEL = `[OPTIONS]
FLOW_UNITS           CFS
FLOW_ROUTING         FV
START_DATE           01/01/2026
START_TIME           00:00:00
END_DATE             01/01/2026
END_TIME             02:00:00
REPORT_STEP          00:05:00
ROUTING_STEP         5
ALLOW_PONDING        NO

[JUNCTIONS]
J0  40.0  12.0  0  0  0
J1  39.6  12.0  0  0  0

[OUTFALLS]
O1  39.2  FREE  NO

[CONDUITS]
C0  J0  J1  200.0  0.013  0  0  0
C1  J1  O1  200.0  0.013  0  0  0

[XSECTIONS]
C0  CIRCULAR  4.0  0  0  0  1
C1  CIRCULAR  4.0  0  0  0  1

[INFLOWS]
J0  FLOW  ""  FLOW  1.0  1.0  12.0

[REPORT]
INPUT  NO
CONTROLS  NO
`;

async function opened(text = readFileSync(resolve(fixtures, "smoke.inp"), "utf8")) {
  const { mod, pkg } = await load();
  const solver = new pkg.Solver(mod);
  solver.writeFile("/x.inp", text);
  solver.open("/x.inp", "/x.rpt", "/x.out");
  return { mod, pkg, solver };
}

const close = (a: ArrayLike<number>, b: readonly number[], digits = 9) => {
  expect(a.length).toBe(b.length);
  b.forEach((v, i) => expect(a[i]).toBeCloseTo(v, digits));
};

describe.skipIf(!built)(title("real module: wave X (polygon cross-sections)"), () => {
  it("installs a polygon before the run and reads it back", async () => {
    const { pkg, solver } = await opened();
    try {
      const { CONSERVE_DEPTH, CONSERVE_VOLUME } = pkg.GeomChangePolicy;
      const { xsect } = solver.links.get("C1");
      expect(() => xsect.polygon()).toThrow(pkg.GeometryError);
      expect(() => xsect.boundary()).toThrow(pkg.GeometryError);
      expect(() => xsect.setPolygon(BOWTIE_X, BOWTIE_Y, CONSERVE_DEPTH)).toThrow(pkg.GeometryError);
      expect(xsect.shape).toBe(pkg.XSectShape.CIRCULAR); // a refused call changes nothing
      expect(xsect.setPolygon(HOUSE_X, HOUSE_Y, CONSERVE_VOLUME)).toBe(0);
      expect(xsect.shape).toBe(pkg.XSectShape.POLYGON);
      const [x, y] = xsect.polygon();
      close(x, HOUSE_X);
      close(y, HOUSE_Y);
      expect(xsect.info().geomLabels).toEqual({ scale: 1, is_open: 0, curve_index: -1 });
      using geometry = xsect.geometry();
      expect(geometry.fullArea).toBeCloseTo(7.5, 6);

      // A weir, pump or other non-conduit has no section to replace.
      const other = [...solver.links].find((l) => l.type !== pkg.LinkType.CONDUIT);
      if (other) {
        expect(() => other.xsect.setPolygon(HOUSE_X, HOUSE_Y, CONSERVE_DEPTH)).toThrow(
          pkg.BadParamError,
        );
      }
    } finally {
      solver.destroy();
    }
  });

  it("keeps arcs and the open flag, through a save and a reopen", async () => {
    const { pkg, solver } = await opened();
    try {
      const { CONSERVE_DEPTH } = pkg.GeomChangePolicy;
      const c1 = solver.links.get("C1").xsect;
      expect(c1.setBoundary(CIRCLE_X, CIRCLE_Y, CONSERVE_DEPTH, { bulge: ARCS })).toBe(0);
      const b = c1.boundary();
      expect(b).toBeInstanceOf(pkg.SectionBoundary);
      expect([b.length, b.isOpen]).toEqual([4, false]);
      close(b.x, CIRCLE_X);
      close(b.y, CIRCLE_Y);
      close(b.bulge, ARCS, 12);
      using circle = c1.geometry();
      expect(circle.fullDepth).toBeCloseTo(4, 9);
      expect(circle.fullArea).toBeCloseTo(4 * Math.PI, 6);

      const c2 = solver.links.get("C2").xsect;
      c2.setBoundary([-2, -2, 2, 2], [4, 0, 0, 4], CONSERVE_DEPTH, { isOpen: true });
      expect(c2.boundary().isOpen).toBe(true);
      expect(Array.from(c2.boundary().bulge)).toEqual([0, 0, 0, 0]);
      expect(() =>
        c2.setBoundary(CIRCLE_X, CIRCLE_Y, CONSERVE_DEPTH, { bulge: [0, 1.5, 0, 0] }),
      ).toThrow(pkg.GeometryError); // a sweep past a half circle

      solver.write("/saved.inp");
      const again = new pkg.Solver(solver.module);
      try {
        again.open("/saved.inp", "/saved.rpt", "/saved.out");
        const r1 = again.links.get("C1").xsect.boundary();
        close(r1.x, CIRCLE_X);
        close(r1.bulge, ARCS);
        expect(again.links.get("C2").xsect.boundary().isOpen).toBe(true);
      } finally {
        again.destroy();
      }
    } finally {
      solver.destroy();
    }
  });

  it("changes a section during an FV run and returns the water displaced", async () => {
    mkdirSync(resolve(work, "x"), { recursive: true });
    writeFileSync(resolve(work, "x", "fv.inp"), FV_MODEL);
    const { pkg, solver } = await opened(FV_MODEL);
    try {
      const { CONSERVE_DEPTH, CONSERVE_VOLUME } = pkg.GeomChangePolicy;
      solver.initialize();
      solver.start();
      solver.until(1800);
      const link = solver.links.get("C0");
      // Half the pipe's size: the same depth holds less water.
      const before = link.volume;
      const half = CIRCLE_X.map((x) => x / 2);
      const halfY = CIRCLE_Y.map((y) => y / 2);
      const removed = link.xsect.setBoundary(half, halfY, CONSERVE_DEPTH, { bulge: ARCS });
      expect(before).toBeGreaterThan(0);
      expect(removed).toBeGreaterThan(0);
      expect(removed).toBeCloseTo(before - link.volume, 6);
      const kept = link.volume;
      expect(link.xsect.setBoundary(CIRCLE_X, CIRCLE_Y, CONSERVE_VOLUME, { bulge: ARCS })).toBe(0);
      expect(link.volume).toBeCloseTo(kept, 6);
      while (solver.step() > 0);
      solver.end();
    } finally {
      solver.destroy();
    }
  });

  it("refuses a change during a run under another routing model", async () => {
    const { pkg, solver } = await opened();
    try {
      solver.initialize();
      solver.start();
      solver.step();
      const { xsect } = solver.links.get("C1");
      expect(() => xsect.setPolygon(HOUSE_X, HOUSE_Y, pkg.GeomChangePolicy.CONSERVE_DEPTH)).toThrow(
        pkg.GeometryError,
      );
      expect(xsect.shape).toBe(pkg.XSectShape.CIRCULAR);
    } finally {
      solver.destroy();
    }
  });

  it("builds a section from a boundary without a model", async () => {
    const { mod, pkg } = await load();
    const { XSectionGeometry } = pkg;
    using circle = XSectionGeometry.fromBoundary(mod, CIRCLE_X, CIRCLE_Y, {
      bulge: ARCS,
      units: "US",
    });
    expect(circle.shape).toBe(pkg.XSectShape.POLYGON);
    expect(circle.fullArea).toBeCloseTo(4 * Math.PI, 6);
    expect(circle.area(2)).toBeCloseTo(2 * Math.PI, 6);
    using half = XSectionGeometry.fromBoundary(mod, [-8, -8, 8, 8], [16, 0, 0, 16], {
      scale: 0.5,
      isOpen: true,
      units: "US",
    });
    expect(half.fullDepth).toBeCloseTo(8, 9);
    expect(half.area(2)).toBeCloseTo(16, 6);
    expect(() => XSectionGeometry.fromBoundary(mod, BOWTIE_X, BOWTIE_Y, { units: "US" })).toThrow(
      /SELF_INTERSECTING: chords 0 and 2 cross/,
    );
  });

  it("validates a boundary and names the code and the offending element", async () => {
    const { mod, pkg } = await load();
    const { BoundaryCode, validateBoundary } = pkg;
    const ok = validateBoundary(mod, CIRCLE_X, CIRCLE_Y, { bulge: ARCS });
    expect([ok.ok, ok.code, ok.element, ok.partner]).toEqual([true, BoundaryCode.OK, -1, -1]);
    expect(ok.piecesUsed).toBeGreaterThan(0);
    expect(ok.describe()).toBe(`OK (${ok.piecesUsed} of ${ok.piecesMax} pieces)`);
    const bowtie = validateBoundary(mod, BOWTIE_X, BOWTIE_Y);
    expect([bowtie.ok, bowtie.name, bowtie.element, bowtie.partner]).toEqual([
      false,
      "SELF_INTERSECTING",
      0,
      2,
    ]);
    const nan = validateBoundary(mod, [0, NaN, 2], [0, 2, 0]);
    expect([nan.code, nan.element]).toEqual([BoundaryCode.NON_FINITE, 1]);
    const bulge = validateBoundary(mod, CIRCLE_X, CIRCLE_Y, { bulge: [0, 0, 1.5, 0] });
    expect([bulge.code, bulge.element]).toEqual([BoundaryCode.BULGE_TOO_LARGE, 2]);
    expect(validateBoundary(mod, [0, 1], [0, 1]).code).toBe(BoundaryCode.TOO_FEW_POINTS);
    expect(validateBoundary(mod, [0, 1, 2], [0, 0, 0]).code).toBe(BoundaryCode.ZERO_AREA);

    const codes = Object.values(BoundaryCode).filter((v) => typeof v === "number") as number[];
    for (const code of codes) expect(pkg.boundaryErrorName(mod, code)).toBe(BoundaryCode[code]);
    expect(() => pkg.boundaryErrorName(mod, codes.length)).toThrow(pkg.BadParamError);
  });
});
