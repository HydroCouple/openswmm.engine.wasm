// Refine a 2D mesh and write it with the tree it came from.
//
//   node docs/examples/refinement.mjs
import createOpenSwmmModule from "@hydrocouple/openswmm-engine-wasm/wasm";
import { RefinementForest } from "@hydrocouple/openswmm-engine-wasm";

const mod = await createOpenSwmmModule();

// Two triangles over a 10 x 10 square.
const forest = new RefinementForest(
  mod,
  [0, 10, 10, 0],
  [0, 0, 10, 10],
  [1, 1, 1, 1],
  [
    [0, 1, 2],
    [0, 2, 3],
  ],
);
console.log(`${forest.leafCount} leaves`);
forest.refine([0]); // each listed leaf becomes four
console.log(`${forest.leafCount} leaves, ${forest.vertexCount} vertices`);

// New vertices lie on their parent edge. Sample the terrain there, then ask how
// far a cell's plane is from its sampled children to choose the next split.
const [x] = forest.vertices();
const added = Array.from({ length: forest.vertexCount - 4 }, (_, i) => i + 4);
forest.setVertexZBulk(
  added,
  added.map((v) => 1 + (x[v] * (10 - x[v])) / 1000),
);
console.log("terrain error of cell 0:", forest.terrainError(0).toFixed(3));

// closure() is the mesh to simulate: no hanging vertices, green cells flagged.
const mesh = forest.closure();
const green = mesh.green.reduce((sum, flag) => sum + flag, 0);
console.log(`${mesh.triangles.shape[0]} triangles to simulate, ${green} of them green`);
console.log(forest.section().trim());
forest.destroy();
