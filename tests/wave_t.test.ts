/**
 * Wave T: curve vertices, series quantity, storage footprints, the flow-units
 * change, the run actor and error locations against a heap-backed mock.
 * tests/wasm/wave_t.test.ts runs them on the real module.
 */
import { describe, expect, it } from "vitest";
import {
  BadParamError,
  ErrorCode,
  FlowUnits,
  ModelEditor,
  SeriesQuantity,
  Solver,
  StaleObjectError,
} from "../src/js/index.js";
import { heapMock, offsetOf } from "./heap_mock.js";

const ROWS = [
  [0, 0, 0],
  [3, 0, 0.25],
  [3, 2, -0.25],
];

type Detail = [kind: number, count: number, subject: string, before: string, after: string];

function makeMock(
  o: { units?: number; blocked?: number; details?: Detail[]; footprint?: number[][] } = {},
) {
  const calls: unknown[][] = [];
  const state = { tableId: "PC", rc: 0 };
  const details = o.details ?? [];
  const footprint = o.footprint ?? [];
  const heap = heapMock((h) => ({
    swmm_table_count: () => 3,
    swmm_table_index: () => 2,
    swmm_table_id: () => state.tableId,
    swmm_table_get_type: (_e: number, _i: number, p: number) => {
      h.i32(p, 13);
      return 0;
    },
    swmm_table_get_point_count: (_e: number, _i: number, p: number) => {
      h.i32(p, ROWS.length);
      return 0;
    },
    swmm_curve_get_vertex: (_e: number, _i: number, at: number, ...out: number[]) => {
      out.forEach((p, k) => h.f64(p, ROWS[at][k]));
      return 0;
    },
    swmm_curve_add_vertex: (_e: number, ...rest: number[]) => {
      calls.push(["add", ...rest]);
      return rest[3] > 1 ? ErrorCode.BADPARAM : 0;
    },
    swmm_curve_set_vertices: (
      _e: number,
      i: number,
      x: number,
      y: number,
      b: number,
      n: number,
    ) => {
      calls.push(["set", i, h.doubles(x, n), h.doubles(y, n), b ? h.doubles(b, n) : null]);
      return 0;
    },
    swmm_timeseries_get_quantity: (_e: number, _i: number, p: number) => {
      h.i32(p, -1);
      return 0;
    },
    swmm_node_index: () => 4,
    swmm_spatial_get_storage_polygon_count: (_e: number, i: number, p: number) => {
      expect(i).toBe(4);
      h.i32(p, footprint.length);
      return 0;
    },
    swmm_spatial_get_storage_polygon: (_e: number, _i: number, x: number, y: number) => {
      calls.push(["read"]);
      footprint.forEach(([a, b], k) => {
        h.f64(x + 8 * k, a);
        h.f64(y + 8 * k, b);
      });
      return 0;
    },
    swmm_spatial_set_storage_polygon: (_e: number, i: number, x: number, y: number, n: number) => {
      calls.push(["footprint", i, h.doubles(x, n), h.doubles(y, n)]);
      return 0;
    },
    swmm_model_change_flow_units: (
      _e: number,
      units: number,
      mode: number,
      dry: number,
      p: number,
    ) => {
      calls.push(["units", units, mode, dry]);
      const at = (f: string) => p + offsetOf("SWMM_UnitsChangeSummary", f);
      h.i32(at("blocked"), o.blocked ?? 0);
      h.i32(at("values_changed"), 12);
      h.i32(at("sections_changed"), 1);
      h.i32(at("reloaded"), mode ? 0 : 1);
      return o.units ?? 0;
    },
    swmm_model_units_change_detail_count: () => details.length,
    swmm_model_units_change_detail: (
      _e: number,
      i: number,
      kind: number,
      count: number,
      ...buffers: number[]
    ) => {
      const [k, n, ...texts] = details[i];
      const cap = buffers[1];
      calls.push(["detail", i, cap]);
      if (texts.some((t) => t.length + 1 > cap)) return ErrorCode.BUFSIZE;
      h.i32(kind, k);
      h.i32(count, n);
      texts.forEach((t, j) => h.put(buffers[2 * j], t));
      return 0;
    },
    swmm_engine_set_run_actor: (_e: number, ...who: string[]) => {
      calls.push(["actor", ...who]);
      return state.rc;
    },
    swmm_get_last_error_msg: () => "the run has started",
    swmm_get_error_count: () => 2,
    swmm_get_error_at: (_e: number, i: number) => `error ${i}`,
    swmm_get_error_location_at: (_e: number, i: number, line: number) => {
      if (i === 0) h.i32(line, 14);
      return i === 0 ? "SUBCATCHMENTS" : "";
    },
  }));
  return { heap, calls, state, solver: new Solver(heap.mod) };
}

describe("Curve vertices", () => {
  it("reads and appends [x, y, bulge] rows", () => {
    const m = makeMock();
    const curve = m.solver.tables.asCurve("PC");
    expect(curve.vertices).toEqual(ROWS);
    curve.addVertex(1, 2);
    curve.addVertex(3, 4, 0.5);
    expect(m.calls).toEqual([
      ["add", 2, 1, 2, 0],
      ["add", 2, 3, 4, 0.5],
    ]);
    expect(() => curve.addVertex(0, 0, 1.5)).toThrow(BadParamError);
    expect(m.heap.live.size).toBe(0);
  });

  it("replaces the chain from rows of one width, without bulges as NULL", () => {
    const m = makeMock();
    const curve = m.solver.tables.asCurve("PC");
    curve.setVertices(ROWS as [number, number, number][]);
    curve.setVertices([
      [0, 0],
      [1, 2],
    ]);
    curve.setVertices([]);
    expect(m.calls).toEqual([
      ["set", 2, [0, 3, 3], [0, 0, 2], [0, 0.25, -0.25]],
      ["set", 2, [0, 1], [0, 2], null],
      ["set", 2, [], [], null],
    ]);
    const bad = (rows: number[][]) => () => curve.setVertices(rows as [number, number][]);
    expect(
      bad([
        [0, 0],
        [1, 1, 0.5],
      ]),
    ).toThrow(RangeError);
    expect(bad([[0, 0, 0, 0]])).toThrow(RangeError);
    m.state.tableId = "OTHER"; // the index names another table now
    expect(bad([[0, 0]])).toThrow(StaleObjectError);
    expect(m.calls.length).toBe(3);
    expect(m.heap.live.size).toBe(0);
  });

  it("reads a series' quantity", () => {
    const { solver } = makeMock();
    expect(solver.tables.asTimeseries(0).quantity).toBe(SeriesQuantity.MIXED);
  });
});

describe("Spatial storage footprint", () => {
  it("passes columns both ways and reads nothing for a node without one", () => {
    const m = makeMock({
      footprint: [
        [0, 1],
        [2, 3],
      ],
    });
    const { spatial } = m.solver;
    expect(spatial.storagePolygon("S1")).toEqual({
      shape: [2, 2],
      data: Float64Array.from([0, 1, 2, 3]),
    });
    spatial.setStoragePolygon("S1", [
      [5, 6],
      [7, 8],
    ]);
    spatial.setStoragePolygon("S1", []);
    expect(m.calls).toEqual([["read"], ["footprint", 4, [5, 7], [6, 8]], ["footprint", 4, [], []]]);
    const empty = makeMock();
    expect(empty.solver.spatial.storagePolygon("S1").shape).toEqual([0, 2]);
    expect(empty.calls).toEqual([]);
    expect(m.heap.live.size).toBe(0);
  });
});

describe("ModelEditor.changeFlowUnits", () => {
  it("passes the mode and sorts the detail rows by kind", () => {
    const m = makeMock({
      details: [
        [0, 7, "JUNCTIONS", "", ""],
        [1, 0, "R1", "DEPTH > 2", "DEPTH > 0.6096"],
        [2, 0, "TS9", "TIMESERIES", "unused"],
      ],
    });
    const editor = new ModelEditor(m.solver);
    const change = editor.changeFlowUnits(FlowUnits.CMS);
    expect(change).toEqual({
      status: 0,
      blocked: false,
      valuesChanged: 12,
      sectionsChanged: 1,
      rulesChanged: 0,
      reviewItems: 0,
      reloaded: false,
      sections: [["JUNCTIONS", 7]],
      rules: [["R1", "DEPTH > 2", "DEPTH > 0.6096"]],
      reviews: [["TS9", "TIMESERIES", "unused"]],
    });
    expect(editor.changeFlowUnits(FlowUnits.LPS, { convert: false }).reloaded).toBe(true);
    editor.changeFlowUnits(FlowUnits.CMS, { dryRun: true });
    expect(m.calls.filter((c) => c[0] === "units")).toEqual([
      ["units", FlowUnits.CMS, 1, 0],
      ["units", FlowUnits.LPS, 0, 0],
      ["units", FlowUnits.CMS, 1, 1],
    ]);
    expect(m.heap.live.size).toBe(0);
  });

  it("makes element views stale unless it is a dry run", () => {
    const m = makeMock();
    const before = m.solver.generation;
    const editor = new ModelEditor(m.solver);
    editor.changeFlowUnits(FlowUnits.CMS, { dryRun: true });
    expect(m.solver.generation).toBe(before);
    editor.changeFlowUnits(FlowUnits.CMS);
    expect(m.solver.generation).toBe(before + 1);
  });

  it("reads a long rule again in a larger buffer", () => {
    const long = "IF ".repeat(3000);
    const m = makeMock({ details: [[1, 0, "R1", long, "after"]] });
    const change = new ModelEditor(m.solver).changeFlowUnits(FlowUnits.CMS);
    expect(change.rules).toEqual([["R1", long, "after"]]);
    expect(m.calls.slice(1)).toEqual([
      ["detail", 0, 4096],
      ["detail", 0, 16384],
    ]);
    expect(m.heap.live.size).toBe(0);
  });

  it("refuses an unknown units code before the engine is called", () => {
    // Rows of an earlier change would make the refusal look like a blocked change.
    const m = makeMock({ details: [[0, 7, "JUNCTIONS", "", ""]] });
    expect(() => new ModelEditor(m.solver).changeFlowUnits(99 as FlowUnits)).toThrow(BadParamError);
    expect(m.calls).toEqual([]);
  });

  it("returns a refused change and throws for any other failure", () => {
    const change = (o: Parameters<typeof makeMock>[0]) =>
      new ModelEditor(makeMock(o).solver).changeFlowUnits(FlowUnits.CMS);
    const { BADPARAM, LIFECYCLE } = ErrorCode;
    expect(change({ units: BADPARAM, blocked: 1 })).toMatchObject({
      status: BADPARAM,
      blocked: true,
    });
    const kept = change({ units: BADPARAM, details: [[2, 0, "KEEP", "", "not from a file"]] });
    expect(kept.reviews).toEqual([["KEEP", "", "not from a file"]]);
    expect(() => change({ units: BADPARAM })).toThrow(BadParamError);
    expect(() => change({ units: LIFECYCLE, blocked: 1 })).toThrow(/lifecycle/);
  });
});

describe("Solver", () => {
  it("names the run's actor and passes on the engine's refusal", () => {
    const m = makeMock();
    m.solver.setRunActor("Bea", "s9", "app 1");
    m.solver.setRunActor("");
    expect(m.calls).toEqual([
      ["actor", "Bea", "s9", "app 1"],
      ["actor", "", "", ""],
    ]);
    m.state.rc = ErrorCode.LIFECYCLE;
    expect(() => m.solver.setRunActor("Bea")).toThrow("the run has started");
  });

  it("gives each open error its section and line, 0 when it has no row", () => {
    const { solver } = makeMock();
    expect(solver.openErrors).toEqual(["error 0", "error 1"]);
    expect(solver.openErrorLocations).toEqual([
      { message: "error 0", section: "SUBCATCHMENTS", line: 14 },
      { message: "error 1", section: "", line: 0 },
    ]);
  });
});
