# Scenarios and patches

A GeoPackage project (`solver.writeGeopackage`) can keep its own history, in the same file: named
scenarios, the revisions on each, and who made them. `History` works on an open `GeoPackage`.
History never edits a model by itself; the model is edited in a `Solver` and saved over the
project, and the history sees the difference.

```{literalinclude} ../examples/scenarios.mjs
:language: js
```

`node docs/examples/scenarios.mjs` prints:

```text
on "Rougher pipes", dirty true, 1 object modified
  link C1 roughness: 0.01 -> 0.015
Ada Modeler: Roughened C1 (Rougher pipes)
Ada Modeler: Imported the model (Baseline)
HistoryError, reason "exists"
patch "Roughened C1" by Ada Modeler: 1 change
applied true, 1 written, 0 conflicts
roughness of C1 in patched.inp: 0.015
```

## The working copy, revisions and references

The project's model is the **working copy**. `commit(message, author, who?)` records it as a
revision and returns the revision's 64-character ID; committing an unchanged model returns the
revision it already is. `status()` compares the working copy with the revision it started from.

A **scenario** is a named line of revisions that moves with each commit (`create`), and a
**milestone** is a name that stays where it was put (`tag`). Wherever a call takes a `ref`, a
scenario, a milestone, or a revision ID or its first characters will do, and `null` means the
working copy or the current scenario.

| Call | Does |
| --- | --- |
| `enable()` | Creates the history tables; a commit does it too |
| `adopt()` | Records the runs of a file from before history |
| `switch(ref, onDirty?, author?, who?)` | Replaces the working copy. Uncommitted changes are refused by default; `"park"` commits them as a loose revision first and `"discard"` drops them. A parked revision is by `author` when given, otherwise by the newest journal entry's author or `openswmm.engine` |
| `revert(ref, message, author)` | Commits the inverse of a revision |
| `compare(from?, to?)`, `log(ref?)`, `refs()` | What differs, the revisions behind a reference, and the scenarios and milestones |
| `journalAppend`, `journalUndo`, `journalRedo`, `journalDraft`, `journal(revisionId?)` | Notes on edits that are not committed yet, a commit message drafted from them, and the entries of a revision or the uncommitted ones |
| `runRevision(simulationId)` | The revision a saved run used |
| `exportInp(path, ref?)`, `exportProv(path, simulationId?)` | A revision as an `.inp` file, and the provenance as W3C PROV-JSON |

Close the `GeoPackage` before saving the model over the project, and open it again afterwards, as
the example does.

## Patches

A patch (`.swmmpatch`) is the difference between two revisions as a readable text file.
`patchCreate` writes one and `patchText` returns it; both can keep only some object kinds or IDs.
`inspectPatch(mod, path)` reads its header, and `verified` tells whether the file still matches
its own checksum.

`applyPatch(path, options?)` applies a patch to the working copy, and
`applyPatchToInp(mod, inp, patch, out?, options?)` to an `.inp` file. Without `out` the file is
rewritten and the original kept beside it as `.orig`. Both return a `PatchReport` with one row per
change. A conflict, where the model holds neither the patch's old value nor its new one, is not
an exception: the report comes back with `applied: false` and `refused: "conflict"`, and nothing
is written. Answer it with `mode: "interactive"` and `resolutions`, or overwrite with
`mode: "force"`. `checkPatch` gives the same report without writing.

## Failures

A refused call throws `HistoryError`, a `GeoPackageError` whose `reason` says why in one word, such
as `"dirty"`, `"not_found"`, `"exists"` or `"invalid"`; the type `HistoryReason` lists them all.

## Who ran a simulation

`solver.setRunActor(author, agentSession?, app?)`, called between `open()` and `start()`, names
the person who starts a run and any agent session acting for them. A run that writes a GeoPackage
results file stores the names with it and in the provenance `exportProv` writes. Opening a model
forgets them, so each run names its own.
