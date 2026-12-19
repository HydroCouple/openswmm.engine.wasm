// Give a conduit a section of any shape, from a boundary of lines and arcs.
//
//   node docs/examples/cross_sections.mjs
import { readFileSync } from "node:fs";

import createOpenSwmmModule from "@hydrocouple/openswmm-engine-wasm/wasm";
import {
  GeomChangePolicy,
  Solver,
  validateBoundary,
  XSectionGeometry,
  XSectShape,
} from "@hydrocouple/openswmm-engine-wasm";

const inp = readFileSync(new URL("../../tests/fixtures/smoke.inp", import.meta.url), "utf8");
const mod = await createOpenSwmmModule();

// Vertices in order around the section. A bulge of tan(sweep / 4) turns the side
// that leaves a vertex into an arc: here the top of an arch is one half circle.
const x = [-1, 1, 1, -1];
const y = [0, 0, 1, 1];
const bulge = [0, 0, 1, 0];

// Ask first whether the chain is a section; a bad one names the offending side.
console.log("arch:", validateBoundary(mod, x, y, { bulge }).describe());
console.log("crossed:", validateBoundary(mod, [0, 2, 0, 2], [0, 2, 2, 0]).describe());

// Its hydraulic geometry, without a model.
const arch = XSectionGeometry.fromBoundary(mod, x, y, { bulge, units: "US" });
console.log(`full depth ${arch.fullDepth.toFixed(3)}, area ${arch.fullArea.toFixed(3)}`);
console.log("top width at depth 1.5:", arch.width(1.5).toFixed(3));
arch.destroy();

// On a conduit. The policy says what a change during a run keeps, the depth or
// the volume; before the run there is no water to move and the call returns 0.
const solver = new Solver(mod);
solver.writeFile("/model.inp", inp);
solver.open("/model.inp", "/model.rpt", "/model.out");
const { xsect } = solver.links.get("C1");
const removed = xsect.setBoundary(x, y, GeomChangePolicy.CONSERVE_VOLUME, { bulge });
const boundary = xsect.boundary();
console.log(`C1 is ${XSectShape[xsect.shape]}, ${boundary.length} vertices, removed ${removed}`);
solver.destroy();
