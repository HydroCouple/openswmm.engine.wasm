/**
 * @file geometry.ts
 * @brief Cross-section parameters with labels, and the boundary of a POLYGON
 *        section (Python `openswmm.engine._geometry`).
 *
 * `CrossSection` names the raw `(shape, geom1..geom4)` a link reports. For the
 * hydraulic geometry of a section (area, top width, hydraulic radius, critical
 * depth) see `XSectionGeometry`.
 *
 * @license  Apache-2.0
 */

import { BoundaryCode, XSectShape } from "./enums.js";

/** Meaning of geom1..geom4 per shape; shorter tuples leave the trailing geoms unused. */
const GEOM_LABELS: Partial<Record<XSectShape, readonly string[]>> = {
  [XSectShape.CIRCULAR]: ["diameter"],
  [XSectShape.FILLED_CIRCULAR]: ["diameter", "filled_depth"],
  [XSectShape.RECT_CLOSED]: ["height", "width"],
  [XSectShape.RECT_OPEN]: ["height", "width", "sides_removed"],
  [XSectShape.TRAPEZOIDAL]: ["height", "bottom_width", "left_slope", "right_slope"],
  [XSectShape.TRIANGULAR]: ["height", "top_width"],
  [XSectShape.PARABOLIC]: ["height", "top_width"],
  [XSectShape.POWER]: ["height", "top_width", "exponent"],
  [XSectShape.MODBASKETHANDLE]: ["height", "bottom_width", "top_radius"],
  [XSectShape.EGGSHAPED]: ["height"],
  [XSectShape.HORSESHOE]: ["height"],
  [XSectShape.GOTHIC]: ["height"],
  [XSectShape.CATENARY]: ["height"],
  [XSectShape.SEMIELLIPTICAL]: ["height"],
  [XSectShape.BASKETHANDLE]: ["height"],
  [XSectShape.SEMICIRCULAR]: ["height"],
  [XSectShape.RECT_TRIANG]: ["height", "top_width", "triangle_height"],
  [XSectShape.RECT_ROUND]: ["height", "top_width", "bottom_radius"],
  [XSectShape.HORIZ_ELLIPSE]: ["height", "width"],
  [XSectShape.VERT_ELLIPSE]: ["height", "width"],
  [XSectShape.ARCH]: ["height", "width"],
  [XSectShape.IRREGULAR]: ["transect_index"],
  [XSectShape.CUSTOM]: ["height", "shape_curve_index"],
  [XSectShape.FORCE_MAIN]: ["diameter", "roughness"],
  [XSectShape.STREET_XSECT]: ["street_index"],
  [XSectShape.DUMMY]: [],
  [XSectShape.POLYGON]: ["scale", "is_open", "curve_index"],
};

/** Cross-section shape and its four parameters, as a link reports them. */
export class CrossSection {
  /**
   * @param shape     Shape code ({@link XSectShape}).
   * @param shapeName Shape name, e.g. `"CIRCULAR"`.
   * @param geom1     First parameter (meaning depends on the shape).
   * @param geom2     Second parameter, or 0 when unused.
   * @param geom3     Third parameter, or 0 when unused.
   * @param geom4     Fourth parameter, or 0 when unused.
   */
  constructor(
    readonly shape: number,
    readonly shapeName: string,
    readonly geom1: number,
    readonly geom2: number,
    readonly geom3: number,
    readonly geom4: number,
  ) {
    Object.freeze(this);
  }

  /** Build from the raw `(shape, geom1..geom4)` the engine reports. */
  static fromRaw(
    shape: number,
    geom1: number,
    geom2: number,
    geom3: number,
    geom4: number,
  ): CrossSection {
    const name = (XSectShape as unknown as Record<number, string>)[shape] ?? `UNKNOWN(${shape})`;
    return new CrossSection(shape, name, geom1, geom2, geom3, geom4);
  }

  /** `{label: value}` for the parameters this shape uses, e.g. `{diameter: 1.2}`. */
  get geomLabels(): Record<string, number> {
    const labels = GEOM_LABELS[this.shape as XSectShape] ?? ["geom1", "geom2", "geom3", "geom4"];
    const values = [this.geom1, this.geom2, this.geom3, this.geom4];
    return Object.fromEntries(labels.map((label, i) => [label, values[i]]));
  }
}

/**
 * A conduit's compiled POLYGON boundary as the engine holds it
 * (`link.xsect.boundary()`).
 *
 * Vertex `i` joins vertex `(i + 1) % length`: by a straight segment when
 * `bulge[i]` is 0, by a circular arc of sweep `4 * atan(bulge[i])` otherwise
 * (a positive bulge turns counter-clockwise, as in DXF). The chain is in the
 * engine's normal form: counter-clockwise, lowest point at depth 0, project
 * length units.
 */
export class SectionBoundary {
  constructor(
    readonly x: Float64Array,
    readonly y: Float64Array,
    /** Bulge per vertex; all zero for a polyline. */
    readonly bulge: Float64Array,
    /** True for an open channel, false for a closed conduit. */
    readonly isOpen: boolean,
  ) {}

  /** Number of vertices. */
  get length(): number {
    return this.x.length;
  }
}

/** What {@link validateBoundary} found in a boundary. */
export class BoundaryCheck {
  constructor(
    readonly code: BoundaryCode,
    /**
     * The offending vertex (`NON_FINITE`, `BULGE_TOO_LARGE`) or the first of
     * the two chords that cross (chord `i` leaves vertex `i`); -1 otherwise.
     */
    readonly element: number,
    /** The second crossing chord for `SELF_INTERSECTING`; -1 otherwise. */
    readonly partner: number,
    /** Chebyshev pieces the compiled section uses; 0 when it did not compile. */
    readonly piecesUsed: number,
    /** The compiler's piece budget. */
    readonly piecesMax: number,
  ) {}

  /** True when the chain compiles. */
  get ok(): boolean {
    return this.code === BoundaryCode.OK;
  }

  /** Name of {@link code}. */
  get name(): string {
    return BoundaryCode[this.code];
  }

  /** One line naming the verdict and where it applies. */
  describe(): string {
    switch (this.code) {
      case BoundaryCode.OK:
        return `OK (${this.piecesUsed} of ${this.piecesMax} pieces)`;
      case BoundaryCode.SELF_INTERSECTING:
        return `SELF_INTERSECTING: chords ${this.element} and ${this.partner} cross`;
      case BoundaryCode.NON_FINITE:
      case BoundaryCode.BULGE_TOO_LARGE:
        return `${this.name} at vertex ${this.element}`;
      case BoundaryCode.PIECES_EXHAUSTED:
        return `PIECES_EXHAUSTED: more than ${this.piecesMax} pieces needed`;
      default:
        return this.name;
    }
  }
}
