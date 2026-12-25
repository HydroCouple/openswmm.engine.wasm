/**
 * Real module: subcatchments that deliver to 2D cells (`surface2d.setSubcatchCells`,
 * [2D_SUBCATCHMENT_CELL_MAP]) and the search behind the automatic row (`surface2d.holeCells`).
 *
 * The model it writes back is copied to tests/_work/wasm/subcatch_cells/ for review.
 */
import { describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { built, load, title, work } from "./load.js";
import { RUNTIME_SURFACE_MODEL } from "./decks.js";

const MODEL =
  RUNTIME_SURFACE_MODEL +
  `[RAINGAGES]
RG1 INTENSITY 0:05 1.0 TIMESERIES R1
[TIMESERIES]
R1 0:00 36
R1 3:00 36
[SUBCATCHMENTS]
S1 RG1 J1 0.01 100 10 1 0
[SUBAREAS]
S1 0.012 0.1 1 2.5 25 OUTLET
[INFILTRATION]
S1 75 12 4 7 0
`;

// A 3 by 3 grid of 10 m squares without the middle one: a building.
const X = Array.from({ length: 16 }, (_, i) => 10 * (i % 4));
const Y = Array.from({ length: 16 }, (_, i) => 10 * Math.floor(i / 4));
const QUADS = [0, 1, 2, 3, 5, 6, 7, 8].flatMap((k) => {
  const v = 4 * Math.floor(k / 3) + (k % 3);
  return [v, v + 1, v + 5, v + 4];
});

describe.skipIf(!built)(title("real module: subcatchments that deliver to 2D cells"), () => {
  it("sets, reads, saves and clears the delivery", async () => {
    const { mod, pkg } = await load();
    const solver = new pkg.Solver(mod);
    try {
      solver.writeFile("/roof.inp", MODEL);
      solver.open("/roof.inp", "/roof.rpt", "/roof.out");
      const s = solver.surface2d;
      expect(s.getSubcatchCells("S1")).toBeNull();
      s.setSubcatchCells("S1");
      expect(s.getSubcatchCells("S1")).toEqual([]);
      expect(s.subcatchCellRows().map((r) => r.slice(0, 2))).toEqual([[0, null]]);
      s.setSubcatchCells(0, [1, 0], [0.75, 0.25]);
      expect(s.getSubcatchCells(0)).toEqual([
        [1, 0.75],
        [0, 0.25],
      ]);
      expect(s.subcatchCellRows()).toEqual([
        [0, 1, 0.75],
        [0, 0, 0.25],
      ]);
      expect(() => s.setSubcatchCells(0, [9])).toThrow(pkg.EngineError);
      expect(() => s.setSubcatchCells(0, [0, 1], [0.5, 0.4])).toThrow(pkg.EngineError);
      expect(() => s.setSubcatchCells("NONE")).toThrow(pkg.ElementNotFoundError);
      expect(s.getSubcatchCells(0)).toHaveLength(2);

      solver.write("/saved.inp");
      const saved = new TextDecoder().decode(solver.readFile("/saved.inp"));
      expect(saved).toMatch(/S1\s+RG1\s+\*/);
      expect(saved).toContain("[2D_SUBCATCHMENT_CELL_MAP]");
      mkdirSync(resolve(work, "subcatch_cells"), { recursive: true });
      writeFileSync(resolve(work, "subcatch_cells", "saved.inp"), saved);

      s.clearSubcatchCells("S1");
      expect(s.getSubcatchCells("S1")).toBeNull();
    } finally {
      solver.destroy();
    }
  });

  it("finds the cells around a building", async () => {
    const { mod, pkg } = await load();
    const solver = new pkg.Solver(mod);
    try {
      const found = solver.surface2d.holeCells(X, Y, QUADS, [
        [11, 11, 19, 11, 19, 19, 11, 19],
        [1, 1, 9, 1, 9, 9, 1, 9],
        [],
      ]);
      expect(found.map((r) => r.hole >= 0)).toEqual([true, false, false]);
      expect(found[2].hole).toBe(-2);
      expect(Array.from(found[0].cells)).toEqual([1, 3, 4, 6]);
      expect(found[0].perimeter).toBeCloseTo(40, 9);
      for (const share of found[0].fractions) expect(share).toBeCloseTo(0.25, 12);
      expect(found[1].cells).toHaveLength(0);
    } finally {
      solver.destroy();
    }
  });
});
