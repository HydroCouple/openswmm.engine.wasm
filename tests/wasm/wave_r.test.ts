/**
 * Real module, wave R: RefinementForest, the [2D_REFINEMENT] rows of a model
 * and Surface2D.getNodeSpillWithheldBulk.
 *
 * The first model is tests/fixtures/smoke2d.inp with the rows of its own,
 * unrefined mesh; the second is the refined strip of the engine's
 * python/tests/test_2d_refinement.py. Both decks are written to
 * tests/_work/wasm/r/ for review.
 */
import { describe, it, expect } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ForestClosure } from "../../src/js/index.js";
import { built, fixtures, load, title, work } from "./load.js";

const out = resolve(work, "r");
const keep = (name: string, text: string) => {
  mkdirSync(out, { recursive: true });
  writeFileSync(resolve(out, name), text);
};

const HEAD = `[OPTIONS]
FLOW_UNITS           CMS
FLOW_ROUTING         DYNWAVE
START_DATE           01/01/2026
START_TIME           00:00:00
END_DATE             01/01/2026
END_TIME             00:02:00
REPORT_STEP          00:01:00
ROUTING_STEP         1

[JUNCTIONS]
J1      0.0   1.0       0          0         0

[OUTFALLS]
O1     -0.5    FREE  NO

[CONDUITS]
C1      J1    O1  30.0    0.013      0         0          0

[XSECTIONS]
C1      CIRCULAR  0.3    0      0      0      1

[2D_OPTIONS]
MOMENTUM_EQUATION FULL_SWE
REPORT_2D        NO
`;

const STRIP = {
  x: [0, 10, 20, 0, 10, 20],
  y: [0, 0, 0, 10, 10, 10],
  z: [1, 1, 1, 1, 1, 1],
  tri: [
    [0, 1, 4],
    [0, 4, 3],
    [1, 2, 5],
    [1, 5, 4],
  ],
};

/** The closure as a deck; `swap` exchanges two cells to break the tree. */
function deckOf(c: ForestClosure, section: string, swap?: [number, number]): string {
  const cells = Array.from({ length: c.triangles.shape[0] }, (_, i) =>
    Array.from(c.triangles.data.subarray(3 * i, 3 * i + 3)),
  );
  if (swap) [cells[swap[0]], cells[swap[1]]] = [cells[swap[1]], cells[swap[0]]];
  const vertices = Array.from(c.x, (x, i) => `${x} ${c.y[i]} ${c.z[i]}`);
  return [
    HEAD,
    "[2D_VERTICES]",
    ...vertices,
    "\n[2D_TRIANGLES]",
    ...cells.map((t) => `${t.join(" ")} 0.03`),
    `\n${section}`,
  ].join("\n");
}

describe.skipIf(!built)(title("real module: wave R (2D refinement)"), () => {
  it("builds a forest, refines it and writes its closure and rows", async () => {
    const { mod, pkg } = await load();
    using f = new pkg.RefinementForest(mod, STRIP.x, STRIP.y, STRIP.z, STRIP.tri);
    expect([f.vertexCount, f.nodeCount, f.leafCount]).toEqual([6, 4, 4]);
    expect(Array.from(f.leaves())).toEqual([0, 1, 2, 3]);
    expect(f.refine([0, 3])).toBe(2);
    expect([f.vertexCount, f.nodeCount, f.leafCount]).toEqual([11, 12, 10]);
    expect(f.node(0)).toEqual({ v1: 0, v2: 1, v3: 4, level: 0, isLeaf: false });
    expect(() => f.node(99)).toThrow(pkg.BadIndexError);
    const [vx, vy] = f.vertices();
    const mid = vx.findIndex((x, v) => v >= 6 && x === 10 && vy[v] === 5);
    f.setVertexZ(mid, 1.02);
    expect(f.vertex(mid)).toEqual([10, 5, 1.02]);
    expect(f.terrainError(0)).toBeCloseTo(0.02, 12);
    expect(f.terrainError(1)).toBe(0);
    f.setVertexZBulk([mid], [1.04]);
    const closure = f.closure();
    expect(closure.triangles.shape).toEqual([12, 3]);
    expect(closure.green.reduce((a, b) => a + b, 0)).toBe(4);
    expect(closure.z[mid]).toBe(1.04);
    const [base, split] = f.rows();
    expect(Array.from(base.data)).toEqual(STRIP.tri.flat());
    expect(split.shape).toEqual([2, 4]);
    const section = f.section();
    expect(section.startsWith("[2D_REFINEMENT]\n")).toBe(true);
    expect(section.match(/SPLIT/g)!.length).toBe(3); // two rows and the header comment
    expect(() => new pkg.RefinementForest(mod, STRIP.x, STRIP.y, STRIP.z, [[0, 1, 9]])).toThrow(
      pkg.BadParamError,
    );
  });

  it("opens, checks, replaces and saves the rows of a refined model", async () => {
    const { mod, pkg } = await load();
    const f = new pkg.RefinementForest(mod, STRIP.x, STRIP.y, STRIP.z, STRIP.tri);
    f.refine([0, 3]);
    const closure = f.closure();
    const section = f.section();
    const [base, split] = f.rows();
    f.destroy();
    expect(() => f.leafCount).toThrow(pkg.StaleObjectError);

    const open = (name: string, text: string) => {
      keep(`${name}.inp`, text);
      const solver = new pkg.Solver(mod);
      solver.writeFile(`/${name}.inp`, text);
      solver.open(`/${name}.inp`, `/${name}.rpt`, `/${name}.out`);
      return solver;
    };
    const tree = open("tree", deckOf(closure, section));
    try {
      expect(tree.surface2d.refinementRows()).toEqual([base, split]);
      expect(tree.surface2d.refinementCheck()).toEqual([true, ""]);
      tree.write("/saved.inp");
      expect(new TextDecoder().decode(tree.readFile("/saved.inp"))).toContain(section);
    } finally {
      tree.destroy();
    }

    const plain = open("plain", deckOf(closure, ""));
    try {
      const s = plain.surface2d;
      expect(s.refinementRows().map((r) => r.shape)).toEqual([
        [0, 3],
        [0, 4],
      ]);
      const [valid, why] = s.refinementCheck();
      expect(valid).toBe(false);
      expect(why).toContain("no [2D_REFINEMENT] rows");
      s.setRefinement(base, split);
      expect(s.refinementRows()).toEqual([base, split]);
      expect(s.refinementCheck()[0]).toBe(true);
      expect(() => s.setRefinement([], split)).toThrow(pkg.BadParamError);
      s.setRefinement([], []);
      expect(s.refinementRows()[0].shape).toEqual([0, 3]);
    } finally {
      plain.destroy();
    }

    const swapped = open("swapped", deckOf(closure, section, [2, 3]));
    try {
      const [valid, why] = swapped.surface2d.refinementCheck();
      expect(valid).toBe(false);
      expect(why).toContain("triangle 2 ");
    } finally {
      swapped.destroy();
    }
  });

  it("runs smoke2d.inp with a [2D_REFINEMENT] block and reads the withheld spill", async () => {
    const { mod, pkg } = await load();
    const deck = readFileSync(resolve(fixtures, "smoke2d.inp"), "utf8");
    const solver = new pkg.Solver(mod);
    try {
      // The mesh of the deck itself, so every cell index in the deck still holds.
      solver.writeFile("/base.inp", deck);
      solver.open("/base.inp", "/base.rpt", "/base.out");
      solver.initialize();
      const { x, y, z } = solver.surface2d.getVertexCoords();
      const tri = Array.from({ length: solver.surface2d.nTriangles }, (_, i) =>
        solver.surface2d.getTriangleVertices(i),
      );
      solver.close();
      using f = new pkg.RefinementForest(mod, x, y, z, tri);
      const text = `${deck}\n${f.section()}`;
      keep("smoke2d.inp", text);
      solver.writeFile("/r.inp", text);
      const run = new pkg.Solver(mod);
      try {
        run.open("/r.inp", "/r.rpt", "/r.out");
        const [base, split] = run.surface2d.refinementRows();
        expect([base.shape, split.shape]).toEqual([
          [8, 3],
          [0, 4],
        ]);
        expect(Array.from(base.data)).toEqual(tri.flat());
        run.initialize();
        run.start();
        while (run.step() > 0);
        const withheld = run.surface2d.getNodeSpillWithheldBulk();
        expect(withheld.length).toBe(run.nodes.length);
        expect(withheld.every((v) => Number.isFinite(v) && v >= 0)).toBe(true);
        run.end();
      } finally {
        run.destroy();
      }
    } finally {
      solver.destroy();
    }
  });
});
