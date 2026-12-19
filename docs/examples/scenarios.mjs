// Keep the history of a GeoPackage project: revisions, scenarios and patches.
//
//   node docs/examples/scenarios.mjs
import { readFileSync } from "node:fs";

import createOpenSwmmModule from "@hydrocouple/openswmm-engine-wasm/wasm";
import {
  applyPatchToInp,
  GeoPackage,
  History,
  HistoryError,
  inspectPatch,
  Solver,
} from "@hydrocouple/openswmm-engine-wasm";

const inp = readFileSync(new URL("../../tests/fixtures/smoke.inp", import.meta.url), "utf8");
const mod = await createOpenSwmmModule();
const solver = new Solver(mod);
solver.writeFile("/model.inp", inp);
solver.open("/model.inp", "/model.rpt", "/model.out");

// A project is the model saved as a GeoPackage. Its history lives in the same file.
solver.writeGeopackage("/project.gpkg");
let project = new GeoPackage(mod, "/project.gpkg");
let history = new History(project);
const imported = history.commit("Imported the model", "Ada Modeler");
history.create("Rougher pipes"); // a scenario that starts at this revision
history.switch("Rougher pipes");
project.close();

// Edit the model and save it over the project: the history sees the change.
solver.links.get("C1").roughness = 0.015;
solver.writeGeopackage("/project.gpkg");
project = new GeoPackage(mod, "/project.gpkg");
history = new History(project);
const { scenario, dirty, modified } = history.status();
console.log(`on "${scenario}", dirty ${dirty}, ${modified} object modified`);
for (const c of history.compare()) {
  console.log(`  ${c.objectKind} ${c.objectId} ${c.columnName}: ${c.oldValue} -> ${c.newValue}`);
}
history.commit("Roughened C1", "Ada Modeler", { app: "guide" });
for (const r of history.log()) console.log(`${r.author}: ${r.message} (${r.scenarios.join()})`);

// A refused call throws a HistoryError that says which kind of refusal it is.
try {
  history.create("Baseline");
} catch (err) {
  if (!(err instanceof HistoryError)) throw err;
  console.log(`${err.name}, reason "${err.reason}"`);
}

// A patch is the difference between two revisions as a text file. It applies to
// another project, or to an .inp file.
history.patchCreate("/rougher.swmmpatch", imported, "Rougher pipes");
const patch = inspectPatch(mod, "/rougher.swmmpatch");
console.log(`patch "${patch.title}" by ${patch.author}: ${patch.changes} change`);
const report = applyPatchToInp(mod, "/model.inp", "/rougher.swmmpatch", "/patched.inp");
console.log(`applied ${report.applied}, ${report.written} written, ${report.conflicts} conflicts`);
const patched = new Solver(mod);
patched.open("/patched.inp", "/patched.rpt", "/patched.out");
console.log("roughness of C1 in patched.inp:", patched.links.get("C1").roughness);
patched.destroy();

project.close();
solver.destroy();
