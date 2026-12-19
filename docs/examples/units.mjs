// Change a model's flow units, and see first what the change does.
//
//   node docs/examples/units.mjs
import { readFileSync } from "node:fs";

import createOpenSwmmModule from "@hydrocouple/openswmm-engine-wasm/wasm";
import { FlowUnits, Solver } from "@hydrocouple/openswmm-engine-wasm";

const inp = readFileSync(new URL("../../tests/fixtures/smoke.inp", import.meta.url), "utf8");
const mod = await createOpenSwmmModule();
const solver = new Solver(mod);
solver.writeFile("/model.inp", inp);
solver.open("/model.inp", "/model.rpt", "/model.out");

const invert = () => solver.nodes.get("J1").invertElev;
console.log(`${FlowUnits[solver.flowUnits]}: invert of J1 ${invert()}`);

// A dry run reports the change without making it.
const plan = solver.editor.changeFlowUnits(FlowUnits.CMS, { dryRun: true });
console.log(`would restate ${plan.valuesChanged} values in ${plan.sectionsChanged} sections`);
for (const [section, values] of plan.sections.slice(0, 3)) console.log(`  ${section}: ${values}`);
for (const [item, , reason] of plan.reviews) console.log(`  review ${item}: ${reason}`);

// Converting keeps the physical model: 96 ft becomes 29.2608 m.
solver.editor.changeFlowUnits(FlowUnits.CMS);
console.log(`${FlowUnits[solver.flowUnits]}: invert of J1 ${invert()}`);
solver.destroy();
