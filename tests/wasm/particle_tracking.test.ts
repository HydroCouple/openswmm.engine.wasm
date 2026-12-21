/**
 * Real module: particle tracking over the 2D results the smoke deck writes.
 *
 * tests/fixtures/smoke2d.inp runs to its end and writes its [2D_OPTIONS]
 * OUTPUT_FILE into MEMFS; a ParticleTracker releases a pulse in the deepest
 * cell, writes a trace beside the results, and a ParticleTrace reads it back.
 * The trace is copied to tests/_work/wasm/ for a native cross-read.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { built, fixtures, load, title, work } from "./load.js";

const RESULTS = "/2d_complete_example.h5";

describe.skipIf(!built)(title("real module: particle tracking on saved 2D results"), () => {
  it("runs a pulse over the smoke 2D results and reads the trace back", async () => {
    const { mod, pkg } = await load();
    const {
      Solver,
      Output2DReader,
      ParticleTracker,
      ParticleTrace,
      ParticleSourceKind,
      ParticleState,
      BadParamError,
      EngineError,
      FileError,
    } = pkg;
    expect(ParticleTracker.available(mod)).toBe(true);

    const solver = new Solver(mod);
    solver.writeFile("/smoke2d.inp", readFileSync(resolve(fixtures, "smoke2d.inp"), "utf8"));
    solver.open("/smoke2d.inp", "/smoke2d.rpt", "/smoke2d.out");
    solver.initialize();
    solver.start(true);
    while (solver.step() > 0);
    solver.end();
    solver.report();
    solver.close();
    solver.destroy();
    expect(mod.FS.analyzePath(RESULTS).exists).toBe(true);

    // The deepest cell halfway through, and a small square around its centroid.
    const reader = new Output2DReader(mod, RESULTS);
    const frames = reader.read("/time").data.length;
    const depth = reader.read("/Mesh2_face_depth", [Math.floor(frames / 2), null])
      .data as Float32Array;
    const nx = reader.read("/Mesh2_node_x").data as Float64Array;
    const ny = reader.read("/Mesh2_node_y").data as Float64Array;
    const faces = reader.read("/Mesh2_face_nodes");
    reader.close();
    let cell = 0;
    for (let i = 1; i < depth.length; ++i) if (depth[i] > depth[cell]) cell = i;
    const stride = faces.shape[1];
    const corners = Array.from(faces.data as ArrayLike<number | bigint>, Number)
      .slice(cell * stride, (cell + 1) * stride)
      .filter((v) => v >= 0);
    const cx = corners.reduce((s, v) => s + nx[v], 0) / corners.length;
    const cy = corners.reduce((s, v) => s + ny[v], 0) / corners.length;
    const d = 0.05;
    const ring: [number, number][] = [
      [cx - d, cy - d],
      [cx + d, cy - d],
      [cx + d, cy + d],
      [cx - d, cy + d],
    ];

    using tracker = new ParticleTracker(mod, RESULTS);
    expect(tracker.path).toBe(RESULTS);
    const info = tracker.info;
    expect(info.hasEdgeFlux).toBe(true);
    expect(info.frameCount).toBe(frames);
    expect(info.cellCount).toBe(depth.length);
    expect(info.extent[0]).toBeLessThan(info.extent[2]);
    expect(ParticleTracker.defaultPath(mod, RESULTS)).toBe("/2d_complete_example.ptrace-1.h5");
    expect(tracker.locate(cx, cy)[1]).toBe(cell);
    expect(tracker.locate(info.extent[0] - 1, info.extent[1] - 1)).toEqual([-1, -1]);

    // Run 1: a dry depth above every depth strands the particles where they are released, so
    // every output frame after the first stores all of them.
    const defaults = ParticleTracker.defaultSettings(mod);
    expect(tracker.settings).toEqual(defaults);
    expect(tracker.schedule).toEqual(ParticleTracker.defaultSchedule(mod));
    tracker.settings = { seed: 7, decayWhileStranded: false, dryDepthM: 1000 };
    const settings = { ...defaults, seed: 7, decayWhileStranded: false, dryDepthM: 1000 };
    expect(tracker.settings).toEqual(settings);
    tracker.schedule = { mass: 2, particleCount: 200 };
    expect(tracker.schedule.particleCount).toBe(200);
    tracker.addSource({ kind: ParticleSourceKind.CELL, cell, sourceId: 3 });
    tracker.addSource({ kind: ParticleSourceKind.POLYGON, points: ring, sourceId: 4, weight: 1 });
    expect(tracker.sources).toHaveLength(2);
    tracker.addTarget("deepest", [cell]);
    expect(tracker.targets).toEqual([{ name: "deepest", cells: [cell] }]);
    expect(() => tracker.addSource({ kind: ParticleSourceKind.CELL, cell: depth.length })).toThrow(
      pkg.BadIndexError,
    );
    expect(() => tracker.addTarget("empty", [])).toThrow(BadParamError);
    expect(tracker.runInfo).toBeNull();

    const stages: string[] = [];
    const run = tracker.run(null, {
      progress: (fraction, stage) => {
        expect(fraction).toBeGreaterThanOrEqual(0);
        expect(fraction).toBeLessThanOrEqual(1);
        stages.push(stage);
        return false;
      },
    });
    expect(stages.length).toBeGreaterThan(0);
    expect(run.outputPath).toBe("/2d_complete_example.ptrace-1.h5");
    expect(run.outputFrames).toBe(frames);
    expect(run.particleCount).toBe(200);
    expect(run.unplaced).toBe(0);
    expect(run.targetCount).toBe(1);
    expect(run.balance.released).toBeCloseTo(2, 9);
    expect(run.balance.stranded).toBeCloseTo(2, 9);
    expect(run.balance.active + run.balance.exitedBoundary + run.balance.exited1d).toBe(0);
    expect(run.released.map((r) => r.sourceId)).toEqual([3, 4]);
    expect(run.released.reduce((s, r) => s + r.particles, 0)).toBe(200);
    expect(run.released.reduce((s, r) => s + r.mass, 0)).toBeCloseTo(2, 9);
    expect(run.boundaryExits).toEqual([]);
    expect(run.couplingExits).toEqual([]);
    expect(tracker.runInfo).toEqual(run);
    writeFileSync(resolve(work, "smoke2d.ptrace-1.h5"), mod.FS.readFile(run.outputPath));

    using trace = new ParticleTrace(mod, run.outputPath);
    expect(trace.path).toBe(run.outputPath);
    const ti = trace.info;
    expect(ti.formatVersion).toBe(1);
    expect(ti.resultsPath).toContain("2d_complete_example.h5");
    expect(ti.resultsFrames).toBe(frames);
    expect(ti.frameCount).toBe(frames);
    expect(ti.cellCount).toBe(depth.length);
    expect(ti.sourceCount).toBe(2);
    expect(ti.targetCount).toBe(1);
    expect(ti.particleCount).toBe(200);
    expect(ti.unplaced).toBe(0);
    expect(ti.hasArrivalMass).toBe(true);
    expect(ti.extent).toEqual(info.extent);
    expect(ti.timeOriginDays).toBeCloseTo(info.timeOriginDays, 9);
    expect(ti.rangeMass[0]).toBeGreaterThan(0);
    expect(ti.rangeMass[1]).toBeLessThanOrEqual(0.011);
    expect(ti.rangeAge[1]).toBeCloseTo(info.durationS, 3);
    expect(trace.settings).toEqual(settings);
    expect(trace.schedule.particleCount).toBe(200);
    expect(trace.sources).toEqual([
      { kind: ParticleSourceKind.CELL, points: [], sourceId: 3, cell, weight: 0 },
      { kind: ParticleSourceKind.POLYGON, points: ring, sourceId: 4, cell: -1, weight: 1 },
    ]);
    expect(trace.targets).toEqual([{ name: "deepest", cells: [cell] }]);
    expect(trace.released).toEqual(run.released);
    expect(trace.timesDays).toHaveLength(frames);
    expect(trace.timesDays[0]).toBeCloseTo(ti.timeOriginDays, 9);
    expect(Array.from(trace.resultFrames)).toEqual([...Array(frames).keys()]);

    // Frame 0 is published before the first release; afterwards the stored records are the
    // active and stranded particles, and their mass is the balance's.
    const balance = trace.balance();
    expect(balance).toHaveLength(frames);
    expect(Object.values(balance[0]).every((v) => v === 0)).toBe(true);
    expect(balance[frames - 1]).toEqual(run.balance);
    expect(trace.frameSize(0)).toBe(0);
    expect(trace.readFrame(0).length).toBe(0);
    const f1 = trace.readFrame(1);
    expect(f1.length).toBe(200);
    expect(trace.frameSize(1)).toBe(200);
    expect(f1.resultFrame).toBe(1);
    expect(f1.timeDays).toBeCloseTo(trace.timesDays[1], 12);
    let held = 0;
    for (let k = 0; k < f1.length; ++k) {
      expect(f1.state[k]).toBe(ParticleState.STRANDED);
      expect([3, 4]).toContain(f1.source[k]);
      expect(f1.cell[k]).toBe(cell);
      expect(f1.x[k]).toBeGreaterThanOrEqual(info.extent[0]);
      expect(f1.x[k]).toBeLessThanOrEqual(info.extent[2]);
      expect(f1.ageS[k]).toBeGreaterThan(0);
      expect(f1.depthM[k]).toBeGreaterThanOrEqual(0);
      held += f1.mass[k];
    }
    expect(held).toBeCloseTo(balance[1].stranded, 4);
    expect(new Set(f1.id).size).toBe(200);
    const c1 = trace.concentration(1);
    expect(c1).toHaveLength(depth.length);
    expect(Math.max(...c1)).toBe(0); // a dry cell has no water to dilute into
    expect(trace.boundaryExits()).toEqual([]);
    expect(trace.couplingExits()).toEqual([]);
    const [first, mass] = trace.arrivals(0);
    expect(first).toHaveLength(200);
    expect(mass).toHaveLength(200);
    expect(() => trace.arrivals(1)).toThrow(pkg.BadIndexError);
    expect(() => trace.readFrame(frames)).toThrow(pkg.BadIndexError);
    expect(() => trace.concentration(-1)).toThrow(pkg.BadIndexError);

    // Run 2: the real dry depth; the pulse leaves the small mesh through its boundary and the
    // coupled node, and the exit tables account for every unit of mass.
    tracker.settings = { dryDepthM: defaults.dryDepthM };
    const wet = tracker.run();
    expect(wet.outputPath).toBe("/2d_complete_example.ptrace-2.h5");
    const b = wet.balance;
    expect(b.released).toBeCloseTo(2, 9);
    expect(
      b.active + b.stranded + b.exitedBoundary + b.exited1d + b.decayed + b.expired,
    ).toBeCloseTo(b.released, 6);
    expect(wet.boundaryExits.reduce((s, e) => s + e.mass, 0)).toBeCloseTo(b.exitedBoundary, 6);
    expect(wet.couplingExits.reduce((s, e) => s + e.mass, 0)).toBeCloseTo(b.exited1d, 6);
    expect(b.exitedBoundary + b.exited1d).toBeGreaterThan(0);
    using wetTrace = new ParticleTrace(mod, wet.outputPath);
    expect(wetTrace.boundaryExits()).toEqual(wet.boundaryExits);
    expect(wetTrace.couplingExits()).toEqual(wet.couplingExits);
    expect(wetTrace.balance()[frames - 1]).toEqual(b);
    wetTrace.close();

    // Refusals and cancellation leave no file behind.
    expect(() => new ParticleTrace(mod, RESULTS)).toThrow(BadParamError);
    expect(() => new ParticleTracker(mod, "/missing.h5")).toThrow(FileError);
    expect(() => new ParticleTrace(mod, "/missing.ptrace.h5")).toThrow(FileError);
    expect(() => tracker.run("/cancelled.h5", { progress: () => true })).toThrow(EngineError);
    expect(mod.FS.analyzePath("/cancelled.h5").exists).toBe(false);
    expect(tracker.runInfo).toBeNull();
    const boom = new Error("boom");
    expect(() =>
      tracker.run("/thrown.h5", {
        progress: () => {
          throw boom;
        },
      }),
    ).toThrow(boom);
    tracker.clearSources();
    expect(tracker.sources).toEqual([]);
    expect(() => tracker.run("/nosource.h5")).toThrow(BadParamError);
    tracker.clearTargets();
    expect(tracker.targets).toEqual([]);
    trace.close();
    expect(() => trace.info).toThrow(pkg.StaleObjectError);
    tracker.close();
    expect(() => tracker.info).toThrow(pkg.StaleObjectError);
  });
});
