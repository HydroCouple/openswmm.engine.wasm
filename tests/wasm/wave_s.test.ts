/**
 * Real module, wave S: History, HistoryError, inspectPatch and applyPatchToInp
 * on a project saved from tests/fixtures/smoke.inp.
 *
 * The working copy is edited the way an application does it: the model is
 * changed in a Solver and written back to the project with writeGeopackage.
 * The project, the patches and the exported models are copied to
 * tests/_work/wasm/s/ for review.
 */
import { describe, it, expect } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { built, fixtures, load, root, title, work } from "./load.js";

const deck = () => readFileSync(resolve(fixtures, "smoke.inp"), "utf8");
const out = resolve(work, "s");
const ADA = "Ada Modeler";

// Written by an engine from before history.
const PRE_PROVENANCE = resolve(
  root,
  "extern/openswmm.engine/tests/unit/engine/data/provenance/pre_provenance.gpkg",
);

/** A project of the smoke model with one committed revision, and a way to edit it. */
async function project() {
  const { mod, pkg } = await load();
  const solver = new pkg.Solver(mod);
  solver.writeFile("/smoke.inp", deck());
  solver.open("/smoke.inp", "/smoke.rpt", "/smoke.out");
  solver.writeGeopackage("/project.gpkg");
  let gpkg = new pkg.GeoPackage(mod, "/project.gpkg");
  let history = new pkg.History(gpkg);
  return {
    mod,
    pkg,
    solver,
    get gpkg() {
      return gpkg;
    },
    get history() {
      return history;
    },
    /** Edit the working copy, with the project closed meanwhile. */
    edit(change: (s: typeof solver) => void) {
      gpkg.close();
      change(solver);
      solver.writeGeopackage("/project.gpkg");
      gpkg = new pkg.GeoPackage(mod, "/project.gpkg");
      history = new pkg.History(gpkg);
    },
    ponding(value: "YES" | "NO") {
      this.edit((s) => s.options.set("ALLOW_PONDING", value));
    },
    /** The HistoryError `call` throws. */
    caught(call: () => unknown) {
      try {
        call();
      } catch (e) {
        expect(e).toBeInstanceOf(pkg.HistoryError);
        return e as InstanceType<typeof pkg.HistoryError>;
      }
      throw new Error("nothing was thrown");
    },
    keep(name: string, path: string) {
      mkdirSync(out, { recursive: true });
      writeFileSync(resolve(out, name), solver.readFile(path));
    },
    close() {
      gpkg.close();
      solver.destroy();
    },
  };
}

describe.skipIf(!built)(title("real module: wave S (history and patches)"), () => {
  it("keeps attachments with a revision", async () => {
    const p = await project();
    try {
      const { history } = p;
      const id = history.commit("First", ADA);
      history.attach("view", '{"first":1}', ADA);
      history.attach("view", '{"second":2}', ADA, id);
      history.attach("note", "Calibrated", ADA);
      expect(history.attachments().map((a) => [a.kind, a.content])).toEqual([
        ["note", "Calibrated"],
        ["view", '{"second":2}'],
      ]);
      const [view] = history.attachments(id, "view");
      expect(view).toMatchObject({ revisionId: id, actor: expect.stringContaining(ADA) });
      expect(view.createdAt).toMatch(/^\d{4}-/);
      expect(p.caught(() => history.attach("", "x", ADA)).reason).toBe("invalid");
      expect(p.caught(() => history.attachments("nothere")).reason).toBe("not_found");
    } finally {
      p.close();
    }
  });

  it("commits, reports the status and logs the revision", async () => {
    const p = await project();
    try {
      const { history } = p;
      history.enable();
      expect(history.status()).toMatchObject({ scenario: "", hasWorkingCopy: true, dirty: true });
      const first = history.commit("Imported", ADA, { agentSession: "script-1", app: "wave_s" });
      expect(first).toMatch(/^[0-9a-f]{64}$/);
      expect(history.commit("Again", ADA)).toBe(first);
      const status = history.status();
      expect([status.scenario, status.dirty, status.baseRevisionId]).toEqual([
        "Baseline",
        false,
        first,
      ]);
      expect(status.objects).toBeGreaterThan(10);
      const log = history.log();
      expect(log).toEqual([
        {
          revisionId: first,
          snapshotId: `m:${status.modelHash}`,
          modelHash: status.modelHash,
          kind: "edit",
          message: "Imported",
          author: ADA,
          agentSession: "script-1",
          app: "wave_s",
          createdAt: log[0].createdAt,
          rebasedFrom: null,
          parents: [],
          scenarios: ["Baseline"],
          milestones: [],
          runs: [],
        },
      ]);
      // A history call shares the project's handle.
      expect(p.gpkg.queryInt("SELECT count(*) FROM prov_revisions")).toBe(1);
    } finally {
      p.close();
    }
  });

  it("creates, tags, switches, compares, parks and discards", async () => {
    const p = await project();
    try {
      const first = p.history.commit("Imported", ADA);
      p.history.create("Alt A", null, "Upsized trunk");
      p.history.tag("Submitted", null, "Permit set");
      p.ponding("YES");
      expect(p.history.status()).toMatchObject({ dirty: true, modified: 1 });
      expect(p.history.compare()).toEqual([
        {
          objectKind: "option",
          objectId: "ALLOW_PONDING",
          change: "modified",
          tableName: "options",
          columnName: "value",
          oldValue: "NO",
          newValue: "YES",
          renamedFrom: null,
          extent: null,
          displayUnits: false,
        },
      ]);
      // Alt A starts where the working copy does, so the switch keeps the edit.
      p.history.switch("Alt A");
      const second = p.history.commit("Allowed ponding", ADA);
      p.history.switch("Baseline");
      expect(p.history.status().baseRevisionId).toBe(first);
      expect(p.history.compare(first, second)).toEqual(p.history.compare("Submitted", "Alt A"));
      const refs = new Map(p.history.refs().map((r) => [r.name, r]));
      expect([...refs.keys()].sort()).toEqual(["Alt A", "Baseline", "Submitted"]);
      expect(refs.get("Alt A")).toMatchObject({
        kind: "scenario",
        revisionId: second,
        description: "Upsized trunk",
      });
      expect(refs.get("Baseline")!.description).toBeNull();
      expect(refs.get("Submitted")).toMatchObject({ kind: "milestone", description: "Permit set" });
      expect(p.history.log("Alt A").map((r) => r.revisionId)).toEqual([second, first]);
      expect(p.history.log(second.slice(0, 8))[0].parents).toEqual([first]);

      p.ponding("YES"); // Baseline, with an uncommitted change
      const refused = p.caught(() => p.history.switch("Alt A"));
      expect(refused.reason).toBe("dirty");
      expect(refused).toBeInstanceOf(p.pkg.GeoPackageError);
      p.history.switch("Alt A", "park");
      expect(p.history.status()).toMatchObject({ baseRevisionId: second, dirty: false });
      expect(p.gpkg.queryInt("SELECT count(*) FROM prov_revisions")).toBe(3);
      p.ponding("NO");
      p.history.switch("Baseline", "discard");
      expect(p.history.status()).toMatchObject({ baseRevisionId: first, dirty: false });
      expect(p.gpkg.queryInt("SELECT count(*) FROM prov_revisions")).toBe(3);
    } finally {
      p.close();
    }
  });

  it("parks changes as the author given, or by the engine without one", async () => {
    const p = await project();
    try {
      p.history.commit("Imported", ADA);
      p.history.create("Alt A");
      p.ponding("YES");
      p.history.commit("Allowed ponding", ADA);

      // The parked revision is by the author given; its journal entry keeps its own.
      p.ponding("NO");
      p.history.journalAppend("s1", "Stopped ponding", "Ben Reviewer", null, {
        agentSession: "agent-7",
      });
      const nobody: [string | null, { agentSession?: string; app?: string }][] = [
        ["", {}],
        [null, { app: "wave_s" }],
        [null, { agentSession: "script-1" }],
      ];
      for (const [author, who] of nobody) {
        const refused = p.caught(() => p.history.switch("Alt A", "park", author, who));
        expect(refused.reason).toBe("invalid");
      }
      expect(p.history.status().dirty).toBe(true);
      p.history.switch("Alt A", "park", ADA, { agentSession: "script-1", app: "wave_s" });
      expect(p.history.status()).toMatchObject({ scenario: "Alt A", dirty: false });
      expect(
        p.gpkg.queryInt(
          "SELECT count(*) FROM prov_revisions r JOIN prov_journal j " +
            "ON j.revision_id = r.revision_id WHERE r.message LIKE 'Parked%' " +
            "AND r.author = 'Ada Modeler' AND r.agent_session = 'script-1' " +
            "AND r.app = 'wave_s' AND j.actor = 'Ben Reviewer' AND j.agent_session = 'agent-7'",
        ),
      ).toBe(1);

      // Without one it is by the newest entry's author, or the engine when there is none.
      p.ponding("YES");
      p.history.switch("Baseline", "park");
      expect(
        p.gpkg.queryInt(
          "SELECT count(*) FROM prov_revisions WHERE message LIKE 'Parked%' " +
            "AND author = 'openswmm.engine'",
        ),
      ).toBe(1);
      p.keep("parked.gpkg", "/project.gpkg");
    } finally {
      p.close();
    }
  });

  it("reverts a revision and keeps the journal of uncommitted edits", async () => {
    const p = await project();
    try {
      const first = p.history.commit("Imported", ADA);
      p.history.journalAppend("s1", "Raised invert of J1", ADA, [{ kind: "node", id: "J1" }]);
      p.history.journalAppend("s1", "Allowed ponding", ADA, null, { agentSession: "mcp-1" });
      expect(p.history.journalDraft()).toBe("Raised invert of J1; Allowed ponding");
      expect(p.history.journalUndo("s1")).toBe(2);
      expect(p.history.journalDraft()).toBe("Raised invert of J1");
      expect(p.history.journalRedo("s1")).toBe(2);
      expect(p.history.journalRedo("s1")).toBe(0);
      expect(
        p.gpkg.queryInt("SELECT count(*) FROM prov_journal WHERE object_refs LIKE '%J1%'"),
      ).toBe(1);
      expect(p.caught(() => p.history.journalAppend("s1", "x", "")).reason).toBe("invalid");

      p.ponding("YES");
      const second = p.history.commit(p.history.journalDraft(), ADA);
      expect(p.history.journalDraft()).toBe("");
      const third = p.history.revert(second, null, ADA);
      const [log] = p.history.log();
      expect([log.revisionId, log.kind, log.parents]).toEqual([third, "revert", [second]]);
      expect(log.message).toMatch(/^Revert "/);
      expect(p.history.compare(first, third)).toEqual([]);
      expect(p.history.revert(second, "Again", ADA)).toBe(third);
      expect(p.caught(() => p.history.revert(first, null, ADA)).reason).toBe("invalid");
    } finally {
      p.close();
    }
  });

  it("names the reason of every failure", async () => {
    const p = await project();
    try {
      const { history } = p;
      history.commit("Imported", ADA);
      const cases: [() => unknown, string][] = [
        [() => history.switch("no such ref"), "not_found"],
        [() => history.create("Baseline"), "exists"],
        [() => history.create(""), "invalid"],
        [() => history.log("no such ref"), "not_found"],
        [() => history.compare("Baseline", "nowhere"), "not_found"],
        [() => history.runRevision("no such run"), "not_found"],
        [() => history.patchText("Baseline", "nowhere"), "not_found"],
        [() => p.pkg.inspectPatch(p.mod, "/missing.swmmpatch"), "error"],
      ];
      for (const [call, reason] of cases) {
        const e = p.caught(call);
        expect(e.reason).toBe(reason);
        expect(e.message).not.toBe("");
      }
    } finally {
      p.close();
    }
  });

  it("writes, inspects, checks, applies and reverses a patch", async () => {
    const p = await project();
    try {
      const first = p.history.commit("Imported", ADA);
      p.ponding("YES");
      const text = p.history.patchText();
      expect(text.startsWith("SWMMPATCH 1\npatch-id:  ")).toBe(true);
      expect(text).toContain("\n@ option ALLOW_PONDING modify\n");
      const second = p.history.commit("Allowed ponding", "Ben Reviewer");
      p.history.patchCreate("/ponding.swmmpatch", first, "Baseline");
      p.keep("ponding.swmmpatch", "/ponding.swmmpatch");
      const info = p.pkg.inspectPatch(p.mod, "/ponding.swmmpatch");
      expect(info).toMatchObject({
        patchId: text.slice(23, 87),
        title: "Allowed ponding",
        author: "Ben Reviewer",
        agent: "",
        fromRevision: first,
        toRevision: second,
        units: "US",
        hashVersion: 1,
        verified: true,
        changes: 1,
        modified: 1,
        added: 0,
      });
      expect(p.history.patchText(first, second, { kinds: ["node", "link"] })).toContain(
        "\nchanges:   0\n",
      );
      const filtered = p.history.patchText(first, second, {
        ids: ["ALLOW_PONDING"],
        title: "Ponding only",
        author: "Cy Checker",
        agentSession: "mcp-2",
      });
      expect(filtered).toContain(
        "\ntitle:     Ponding only\nauthor:    Cy Checker\nagent:     mcp-2\n",
      );
      p.solver.writeFile("/bad.swmmpatch", "SWMMPATCH 1\nmood:      calm\n");
      const bad = p.caught(() => p.pkg.inspectPatch(p.mod, "/bad.swmmpatch"));
      expect(bad.reason).toBe("invalid");
      expect(bad.message).toContain("line 2: ");

      // Back on the first revision, the patch applies cleanly.
      p.history.create("Alt A", first);
      p.history.switch("Alt A");
      const check = p.history.checkPatch("/ponding.swmmpatch");
      expect(check).toMatchObject({ clean: 1, conflicts: 0, written: 0, applied: false });
      expect(check.changes[0]).toMatchObject({
        objectKind: "option",
        objectId: "ALLOW_PONDING",
        tableName: "options",
        columnName: "value",
        expected: "NO",
        patch: "YES",
        status: "clean",
        action: "write",
        extent: null,
      });
      const report = p.history.applyPatch("/ponding.swmmpatch", {
        commit: true,
        author: "Ben Reviewer",
        app: "wave_s",
      });
      expect(report).toMatchObject({ applied: true, written: 1, refused: null, error: null });
      expect(p.history.status()).toMatchObject({
        dirty: false,
        baseRevisionId: report.revisionId,
      });
      expect(p.history.log().map((r) => r.kind)).toEqual(["patch", "edit"]);
      const again = p.history.applyPatch("/ponding.swmmpatch", { commit: true, author: ADA });
      expect(again).toMatchObject({ applied: false, already: 1, appliedIn: report.revisionId });
      expect(again.warnings.join()).toContain("applied before");
      const back = p.history.applyPatch("/ponding.swmmpatch", { reverse: true, author: ADA });
      expect(back.applied).toBe(true);
      expect(back.changes[0].patch).toBe("NO");
      p.gpkg.close();
      p.keep("project.gpkg", "/project.gpkg");
    } finally {
      p.close();
    }
  });

  it("returns the report of a conflict, and takes an answer to it", async () => {
    const p = await project();
    try {
      const first = p.history.commit("Imported", ADA);
      const before = p.solver.links.get("C1").roughness;
      p.edit((s) => (s.links.get("C1").roughness = 0.015));
      const second = p.history.commit("Rougher C1", ADA);
      p.history.patchCreate("/rough.swmmpatch", first, second);
      // Another edit of the same value: neither the patch's old nor its new one.
      p.edit((s) => (s.links.get("C1").roughness = 0.02));

      const refused = p.history.applyPatch("/rough.swmmpatch");
      expect(refused).toMatchObject({
        refused: "conflict",
        applied: false,
        conflicts: 1,
        written: 0,
      });
      const i = refused.changes.findIndex((c) => c.status === "conflict");
      expect(Number(refused.changes[i].expected)).toBeCloseTo(before, 12);
      expect(Number(refused.changes[i].target)).toBeCloseTo(0.02, 12);
      expect(Number(refused.changes[i].patch)).toBeCloseTo(0.015, 12);

      const unknown = p.caught(() =>
        p.history.applyPatch("/rough.swmmpatch", {
          mode: "interactive",
          resolutions: { 99: "take" },
        }),
      );
      expect(unknown.reason).toBe("invalid");
      const answered = p.history.applyPatch("/rough.swmmpatch", {
        mode: "interactive",
        resolutions: { [i]: ["value", "0.017"] },
      });
      expect(answered).toMatchObject({ applied: true, refused: null, resolved: 1 });
      expect(Number(answered.changes[i].written)).toBeCloseTo(0.017, 12);
      const forced = p.history.applyPatch("/rough.swmmpatch", { mode: "force" });
      expect(forced).toMatchObject({ applied: true, overwritten: 1 });
      expect(p.history.checkPatch("/rough.swmmpatch").already).toBe(1);
    } finally {
      p.close();
    }
  });

  it("applies a patch to an .inp and exports revisions as .inp and PROV-JSON", async () => {
    const p = await project();
    try {
      const early = p.caught(() => p.history.exportProv("/head.prov.json"));
      expect(early.reason).toBe("not_found"); // no revision yet
      const first = p.history.commit("Imported", ADA, { agentSession: "mcp-1", app: "wave_s" });
      p.ponding("YES");
      const before = p.history.status();
      p.history.exportInp("/imported.inp", first);
      p.history.exportInp("/working.inp");
      expect(p.history.status()).toEqual(before);
      const text = (path: string) => new TextDecoder().decode(p.solver.readFile(path));
      expect(text("/imported.inp")).toMatch(/\nALLOW_PONDING\s+NO\s/);
      expect(text("/working.inp")).toMatch(/\nALLOW_PONDING\s+YES\s/);
      expect(p.caught(() => p.history.exportInp("/x.inp", "nowhere")).reason).toBe("not_found");

      p.history.exportProv("/head.prov.json");
      const doc = JSON.parse(text("/head.prov.json"));
      expect(Object.keys(doc.entity)).toEqual([`hcp:revision/${first}`]);
      expect(doc.agent["hcp:agent-session/mcp-1"]).toEqual({ "hcp:client": "wave_s" });
      const run = p.caught(() => p.history.exportProv("/run.prov.json", "no such run"));
      expect(run.reason).toBe("not_found");

      p.history.patchCreate("/ponding.swmmpatch");
      p.solver.writeFile("/model.inp", deck());
      const report = p.pkg.applyPatchToInp(p.mod, "/model.inp", "/ponding.swmmpatch");
      expect(report).toMatchObject({ applied: true, written: 1 });
      expect(text("/model.inp")).toMatch(/ALLOW_PONDING\s+YES/);
      expect(text("/model.inp.orig")).toBe(deck());
      const missing = p.caught(() =>
        p.pkg.applyPatchToInp(p.mod, "/missing.inp", "/ponding.swmmpatch", "/out.inp"),
      );
      expect(missing.reason).toBe("invalid");
      p.keep("imported.inp", "/imported.inp");
      p.keep("patched.inp", "/model.inp");
      p.keep("head.prov.json", "/head.prov.json");
    } finally {
      p.close();
    }
  });

  it("combines a scenario into the working copy and answers a conflict", async () => {
    const p = await project();
    // The solver keeps one model across switches, so an edit sets both options.
    const set = (step: string, ponding: "YES" | "NO") =>
      p.edit((s) => {
        s.options.set("VARIABLE_STEP", step);
        s.options.set("ALLOW_PONDING", ponding);
      });
    try {
      const first = p.history.commit("Imported", ADA);
      p.history.create("Alt A");
      p.history.switch("Alt A");
      set("0.5", "NO");
      const alt = p.history.commit("Smaller step", ADA);
      p.history.switch("Baseline");
      set("0.75", "YES");
      const ours = p.history.commit("Allowed ponding", ADA);

      expect(p.history.merge("Baseline")).toBeNull();
      const merge = p.history.merge("Alt A");
      expect(merge).toMatchObject({
        ours,
        theirs: alt,
        ancestor: first,
        open: 0,
        written: true,
        refused: null,
        conflicts: [],
      });
      expect(p.history.status().dirty).toBe(true);
      const combined = p.history.commit(null, ADA);
      expect(p.history.log()[0]).toMatchObject({
        revisionId: combined,
        kind: "merge",
        parents: [ours, alt],
        message: "Combine Alt A into Baseline",
      });
      expect(
        p.history
          .compare(first, combined)
          .map((c) => c.objectId)
          .sort(),
      ).toEqual(["ALLOW_PONDING", "VARIABLE_STEP"]);
      expect(p.caught(() => p.history.merge()).reason).toBe("not_found");

      // Both sides change the same option: a conflict waits for its answer.
      p.history.switch("Alt A");
      set("0.25", "NO");
      const altAgain = p.history.commit("Smaller still", ADA);
      p.history.switch("Baseline");
      set("0.625", "YES");
      const oursAgain = p.history.commit("Larger step", ADA);
      const refused = p.history.merge("Alt A");
      expect(refused).toMatchObject({ open: 1, written: false, refused: "conflict" });
      const [conflict] = refused?.conflicts ?? [];
      expect(conflict).toMatchObject({
        objectKind: "option",
        objectId: "VARIABLE_STEP",
        tableName: "options",
        columnName: "value",
        ancestor: "0.5",
        ours: "0.625",
        theirs: "0.25",
        choice: null,
        canTake: true,
        canValue: true,
      });
      expect(p.history.merge()?.conflicts).toEqual(refused?.conflicts);
      expect(p.caught(() => p.history.commit("Too soon", ADA)).reason).toBe("conflict");
      expect(p.caught(() => p.history.merge("Baseline")).reason).toBe("invalid");
      expect(p.caught(() => p.history.resolve(conflict.seq + 100, "ours")).reason).toBe("invalid");
      const answered = p.history.resolve(conflict.seq, ["value", "0.55"]);
      expect(answered).toMatchObject({ open: 0, written: true, refused: null });
      expect(answered.conflicts[0]).toMatchObject({ choice: "value", value: "0.55" });
      const met = p.history.commit("Met halfway", ADA);
      expect(p.history.log()[0].parents).toEqual([oursAgain, altAgain]);
      const step = p.history.compare(oursAgain, met).find((c) => c.objectId === "VARIABLE_STEP");
      expect(step?.newValue).toBe("0.55");
      p.gpkg.close();
      p.keep("merged.gpkg", "/project.gpkg");
    } finally {
      p.close();
    }
  });

  it("updates a scenario from Baseline, undoes it, and answers a conflict", async () => {
    const p = await project();
    const set = (step: string, ponding: "YES" | "NO") =>
      p.edit((s) => {
        s.options.set("VARIABLE_STEP", step);
        s.options.set("ALLOW_PONDING", ponding);
      });
    try {
      const first = p.history.commit("Imported", ADA);
      p.history.create("Alt A");
      p.history.switch("Alt A");
      set("0.5", "NO");
      const alt = p.history.commit("Smaller step", ADA);
      p.history.switch("Baseline");
      set("0.75", "YES");
      const fix = p.history.commit("Allowed ponding", ADA);
      const head = () => p.history.log("Alt A")[0].revisionId;

      const dry = p.history.updateFrom("Baseline", null, { dryRun: true });
      expect(dry.batch).toBeNull();
      expect(dry.scenarios.map((u) => [u.name, u.builtOn, u.outcome, u.revisionId])).toEqual([
        ["Alt A", first, "clean", null],
      ]);
      expect(head()).toBe(alt);

      const result = p.history.updateFrom("Baseline", "Alt A", { author: ADA, app: "wave_s" });
      expect(result.batch).toBe("update:1");
      const [altNow] = result.scenarios;
      expect(altNow).toMatchObject({ name: "Alt A", outcome: "clean", reason: null });
      expect(head()).toBe(altNow.revisionId);
      expect(altNow.changes[0]).toMatchObject({
        objectId: "VARIABLE_STEP",
        status: "clean",
        ancestor: "0.75",
        source: "0.75",
        scenario: "0.5",
        choice: null,
      });
      expect(p.history.log("Alt A")[0]).toMatchObject({
        kind: "rebase",
        parents: [fix],
        author: ADA,
        message: "Rebase Alt A onto Baseline",
      });
      expect(p.history.compare(fix, altNow.revisionId ?? "").map((c) => c.objectId)).toEqual([
        "VARIABLE_STEP",
      ]);
      expect(p.history.updateFrom().scenarios[0].outcome).toBe("up_to_date");

      p.history.updateUndo();
      expect(head()).toBe(alt);
      expect(p.caught(() => p.history.updateUndo()).reason).toBe("not_found");
      expect(p.caught(() => p.history.updateUndo("update:1")).reason).toBe("invalid");

      // Baseline changes the option Alt A changed: the update reports the conflict, then takes the answer.
      set("0.625", "YES");
      p.history.commit("Larger step", ADA);
      const conflict = p.history.updateFrom("Baseline", null, { method: "merge" });
      expect(conflict.batch).toBeNull();
      expect(conflict.scenarios[0]).toMatchObject({ outcome: "conflict", revisionId: null });
      expect(conflict.scenarios[0].reason).toContain("no answer");
      expect(head()).toBe(alt);
      const k = conflict.scenarios[0].changes.findIndex((c) => c.status === "conflict");
      expect(conflict.scenarios[0].changes[k]).toMatchObject({
        objectId: "VARIABLE_STEP",
        ancestor: "0.75",
        source: "0.625",
        scenario: "0.5",
        choice: null,
        canKeep: true,
        canTake: true,
        canValue: true,
      });
      const late = { scenario: "Alt A", change: k + 100, choice: "source" as const };
      expect(
        p.caught(() =>
          p.history.updateFrom("Baseline", null, { method: "merge", resolutions: [late] }),
        ).reason,
      ).toBe("invalid");
      expect(p.caught(() => p.history.updateFrom("Nowhere")).reason).toBe("not_found");
      const answered = p.history.updateFrom("Baseline", null, {
        method: "merge",
        author: ADA,
        resolutions: [{ scenario: "Alt A", change: k, choice: ["value", "0.55"] }],
      });
      expect(answered.batch).toBe("update:2");
      expect(answered.scenarios[0]).toMatchObject({ outcome: "clean" });
      expect(answered.scenarios[0].changes[k]).toMatchObject({ choice: "value", value: "0.55" });
      expect(p.history.log("Alt A")[0].kind).toBe("merge");
      p.gpkg.close();
      p.keep("updated.gpkg", "/project.gpkg");
    } finally {
      p.close();
    }
  });

  it.skipIf(!existsSync(PRE_PROVENANCE))("adopts the runs of an older file", async () => {
    const { mod, pkg } = await load();
    const FS = (mod as unknown as { FS: { writeFile(p: string, d: Uint8Array): void } }).FS;
    FS.writeFile("/old.gpkg", readFileSync(PRE_PROVENANCE));
    using gpkg = new pkg.GeoPackage(mod, "/old.gpkg");
    const history = new pkg.History(gpkg);
    const [run] = gpkg.simulationIds();
    expect(history.runRevision(run)).toBeNull();
    expect(history.adopt()).toBe(3);
    expect(history.adopt()).toBe(0);
    const revision = history.runRevision(run);
    const [log] = history.log(run);
    expect([log.revisionId, log.kind]).toEqual([revision, "import"]);
    expect(log.runs).toContain(run);
  });
});
