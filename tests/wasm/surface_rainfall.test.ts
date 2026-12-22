/**
 * Real module: 2D rainfall by region (`surface2d.rainfallTags`, [2D_RAINFALL])
 * and in bulk (`surface2d.forceRainfallBulk`), HydroCouple/openswmm.engine#411.
 *
 * The model it writes back is copied to tests/_work/wasm/rainfall/ for review.
 */
import { describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { built, load, title, work } from "./load.js";
import { RUNTIME_SURFACE_MODEL } from "./decks.js";

// Gages at 36 and 72 mm/h: 1e-5 and 2e-5 m/s.
const RATE = 1e-5;
const MODEL =
  RUNTIME_SURFACE_MODEL.replace("0 1 2 0.03", "0 1 2 0.03 WEST").replace(
    "0 2 3 0.03",
    "0 2 3 0.03 EAST",
  ) +
  `[RAINGAGES]
RG1 INTENSITY 0:05 1.0 TIMESERIES R1
RG2 INTENSITY 0:05 1.0 TIMESERIES R2
[TIMESERIES]
R1 0:00 36
R1 3:00 36
R2 0:00 72
R2 3:00 72
[2D_RAINFALL]
WEST RG2 0.5
`;

async function open() {
  const { mod, pkg } = await load();
  const solver = new pkg.Solver(mod);
  solver.writeFile("/rain.inp", MODEL);
  solver.open("/rain.inp", "/rain.rpt", "/rain.out");
  return { solver, pkg };
}

const near = (got: ArrayLike<number>, want: number[]) =>
  want.forEach((w, i) => expect(got[i]).toBeCloseTo(w, 12));

describe.skipIf(!built)(title("real module: 2D rainfall by region and in bulk"), () => {
  it("edits the rows, saves them and rains by region", async () => {
    const { solver, pkg } = await open();
    try {
      const tags = solver.surface2d.rainfallTags;
      expect(tags.entries()).toEqual([["WEST", { gage: 1, factor: 0.5 }]]);
      tags.set("EAST", { gage: "RG2" });
      tags.set("WEST", { gage: "RG1", factor: 3 });
      expect(tags.length).toBe(2);
      expect([...tags].sort()).toEqual(["EAST", "WEST"]);
      expect(tags.get("EAST")).toEqual({ gage: 1, factor: 1 });
      expect(() => tags.set("WEST", { gage: "NOGAGE" })).toThrow(pkg.ElementNotFoundError);
      expect(() => tags.set("WEST", { gage: 0, factor: -1 })).toThrow(pkg.EngineError);
      tags.set("GONE", { gage: 0 });
      tags.delete("GONE");
      expect(tags.has("GONE")).toBe(false);
      expect(() => tags.delete("GONE")).toThrow(pkg.ElementNotFoundError);

      solver.write("/saved.inp");
      const saved = new TextDecoder().decode(solver.readFile("/saved.inp"));
      expect(saved).toMatch(/\[2D_RAINFALL\][^[]*WEST\s+RG1\s+3/);
      mkdirSync(resolve(work, "rainfall"), { recursive: true });
      writeFileSync(resolve(work, "rainfall", "saved.inp"), saved);

      solver.initialize();
      solver.start();
      for (let i = 0; i < 3; i++) solver.step();
      near(solver.surface2d.getRainfallBulk(), [3 * RATE, 2 * RATE]);
    } finally {
      solver.destroy();
    }
  });

  it("forces listed cells and leaves the others on their gages", async () => {
    const { solver, pkg } = await open();
    try {
      solver.initialize();
      solver.start();
      const s = solver.surface2d;
      const persist = { persist: pkg.ForcingPersist.PERSIST };
      s.forceRainfallBulk([4 * RATE], [0], persist);
      const east = () => s.getRainfallBulk()[1];
      for (let i = 0; i < 3; i++) solver.step();
      near(s.getRainfallBulk(), [4 * RATE]);
      expect(east()).toBeGreaterThan(0);
      expect(() => s.forceRainfallBulk([0, 0], [0, 9], persist)).toThrow(pkg.EngineError);
      s.forceRainfallBulk([0, 5 * RATE], null, persist);
      for (let i = 0; i < 3; i++) solver.step();
      near(s.getRainfallBulk(), [0, 5 * RATE]);
    } finally {
      solver.destroy();
    }
  });
});
