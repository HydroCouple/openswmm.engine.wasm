/**
 * Wave X: POLYGON boundaries against a heap-backed mock — the columns and
 * flags each call passes, the checks made before the engine is called, and the
 * verdict records. tests/wasm/wave_x.test.ts runs them on the real module.
 */
import { describe, expect, it } from "vitest";
import {
  BadParamError,
  BoundaryCheck,
  BoundaryCode,
  CrossSection,
  EngineError,
  ErrorCode,
  GeomChangePolicy,
  GeometryError,
  Solver,
  XSectShape,
  XSectionGeometry,
  boundaryErrorName,
  raiseForCode,
  validateBoundary,
} from "../src/js/index.js";
import { heapMock } from "./heap_mock.js";

const X = [0, 2, 0, -2];
const Y = [0, 2, 4, 2];
const BULGE = [0.1, 0.2, 0.3, 0.4];

function makeMock(verdict = [0, -1, -1, 3, 24], rc = 0) {
  const calls: unknown[][] = [];
  const heap = heapMock((h) => {
    const column = (p: number, n: number) => (p ? h.doubles(p, n) : null);
    const write = (p: number, values: number[]) => values.forEach((v, i) => h.f64(p + 8 * i, v));
    return {
      swmm_link_index: () => 5,
      swmm_link_id: () => "C1",
      swmm_link_count: () => 6,
      swmm_link_set_polygon: (
        _e: number,
        link: number,
        x: number,
        y: number,
        n: number,
        policy: number,
        out: number,
      ) => {
        calls.push(["polygon", link, column(x, n), column(y, n), policy]);
        h.f64(out, 2.5);
        return rc;
      },
      swmm_link_set_section_boundary: (
        _e: number,
        link: number,
        x: number,
        y: number,
        b: number,
        n: number,
        open: number,
        policy: number,
        out: number,
      ) => {
        calls.push(["boundary", link, column(x, n), column(y, n), column(b, n), open, policy]);
        h.f64(out, -1.5);
        return rc;
      },
      swmm_link_get_polygon: (_e: number, _l: number, x: number, y: number, n: number) => {
        if (x) {
          write(x, X);
          write(y, Y);
        } else h.i32(n, 4);
        return rc;
      },
      swmm_link_get_section_boundary: (
        _e: number,
        _l: number,
        x: number,
        y: number,
        b: number,
        n: number,
        open: number,
      ) => {
        h.i32(open, 1);
        if (x) {
          write(x, X);
          write(y, Y);
          write(b, BULGE);
        } else h.i32(n, 4);
        return rc;
      },
      swmm_xsect_create_polygon: (
        x: number,
        y: number,
        b: number,
        n: number,
        scale: number,
        open: number,
        units: number,
        out: number,
      ) => {
        calls.push(["create", column(x, n), column(y, n), column(b, n), scale, open, units]);
        h.i32(out, 91);
        return verdict[0] ? ErrorCode.GEOMETRY : 0;
      },
      swmm_xsect_get_shape: (_h: number, p: number) => {
        h.i32(p, XSectShape.POLYGON);
        return 0;
      },
      swmm_xsect_free: (p: number) => calls.push(["free", p]),
      swmm_xsect_validate_boundary: (
        x: number,
        _y: number,
        b: number,
        n: number,
        open: number,
        ...out: number[]
      ) => {
        calls.push(["validate", column(x, n), column(b, n), open]);
        out.forEach((p, i) => h.i32(p, verdict[i]));
        return 0;
      },
      swmm_xsect_boundary_error_name: (code: number) => BoundaryCode[code] ?? "",
    };
  });
  return { heap, calls, xsect: () => new Solver(heap.mod).links.get("C1").xsect };
}

describe("GeometryError", () => {
  it("is the exception for SWMM_ERR_GEOMETRY", () => {
    expect(() => raiseForCode(ErrorCode.GEOMETRY)).toThrow(GeometryError);
    const e = new GeometryError();
    expect(e).toBeInstanceOf(EngineError);
    expect([e.name, e.code, e.codeEnum]).toEqual(["GeometryError", 18, ErrorCode.GEOMETRY]);
  });
});

describe("CrossSection", () => {
  it("labels the parameters of a POLYGON section", () => {
    const xs = CrossSection.fromRaw(XSectShape.POLYGON, 1.5, 1, 7, 0);
    expect(xs.shapeName).toBe("POLYGON");
    expect(xs.geomLabels).toEqual({ scale: 1.5, is_open: 1, curve_index: 7 });
  });
});

describe("XSection polygon and boundary", () => {
  it("passes the columns and the policy, and returns the displaced volume", () => {
    const m = makeMock();
    const xs = m.xsect();
    const { CONSERVE_DEPTH, CONSERVE_VOLUME } = GeomChangePolicy;
    expect(xs.setPolygon(X, Float32Array.from(Y), CONSERVE_VOLUME)).toBe(2.5);
    expect(xs.setBoundary(X, Y, CONSERVE_DEPTH, { bulge: BULGE, isOpen: true })).toBe(-1.5);
    expect(xs.setBoundary(X, Y, CONSERVE_DEPTH)).toBe(-1.5);
    expect(m.calls).toEqual([
      ["polygon", 5, X, Y, 1],
      ["boundary", 5, X, Y, BULGE, 1, 0],
      ["boundary", 5, X, Y, null, 0, 0],
    ]);
    expect(m.heap.live.size).toBe(0);
  });

  it("refuses malformed input before the engine is called", () => {
    const m = makeMock();
    const xs = m.xsect();
    const policy = GeomChangePolicy.CONSERVE_DEPTH;
    expect(() => xs.setPolygon([0, 1], [0, 1], policy)).toThrow(/at least 3 vertices/);
    expect(() => xs.setPolygon([0, 1, 1], [0, 1], policy)).toThrow(/same length/);
    expect(() => xs.setPolygon(X, Y, 7 as GeomChangePolicy)).toThrow(/GeomChangePolicy/);
    expect(() => xs.setPolygon(X, Y, undefined as unknown as GeomChangePolicy)).toThrow(
      BadParamError,
    );
    expect(() => xs.setBoundary(X, Y, policy, { bulge: [0.1] })).toThrow(/one value per vertex/);
    expect(m.calls).toEqual([]);
  });

  it("reads the chain back in two passes", () => {
    const m = makeMock();
    const xs = m.xsect();
    expect(xs.polygon().map((a) => Array.from(a))).toEqual([X, Y]);
    const b = xs.boundary();
    expect([b.x, b.y, b.bulge].map((a) => Array.from(a))).toEqual([X, Y, BULGE]);
    expect([b.length, b.isOpen]).toEqual([4, true]);
    expect(() => makeMock([0], ErrorCode.GEOMETRY).xsect().boundary()).toThrow(GeometryError);
    expect(m.heap.live.size).toBe(0);
  });
});

describe("XSectionGeometry.fromBoundary", () => {
  it("passes scale, open flag and units, and adopts the handle", () => {
    const m = makeMock();
    const options = { bulge: BULGE, scale: 0.5, isOpen: true, units: "SI" } as const;
    const xs = XSectionGeometry.fromBoundary(m.heap.mod, X, Y, options);
    expect(xs.shape).toBe(XSectShape.POLYGON);
    xs.destroy();
    XSectionGeometry.fromBoundary(m.heap.mod, X, Y, { units: "US" }).destroy();
    expect(m.calls).toEqual([
      ["create", X, Y, BULGE, 0.5, 1, 1],
      ["free", 91],
      ["create", X, Y, null, 1, 0, 0],
      ["free", 91],
    ]);
  });

  it("names the verdict of a chain the engine refuses", () => {
    const { mod } = makeMock([BoundaryCode.SELF_INTERSECTING, 0, 2, 0, 24]).heap;
    const build = (o: object) => () =>
      XSectionGeometry.fromBoundary(mod, X, Y, { units: "US", ...o });
    expect(build({})).toThrow(
      "cannot build a POLYGON cross-section: SELF_INTERSECTING: chords 0 and 2 cross",
    );
    expect(build({ scale: 0 })).toThrow(/scale must be > 0/);
    expect(build({ scale: NaN })).toThrow(/scale must be > 0/);
    expect(build({ units: "m" })).toThrow(BadParamError);
  });
});

describe("validateBoundary", () => {
  it("returns the verdict as a record", () => {
    const m = makeMock();
    const check = validateBoundary(m.heap.mod, X, Y, { bulge: BULGE, isOpen: true });
    expect(check).toBeInstanceOf(BoundaryCheck);
    expect(check).toMatchObject({ code: 0, element: -1, partner: -1, piecesUsed: 3, ok: true });
    validateBoundary(m.heap.mod, [0, 1], [0, 1]); // too few points is the engine's verdict
    expect(m.calls).toEqual([
      ["validate", X, BULGE, 1],
      ["validate", [0, 1], null, 0],
    ]);
    expect(() => validateBoundary(m.heap.mod, X, Y, { bulge: [0] })).toThrow(BadParamError);
    expect(m.heap.live.size).toBe(0);
  });

  it("describes each verdict in one line", () => {
    const say = (code: BoundaryCode, element = -1, partner = -1, used = 0) =>
      new BoundaryCheck(code, element, partner, used, 24).describe();
    expect(say(BoundaryCode.OK, -1, -1, 3)).toBe("OK (3 of 24 pieces)");
    expect(say(BoundaryCode.SELF_INTERSECTING, 0, 2)).toBe(
      "SELF_INTERSECTING: chords 0 and 2 cross",
    );
    expect(say(BoundaryCode.NON_FINITE, 1)).toBe("NON_FINITE at vertex 1");
    expect(say(BoundaryCode.BULGE_TOO_LARGE, 2)).toBe("BULGE_TOO_LARGE at vertex 2");
    expect(say(BoundaryCode.PIECES_EXHAUSTED)).toBe("PIECES_EXHAUSTED: more than 24 pieces needed");
    expect(say(BoundaryCode.ZERO_AREA)).toBe("ZERO_AREA");
  });

  it("boundaryErrorName refuses a code the engine does not know", () => {
    const { mod } = makeMock().heap;
    expect(boundaryErrorName(mod, BoundaryCode.ZERO_AREA)).toBe("ZERO_AREA");
    expect(() => boundaryErrorName(mod, 99)).toThrow(BadParamError);
  });
});
