/**
 * Wave S: `History`, `inspectPatch` and `applyPatchToInp` against a heap-backed
 * mock — the C structs they build and read, the error reasons, and that every
 * allocation and list handle is released. tests/wasm/wave_s.test.ts runs the
 * same classes on the real module.
 */
import { describe, expect, it } from "vitest";
import {
  EngineError,
  ErrorCode,
  GeoPackage,
  GeoPackageError,
  History,
  HistoryError,
  StaleObjectError,
  applyPatchToInp,
  inspectPatch,
} from "../src/js/index.js";
import { heapMock, offsetOf } from "./heap_mock.js";

const GPKG = 11;
const LIST = 21;
const REPORT = 31;

function makeMock(lastError = "") {
  const calls: unknown[][] = [];
  const freed: number[] = [];
  let status = 0;
  let patch = "SWMMPATCH 1\n";
  const actorOf = (p: number) =>
    p
      ? (["author", "agent_session", "app"] as const).map((f) =>
          heap.textAt(p + offsetOf("SWMM_ScnActor", f)),
        )
      : null;
  const heap = heapMock((h) => {
    const revision = (id: string) => (buf: number, size: number) => {
      expect(size).toBe(65);
      h.put(buf, id);
      return status;
    };
    const optionsOf = (p: number) => {
      const at = (f: string) => p + offsetOf("SWMM_ScnApplyOptions", f);
      const n = h.getI32(at("resolution_count"));
      const items = h.getI32(at("resolutions"));
      return {
        mode: h.getI32(at("mode")),
        reverse: h.getI32(at("reverse")),
        idMap: h.textAt(at("id_map_path")),
        commit: h.getI32(at("commit")),
        message: h.textAt(at("message")),
        who: actorOf(h.getI32(at("who"))),
        resolutions: Array.from({ length: n }, (_, i) => [
          h.getI32(items + 12 * i),
          h.getI32(items + 12 * i + 4),
          h.textAt(items + 12 * i + 8),
        ]),
      };
    };
    const apply =
      (name: string) =>
      (...args: (number | string)[]) => {
        const out = args.pop() as number;
        calls.push([name, ...args.slice(0, -1), optionsOf(args[args.length - 1] as number)]);
        h.i32(out, REPORT);
        return status;
      };
    const applyInp = apply("applyInp");
    return {
      swmm_gpkg_open: () => GPKG,
      swmm_gpkg_close: () => {},
      swmm_gpkg_last_error: () => lastError,
      swmm_scn_enable: () => status,
      swmm_scn_commit: (_g: number, message: string, who: number, buf: number, size: number) => {
        calls.push(["commit", message, actorOf(who)]);
        return revision("c".repeat(64))(buf, size);
      },
      swmm_scn_run_revision: (_g: number, _id: string, buf: number, size: number) =>
        revision("")(buf, size),
      swmm_scn_switch: (_g: number, ref: string, onDirty: number) => {
        calls.push(["switch", ref, onDirty]);
        return status;
      },
      swmm_scn_switch_as: (_g: number, ref: string, onDirty: number, who: number) => {
        calls.push(["switchAs", ref, onDirty, actorOf(who)]);
        return status;
      },
      swmm_scn_refs: (_g: number, out: number) => {
        h.i32(out, LIST);
        return status;
      },
      swmm_scn_refs_count: () => 1,
      swmm_scn_refs_get: (_l: number, _i: number, p: number) => {
        const at = (f: string) => p + offsetOf("SWMM_ScnRef", f);
        h.i32(at("name"), h.text("Baseline"));
        h.i32(at("kind"), h.text("scenario"));
        h.i32(at("revision_id"), h.text("r1"));
        h.i32(at("created_at"), h.text("2026-12-19T00:00:00Z"));
        h.i32(at("updated_at"), h.text(""));
        return 0;
      },
      swmm_scn_refs_free: (l: number) => freed.push(l),
      swmm_scn_compare: (_g: number, from: string, to: string, out: number) => {
        calls.push(["compare", from, to]);
        h.i32(out, LIST);
        return status;
      },
      swmm_scn_changes_count: () => 2,
      swmm_scn_changes_get: (_l: number, i: number, p: number) => {
        const at = (f: string) => p + offsetOf("SWMM_ScnChange", f);
        h.i32(at("object_id"), h.text(`N${i}`));
        h.i32(at("has_extent"), i);
        h.i32(at("display_units"), i);
        ["min_x", "min_y", "max_x", "max_y"].forEach((f, k) => h.f64(at(f), k + 0.5));
        return 0;
      },
      swmm_scn_changes_free: (l: number) => freed.push(l),
      swmm_scn_patch_text: (
        _g: number,
        from: string,
        to: string,
        filter: number,
        buf: number,
        size: number,
      ) => {
        const at = (f: string) => filter + offsetOf("SWMM_ScnPatchFilter", f);
        const ids = h.getI32(at("ids"));
        calls.push([
          "patchText",
          from,
          to,
          size,
          {
            kinds: h.textAt(at("kinds")),
            ids: Array.from({ length: h.getI32(at("id_count")) }, (_, i) => h.textAt(ids + 4 * i)),
            title: h.textAt(at("title")),
            who: actorOf(h.getI32(at("who"))),
          },
        ]);
        h.put(buf, patch.slice(0, size - 1));
        return patch.length;
      },
      swmm_scn_patch_inspect: (_path: string, p: number) => {
        h.put(p + offsetOf("SWMM_ScnPatchInfo", "patch_id"), "abc");
        h.i32(p + offsetOf("SWMM_ScnPatchInfo", "verified"), 1);
        h.i32(p + offsetOf("SWMM_ScnPatchInfo", "changes"), 3);
        h.put(p + offsetOf("SWMM_ScnPatchInfo", "error"), status ? "line 2: bad" : "");
        return status;
      },
      swmm_scn_patch_check: apply("check"),
      swmm_scn_patch_apply: apply("apply"),
      swmm_scn_patch_apply_inp: (
        inp: string,
        path: string,
        out: string,
        options: number,
        report: number,
      ) => applyInp(inp, path, out, options, report),
      swmm_scn_apply_summary: (_r: number, p: number) => {
        const at = (f: string) => p + offsetOf("SWMM_ScnApplySummary", f);
        h.i32(at("conflicts"), 1);
        h.i32(at("warning_count"), 2);
        h.i32(at("refused"), status ? h.text("conflict") : 0);
        h.i32(at("error"), status ? h.text("no such model") : 0);
        return 0;
      },
      swmm_scn_apply_count: () => 1,
      swmm_scn_apply_get: (_r: number, i: number, p: number) => {
        h.i32(p + offsetOf("SWMM_ScnApplyChange", "block"), i + 1);
        h.i32(p + offsetOf("SWMM_ScnApplyChange", "expected"), h.text("NO"));
        return 0;
      },
      swmm_scn_apply_message: (_r: number, which: number, i: number) => `${which}:${i}`,
      swmm_scn_apply_free: (r: number) => freed.push(r),
    };
  });
  const gpkg = new GeoPackage(heap.mod, "/p.gpkg");
  return {
    heap,
    calls,
    freed,
    gpkg,
    history: new History(gpkg),
    fail: (rc: number) => (status = rc),
    setPatch: (text: string) => (patch = text),
  };
}

/** The HistoryError `call` throws. */
function caught(call: () => unknown): HistoryError {
  try {
    call();
  } catch (e) {
    expect(e).toBeInstanceOf(HistoryError);
    return e as HistoryError;
  }
  throw new Error("nothing was thrown");
}

describe("HistoryError", () => {
  it("is a GeoPackageError carrying a one-word reason", () => {
    const e = new HistoryError("dirty", "Switch to A failed");
    expect(e).toBeInstanceOf(GeoPackageError);
    expect(e).toBeInstanceOf(EngineError);
    expect([e.name, e.code, e.reason, e.message]).toEqual([
      "HistoryError",
      ErrorCode.IO,
      "dirty",
      "Switch to A failed",
    ]);
  });

  it("names each failure code and appends the library's message", () => {
    const m = makeMock("no such thing");
    const reasons = [-1, -2, -3, -4, -5, -6, -7, -8, -9, -10, -99].map((rc) => {
      m.fail(rc);
      return caught(() => m.history.enable()).reason;
    });
    expect(reasons).toEqual([
      "error",
      "not_found",
      "ambiguous",
      "dirty",
      "no_working_copy",
      "exists",
      "invalid",
      "corrupt",
      "conflict",
      "model",
      "error",
    ]);
    expect(caught(() => m.history.enable()).message).toBe("Enabling history failed: no such thing");
    const quiet = makeMock();
    quiet.fail(-1);
    expect(caught(() => quiet.history.enable()).message).toBe("Enabling history failed");
  });
});

describe("History", () => {
  it("passes the actor struct, with NULL for what is left out", () => {
    const m = makeMock();
    expect(m.history.commit(null, "Ada", { app: "t 1" })).toBe("c".repeat(64));
    expect(m.calls).toEqual([["commit", null, ["Ada", null, "t 1"]]]);
    m.fail(1); // nothing to commit: the ID of the current revision, not an error
    expect(m.history.commit("x", "Ada")).toBe("c".repeat(64));
    expect(m.history.runRevision("run")).toBeNull();
    expect(m.heap.live.size).toBe(0);
  });

  it("maps onDirty and refuses another word before the C call", () => {
    const m = makeMock();
    m.history.switch("A");
    m.history.switch("A", "park");
    m.history.switch("A", "discard");
    expect(m.calls).toEqual([
      ["switch", "A", 0],
      ["switch", "A", 1],
      ["switch", "A", 2],
    ]);
    expect(() => m.history.switch("A", "stash" as "park")).toThrow(RangeError);
    expect(m.calls.length).toBe(3);
  });

  it("names the author of parked changes only when given one or an actor", () => {
    const m = makeMock();
    m.history.switch("A", "park", null, {});
    m.history.switch("A", "park", "Ada", { agentSession: "s1" });
    m.history.switch("A", "refuse", null, { app: "t 1" });
    expect(m.calls).toEqual([
      ["switch", "A", 1],
      ["switchAs", "A", 1, ["Ada", "s1", null]],
      ["switchAs", "A", 0, [null, null, "t 1"]],
    ]);
    expect(() => m.history.switch("A", "stash" as "park", "Ada")).toThrow(RangeError);
    expect(m.calls.length).toBe(3);
    expect(m.heap.live.size).toBe(0);
  });

  it("reads rows as records, null for NULL text and an empty string for empty text", () => {
    const m = makeMock();
    expect(m.history.refs()).toEqual([
      {
        name: "Baseline",
        kind: "scenario",
        revisionId: "r1",
        description: null,
        createdAt: "2026-12-19T00:00:00Z",
        updatedAt: "",
      },
    ]);
    const [a, b] = m.history.compare();
    expect([a.objectId, a.extent, a.displayUnits]).toEqual(["N0", null, false]);
    expect([b.objectId, b.extent, b.displayUnits]).toEqual(["N1", [0.5, 1.5, 2.5, 3.5], true]);
    expect(m.calls).toEqual([["compare", null, null]]);
    expect(m.freed).toEqual([LIST, LIST]);
    m.fail(-2);
    expect(caught(() => m.history.compare("a", "b")).reason).toBe("not_found");
    expect(m.heap.live.size).toBe(0);
  });

  it("passes the patch filter and calls again when the text did not fit", () => {
    const m = makeMock();
    const long = "SWMMPATCH 1\n" + "x".repeat(70_000);
    m.setPatch(long);
    const options = { kinds: ["node", "link"], ids: ["J1", "Ü2"], title: "T", author: "Ada" };
    expect(m.history.patchText("a", null, options)).toBe(long);
    const filter = { kinds: "node,link", ids: ["J1", "Ü2"], title: "T", who: ["Ada", null, null] };
    expect(m.calls).toEqual([
      ["patchText", "a", null, 64 * 1024, filter],
      ["patchText", "a", null, long.length + 1, filter],
    ]);
    m.setPatch("short");
    expect(m.history.patchText(null, null, { agentSession: "s" })).toBe("short");
    expect(m.calls[2][4]).toEqual({ kinds: null, ids: [], title: null, who: null });
    expect(m.heap.live.size).toBe(0);
  });

  it("passes the apply options and the answers to conflicts", () => {
    const m = makeMock();
    m.history.applyPatch("/a.patch", {
      mode: "interactive",
      reverse: true,
      idMap: "/ids.csv",
      commit: true,
      message: "M",
      author: "Ben",
      agentSession: "s",
      resolutions: { 0: "keep", 4: ["value", "YES"] },
    });
    m.history.checkPatch("/a.patch", { mode: "force", resolutions: new Map([[2, "take"]]) });
    expect(m.calls).toEqual([
      [
        "apply",
        GPKG,
        "/a.patch",
        {
          mode: 1,
          reverse: 1,
          idMap: "/ids.csv",
          commit: 1,
          message: "M",
          who: ["Ben", "s", null],
          resolutions: [
            [0, 0, null],
            [4, 2, "YES"],
          ],
        },
      ],
      [
        "check",
        GPKG,
        "/a.patch",
        {
          mode: 3,
          reverse: 0,
          idMap: null,
          commit: 0,
          message: null,
          who: null,
          resolutions: [[2, 1, null]],
        },
      ],
    ]);
    const bad = { mode: "interactive", resolutions: { 0: "merge" } } as unknown as object;
    expect(() => m.history.applyPatch("/a.patch", bad)).toThrow(/resolution for change 0/);
    expect(() => m.history.applyPatch("/a.patch", { mode: "lax" as "force" })).toThrow(RangeError);
    expect(m.calls.length).toBe(2);
    expect(m.freed).toEqual([REPORT, REPORT]);
    expect(m.heap.live.size).toBe(0);
  });

  it("returns the report of a refused apply and throws for a failed one", () => {
    const m = makeMock();
    m.fail(-9);
    const report = m.history.applyPatch("/a.patch");
    expect(report).toMatchObject({
      patchId: null,
      conflicts: 1,
      applied: false,
      refused: "conflict",
      warnings: ["0:0", "0:1"],
      modelErrors: [],
      modelWarnings: [],
    });
    expect(report.changes[0]).toMatchObject({ block: 1, expected: "NO", key: null, extent: null });
    m.fail(-7);
    expect(caught(() => m.history.applyPatch("/a.patch")).reason).toBe("invalid");
    expect(m.freed).toEqual([REPORT, REPORT]);
    expect(m.heap.live.size).toBe(0);
  });

  it("refuses a closed project", () => {
    const m = makeMock();
    m.gpkg.close();
    expect(() => m.history.status()).toThrow(StaleObjectError);
    expect(m.heap.live.size).toBe(0);
  });
});

describe("patch functions without a project", () => {
  it("inspectPatch reads the header or throws its message", () => {
    const m = makeMock();
    const info = inspectPatch(m.heap.mod, "/a.patch");
    expect(info).toMatchObject({ patchId: "abc", verified: true, changes: 3, title: "" });
    expect("error" in info).toBe(false);
    m.fail(-7);
    const e = caught(() => inspectPatch(m.heap.mod, "/a.patch"));
    expect([e.reason, e.message]).toEqual(["invalid", "line 2: bad"]);
  });

  it("applyPatchToInp writes over the input by default and reports the failure", () => {
    const m = makeMock();
    applyPatchToInp(m.heap.mod, "/m.inp", "/a.patch");
    applyPatchToInp(m.heap.mod, "/m.inp", "/a.patch", "/out.inp", { reverse: true });
    expect(m.calls.map((c) => c.slice(0, 4))).toEqual([
      ["applyInp", "/m.inp", "/a.patch", "/m.inp"],
      ["applyInp", "/m.inp", "/a.patch", "/out.inp"],
    ]);
    m.fail(-10);
    expect(applyPatchToInp(m.heap.mod, "/m.inp", "/a.patch").refused).toBe("conflict");
    m.fail(-7);
    const e = caught(() => applyPatchToInp(m.heap.mod, "/m.inp", "/a.patch"));
    expect([e.reason, e.message]).toEqual(["invalid", "no such model"]);
    expect(m.heap.live.size).toBe(0);
  });
});
