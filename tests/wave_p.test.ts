/**
 * Wave P: History.journal, GeoPackage.queryText, the GPU device functions,
 * Solver's [PLUGINS] rows, requestCancel and setRunWriters against a
 * heap-backed mock: the structs they read, the arguments they pass, and that
 * every block they allocate is freed. tests/wasm/wave_p.test.ts runs them on the
 * real module.
 */
import { describe, expect, it } from "vitest";
import {
  BadParamError,
  ErrorCode,
  GeoPackage,
  GeoPackageError,
  History,
  LifecycleError,
  Solver,
  gpuActiveDevice,
  gpuDevice,
  gpuDevices,
  gpuSetDevice,
} from "../src/js/index.js";
import { heapMock, offsetOf } from "./heap_mock.js";

const LIST = 0x5150;
const GIB = 2 ** 30;
const BACKENDS = ["OMP", "CUDA", "HIP", "SYCL"];

function makeMock() {
  const calls: unknown[][] = [];
  const freed: number[] = [];
  const state = { device: -1, rc: 0, text: "six; seven" };
  const heap = heapMock((h) => {
    const known = (backend: string) => BACKENDS.includes(backend.toUpperCase());
    const put = (struct: string, p: number, field: string, text: string) =>
      h.put(p + offsetOf(struct as "SWMM_GpuDeviceInfo", field), text);
    return {
      swmm_gpkg_open: () => 9,
      swmm_gpkg_close: () => {},
      swmm_gpkg_last_error: () => "no row",
      swmm_gpkg_query_text: (_g: number, sql: string, buf: number, size: number) => {
        calls.push(["query", sql, buf === 0 ? 0 : size]);
        if (sql.includes("WHERE 0")) return -1;
        const bytes = new TextEncoder().encode(state.text).length;
        if (buf) h.put(buf, state.text);
        return bytes;
      },
      swmm_scn_journal: (_g: number, revision: string | null, out: number) => {
        calls.push(["journal", revision]);
        h.i32(out, LIST);
        return 0;
      },
      swmm_scn_journal_count: () => 2,
      swmm_scn_journal_get: (_l: number, i: number, p: number) => {
        const at = (f: string) => p + offsetOf("SWMM_ScnJournalEntry", f);
        h.i32(at("session_id"), h.text("s1"));
        h.i32(at("seq"), i + 1);
        h.i32(at("at"), h.text("2026-12-20T10:00:00Z"));
        h.i32(at("actor"), h.text("Ada"));
        h.i32(at("agent_session"), i ? h.text("mcp-1") : 0);
        h.i32(at("description"), h.text(`edit ${i}`));
        h.i32(at("object_refs"), i ? 0 : h.text('[{"kind":"node","id":"J1"}]'));
        h.i32(at("undone"), i);
        h.i32(at("revision_id"), i ? 0 : h.text("r1"));
        return 0;
      },
      swmm_scn_journal_free: (l: number) => freed.push(l),
      swmm_gpkg_control_actions: (_g: number, run: string, out: number) => {
        calls.push(["controlActions", run]);
        if (run === "nowhere") return -1;
        h.i32(out, LIST);
        return 0;
      },
      swmm_gpkg_control_action_count: () => 2,
      swmm_gpkg_control_action_get: (_l: number, i: number, p: number) => {
        const at = (f: string) => p + offsetOf("SWMM_GpkgControlAction", f);
        // A 64-bit seq: low word, then high word.
        h.i32(at("seq"), i + 1);
        h.i32(at("seq") + 4, i);
        h.f64(at("elapsed_seconds"), 30 * (i + 1));
        h.f64(at("date"), 46023.5);
        h.i32(at("link_id"), h.text(i ? "OR1" : "P1"));
        h.i32(at("source"), h.text(i ? "rule" : "api"));
        h.i32(at("rule_name"), i ? h.text("LATE") : 0);
        h.i32(at("kind"), h.text(i ? "numeric" : "target_setting"));
        h.f64(at("before"), i);
        h.f64(at("after"), 1 - i);
        return 0;
      },
      swmm_gpkg_control_actions_free: (l: number) => freed.push(l),
      swmm_gpkg_run_events: (_g: number, run: string, out: number) => {
        calls.push(["runEvents", run]);
        h.i32(out, LIST);
        return 0;
      },
      swmm_gpkg_run_event_count: () => 1,
      swmm_gpkg_run_event_get: (_l: number, _i: number, p: number) => {
        const at = (f: string) => p + offsetOf("SWMM_GpkgRunEvent", f);
        h.i32(at("seq"), 1);
        h.i32(at("seq") + 4, 0);
        h.f64(at("elapsed_seconds"), 80);
        h.f64(at("date"), 46023.5);
        h.i32(at("call"), h.text("swmm_control_add_rule"));
        h.i32(at("rule_name"), h.text("LATE"));
        h.i32(at("rule_text_before"), 0);
        h.i32(at("rule_text_after"), h.text("RULE LATE\nIF ..."));
        return 0;
      },
      swmm_gpkg_run_events_free: (l: number) => freed.push(l),
      swmm_gpu_set_device: (index: number) => {
        if (index < -1) return ErrorCode.BADPARAM;
        state.device = index;
        return 0;
      },
      swmm_gpu_get_device: (p: number) => {
        h.i32(p, state.device);
        return 0;
      },
      swmm_gpu_device_count: (backend: string, p: number) => {
        if (!known(backend)) return ErrorCode.BADPARAM;
        h.i32(p, backend.toUpperCase() === "CUDA" ? 2 : 0);
        return 0;
      },
      swmm_gpu_device_info: (backend: string, i: number, p: number) => {
        calls.push(["device", backend, i]);
        const s = "SWMM_GpuDeviceInfo";
        const mem = p + offsetOf(s, "mem_bytes");
        h.i32(p + offsetOf(s, "usable"), i === 0 ? 1 : 0);
        put(s, p, "name", `GPU ${i}`);
        h.i32(mem, 0); // 24 GiB: low word 0, high word 6
        h.i32(mem + 4, 6);
        put(s, p, "compute", "8.9");
        put(s, p, "pci_bus_id", `0000:6${i}:00.0`);
        put(s, p, "reason", i === 0 ? "" : "in use by another process");
        return 0;
      },
      swmm_gpu_active_device: (backend: string, p: number) => {
        if (!known(backend)) return ErrorCode.BADPARAM;
        h.i32(p, backend.toUpperCase() === "CUDA" ? 1 : -1);
        return 0;
      },
      swmm_plugins_count: (_e: number, p: number) => {
        h.i32(p, 1);
        return 0;
      },
      swmm_plugin_get: (_e: number, i: number, p: number, _pl: number, a: number) => {
        if (i !== 0) return ErrorCode.BADINDEX;
        h.put(p, "my_plugin");
        h.put(a, "--level 2");
        return 0;
      },
      swmm_plugin_set: (_e: number, path: string, args: string) => {
        calls.push(["set", path, args]);
        return 0;
      },
      swmm_plugin_remove: (_e: number, path: string) => {
        calls.push(["remove", path]);
        return 0;
      },
      swmm_engine_request_cancel: (e: number) => {
        calls.push(["cancel", e]);
        return 0;
      },
      swmm_engine_set_run_writers: (_e: number, ...args: string[]) => {
        calls.push(["writers", ...args]);
        return state.rc;
      },
      swmm_get_last_error_msg: () => "the run has started",
    };
  });
  return { heap, calls, freed, state };
}

describe("History.journal", () => {
  it("reads each entry, null for NULL text and a boolean undone, and frees the list", () => {
    const m = makeMock();
    const history = new History(new GeoPackage(m.heap.mod, "/p.gpkg"));
    expect(history.journal()).toEqual([
      {
        sessionId: "s1",
        seq: 1,
        at: "2026-12-20T10:00:00Z",
        actor: "Ada",
        agentSession: null,
        description: "edit 0",
        objectRefs: '[{"kind":"node","id":"J1"}]',
        undone: false,
        revisionId: "r1",
      },
      {
        sessionId: "s1",
        seq: 2,
        at: "2026-12-20T10:00:00Z",
        actor: "Ada",
        agentSession: "mcp-1",
        description: "edit 1",
        objectRefs: null,
        undone: true,
        revisionId: null,
      },
    ]);
    history.journal("r1");
    expect(m.calls).toEqual([
      ["journal", null],
      ["journal", "r1"],
    ]);
    expect(m.freed).toEqual([LIST, LIST]);
    expect(m.heap.live.size).toBe(0);
  });
});

describe("GeoPackage.controlActions and runEvents", () => {
  it("reads each row, a 64-bit seq included, and frees the lists", () => {
    const m = makeMock();
    using gpkg = new GeoPackage(m.heap.mod, "/p.gpkg");
    expect(gpkg.controlActions("run-1")).toEqual([
      {
        seq: 1,
        elapsedSeconds: 30,
        date: 46023.5,
        linkId: "P1",
        source: "api",
        ruleName: null,
        kind: "target_setting",
        before: 0,
        after: 1,
      },
      {
        seq: 2 ** 32 + 2,
        elapsedSeconds: 60,
        date: 46023.5,
        linkId: "OR1",
        source: "rule",
        ruleName: "LATE",
        kind: "numeric",
        before: 1,
        after: 0,
      },
    ]);
    expect(gpkg.runEvents("run-1")).toEqual([
      {
        seq: 1,
        elapsedSeconds: 80,
        date: 46023.5,
        call: "swmm_control_add_rule",
        ruleName: "LATE",
        ruleTextBefore: null,
        ruleTextAfter: "RULE LATE\nIF ...",
      },
    ]);
    expect(() => gpkg.controlActions("nowhere")).toThrow(GeoPackageError);
    expect(m.calls).toEqual([
      ["controlActions", "run-1"],
      ["runEvents", "run-1"],
      ["controlActions", "nowhere"],
    ]);
    expect(m.freed).toEqual([LIST, LIST]);
    expect(m.heap.live.size).toBe(0);
  });
});

describe("GeoPackage.queryText", () => {
  it("asks for the length, then reads that many bytes", () => {
    const m = makeMock();
    const gpkg = new GeoPackage(m.heap.mod, "/p.gpkg");
    m.state.text = "Zürich";
    expect(gpkg.queryText("SELECT name")).toBe("Zürich");
    expect(m.calls).toEqual([
      ["query", "SELECT name", 0],
      ["query", "SELECT name", 8],
    ]);
    expect(m.heap.live.size).toBe(0);
  });

  it("throws GeoPackageError with the database's message when there is no row", () => {
    const m = makeMock();
    const gpkg = new GeoPackage(m.heap.mod, "/p.gpkg");
    expect(() => gpkg.queryText("SELECT 1 WHERE 0")).toThrow(GeoPackageError);
    expect(() => gpkg.queryText("SELECT 1 WHERE 0")).toThrow(/no row/);
    expect(m.heap.live.size).toBe(0);
  });
});

describe("GPU devices", () => {
  it("reads each device's record, 64-bit memory included", () => {
    const m = makeMock();
    expect(gpuDevices(m.heap.mod, "cuda")).toEqual([
      {
        index: 0,
        usable: true,
        name: "GPU 0",
        memBytes: 24 * GIB,
        compute: "8.9",
        pciBusId: "0000:60:00.0",
        reason: "",
      },
      {
        index: 1,
        usable: false,
        name: "GPU 1",
        memBytes: 24 * GIB,
        compute: "8.9",
        pciBusId: "0000:61:00.0",
        reason: "in use by another process",
      },
    ]);
    expect(m.calls).toEqual([
      ["device", "cuda", 0],
      ["device", "cuda", 1],
    ]);
    expect(gpuDevices(m.heap.mod, "OMP")).toEqual([]);
    expect(() => gpuDevices(m.heap.mod, "CPU")).toThrow(BadParamError);
    expect(m.heap.live.size).toBe(0);
  });

  it("sets, reads and reports the device index", () => {
    const m = makeMock();
    expect(gpuDevice(m.heap.mod)).toBe(-1);
    gpuSetDevice(m.heap.mod, 2);
    expect(gpuDevice(m.heap.mod)).toBe(2);
    expect(() => gpuSetDevice(m.heap.mod, -2)).toThrow(BadParamError);
    expect(gpuDevice(m.heap.mod)).toBe(2);
    expect(gpuActiveDevice(m.heap.mod, "CUDA")).toBe(1);
    expect(gpuActiveDevice(m.heap.mod, "HIP")).toBe(-1);
    expect(() => gpuActiveDevice(m.heap.mod, "METAL")).toThrow(BadParamError);
    expect(m.heap.live.size).toBe(0);
  });
});

describe("Solver: [PLUGINS] rows, cancel and run writers", () => {
  it("passes [PLUGINS] rows through to the engine", () => {
    const m = makeMock();
    const solver = new Solver(m.heap.mod);
    expect(solver.pluginsCount()).toBe(1);
    expect(solver.pluginGet(0)).toEqual({ path: "my_plugin", args: "--level 2" });
    expect(() => solver.pluginGet(1)).toThrow();
    solver.pluginSet("my_plugin");
    solver.pluginSet("other", "-v");
    solver.pluginRemove("other");
    expect(m.calls).toEqual([
      ["set", "my_plugin", ""],
      ["set", "other", "-v"],
      ["remove", "other"],
    ]);
    expect(m.heap.live.size).toBe(0);
  });

  it("asks the engine to cancel", () => {
    const m = makeMock();
    const solver = new Solver(m.heap.mod);
    solver.requestCancel();
    expect(m.calls).toEqual([["cancel", solver.handle]]);
  });

  it("passes empty text for a writer or path left out, and throws the engine's refusal", () => {
    const m = makeMock();
    const solver = new Solver(m.heap.mod);
    solver.setRunWriters("org.example.gpkg");
    solver.setRunWriters("org.example.gpkg", "org.example.report", "runs.gpkg");
    expect(m.calls).toEqual([
      ["writers", "org.example.gpkg", "", ""],
      ["writers", "org.example.gpkg", "org.example.report", "runs.gpkg"],
    ]);
    m.state.rc = ErrorCode.LIFECYCLE;
    expect(() => solver.setRunWriters("org.example.gpkg")).toThrow(LifecycleError);
    expect(() => solver.setRunWriters("org.example.gpkg")).toThrow(/the run has started/);
  });
});
