# Cross-sections

`link.xsect` reads and replaces a link's section. `xsect.info()` returns a `CrossSection` record
whose `geomLabels` names the parameters of the shape, and assigning
`link.xsect = [shape, geom1, geom2, geom3, geom4]` sets one of the standard shapes.
`XSectionGeometry` computes areas, widths, hydraulic radii and critical depths, with or without a
model.

## Sections of any shape

A `POLYGON` section is a boundary of straight sides and circular arcs, closed for a conduit or
open for a channel.

```{literalinclude} ../examples/cross_sections.mjs
:language: js
```

`node docs/examples/cross_sections.mjs` prints:

```text
arch: OK (6 of 24 pieces)
crossed: SELF_INTERSECTING: chords 0 and 2 cross
full depth 2.000, area 3.571
top width at depth 1.5: 1.732
C1 is POLYGON, 4 vertices, removed 0
```

- **The chain.** Each vertex joins the next, and the last one the first. A side is straight when
  its bulge is 0 and otherwise an arc of sweep `4 * atan(bulge)`, counter-clockwise when positive,
  as in DXF. A bulge is at most 1 in size, half a circle. With `isOpen: true` the side from the
  last vertex to the first is the water surface of a channel, not a wall.
- **What is read back.** `xsect.boundary()` returns the section as the engine holds it:
  counter-clockwise, with its lowest point at depth 0, in project length units. `xsect.polygon()`
  returns only the vertices. Both throw `GeometryError` for a section of another shape.
- **Refusals.** A chain that crosses itself, has no area or needs too many pieces throws
  `GeometryError` and changes nothing. `validateBoundary` gives the same verdict as a
  `BoundaryCheck`, with the offending vertex or the two sides that cross.

## Changing a section

`setPolygon(x, y, policy)` takes straight sides only; `setBoundary(x, y, policy, { bulge, isOpen })`
takes the whole chain. Before the run either call just installs the section. Under finite-volume
routing (`FLOW_ROUTING FV`) a section can also change between steps of a run; the other routing
models throw `GeometryError` then.

The policy is required because a change during a run can mean two different things:

| `GeomChangePolicy` | Keeps | Use for |
| --- | --- | --- |
| `CONSERVE_DEPTH` | The water surface. The call returns the volume removed from the conduit, in project units | Solid material that comes in, such as sediment or a liner |
| `CONSERVE_VOLUME` | The water. The surface moves, and the call returns 0 | Material that goes away, through corrosion, erosion or cleaning |

Count the returned volume in your own mass balance.

## From a curve

Conduits can share one boundary through an `XPOLYGON` curve, which is how an `.inp` file stores
it. `curve.vertices` reads `[x, y, bulge]` rows, `curve.addVertex(x, y, bulge?)` appends one and
`curve.setVertices(rows)` replaces the chain, keeping the old one when the new one is refused.

```ts
const curve = solver.tables.addCurve("Arch", TableType.CURVE_XPOLYGON);
curve.setVertices([[-1, 0, 0], [1, 0, 0], [1, 1, 1], [-1, 1, 0]]);
solver.links.get("C1").xsect = [XSectShape.POLYGON, 1, 0, curve.index, 0]; // scale 1, closed
```
