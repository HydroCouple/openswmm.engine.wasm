/**
 * Real module: the Solver's clock and routing-step readers and the
 * CrossSection records of links, checked against what tests/fixtures/smoke.inp
 * says. The mock tier covers only their plumbing.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { built, fixtures, load, title } from "./load.js";

const SMOKE = readFileSync(resolve(fixtures, "smoke.inp"), "utf8");
const at = (hour: number, minute = 0) => new Date(Date.UTC(2026, 0, 1, hour, minute));

async function opened(text = SMOKE) {
  const { mod, pkg } = await load();
  const solver = new pkg.Solver(mod);
  solver.writeFile("/c.inp", text);
  solver.open("/c.inp", "/c.rpt", "/c.out");
  return { pkg, solver };
}

describe.skipIf(!built)(title("real module: Solver clock and CrossSection"), () => {
  it("currentDatetime follows the elapsed time from the model's start", async () => {
    const { solver } = await opened();
    try {
      solver.initialize();
      solver.start();
      expect(solver.currentDatetime).toEqual(at(0));
      const elapsed = solver.advanceTo(3600);
      expect(elapsed).toBeGreaterThanOrEqual(3600);
      const now = solver.currentDatetime.getTime() - solver.simStartTime.getTime();
      expect(Math.abs(now - elapsed * 1000)).toBeLessThanOrEqual(1);
      while (solver.step() > 0);
      expect(Math.abs(solver.currentDatetime.getTime() - at(6).getTime())).toBeLessThanOrEqual(1);
    } finally {
      solver.destroy();
    }
  });

  it("simEndTime is the end the engine runs to, and follows an edit", async () => {
    const { solver } = await opened();
    try {
      expect(solver.simEndTime).toEqual(at(6));
      solver.endDatetime = at(1, 30);
      expect(solver.simEndTime).toEqual(at(1, 30));
      solver.initialize();
      solver.start();
      let last = 0;
      for (const elapsed of solver.steps()) last = elapsed;
      expect(last).toBeCloseTo(5400, 3);
    } finally {
      solver.destroy();
    }
  });

  it("routingStep is the configured step in seconds, not the last adaptive one", async () => {
    const { solver } = await opened();
    try {
      expect(solver.routingStep).toBe(30);
      solver.options.set("ROUTING_STEP", "15");
      expect(solver.routingStep).toBe(15);
      solver.initialize();
      solver.start();
      solver.advanceTo(3600);
      expect(solver.routingStep).toBe(15);
    } finally {
      solver.destroy();
    }
  });

  it("isBetweenEvents says whether the model has events", async () => {
    const { solver } = await opened();
    try {
      expect(solver.isBetweenEvents).toBe(false);
      solver.events.append([at(0), at(6)]); // the whole run: the clock is never between events
      expect(solver.isBetweenEvents).toBe(true);
      solver.events.clear();
      expect(solver.isBetweenEvents).toBe(false);
    } finally {
      solver.destroy();
    }
  });

  it("CrossSection names a link's shape and parameters", async () => {
    const { pkg, solver } = await opened();
    try {
      const { xsect } = solver.links.get("C1");
      const circular = xsect.info();
      expect(circular).toBeInstanceOf(pkg.CrossSection);
      expect([circular.shape, circular.shapeName]).toEqual([pkg.XSectShape.CIRCULAR, "CIRCULAR"]);
      expect(circular.geomLabels).toEqual({ diameter: 1.5 });
      solver.links.get("C1").xsect = [pkg.XSectShape.TRAPEZOIDAL, 2, 3, 0.5, 1];
      const trapezoid = solver.links.get("C1").xsect.info();
      expect(trapezoid.shapeName).toBe("TRAPEZOIDAL");
      expect(trapezoid.geomLabels).toEqual({
        height: 2,
        bottom_width: 3,
        left_slope: 0.5,
        right_slope: 1,
      });
      expect(circular.geomLabels).toEqual({ diameter: 1.5 }); // a record, not a live view
    } finally {
      solver.destroy();
    }
  });
});
