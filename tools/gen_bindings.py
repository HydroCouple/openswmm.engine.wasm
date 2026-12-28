#!/usr/bin/env python3
"""
Generate the raw WASM binding layer from the OpenSWMM Engine C API headers.

Reads   extern/openswmm.engine/include/openswmm/engine/*.h
Writes  src/bindings/exported_functions.json   -> -sEXPORTED_FUNCTIONS=@file (2D build)
        src/bindings/exported_functions.no2d.json  the same without the 2D headers
                                                (-DOPENSWMM_WASM_2D=OFF)
        src/js/raw.ts                           typed cwrap table (RawApi, bindRaw)
        src/js/raw.manifest.json                name -> signature (parity tests)
        tools/host_shim/raw_check.cpp           static_asserts: parsed == real prototypes

Usage:  python3 tools/gen_bindings.py [--engine-root DIR] [--check]
        --check  regenerate into memory and fail if committed outputs differ.

Type mapping (wasm32):
  return  int / handles / pointers -> "number";  const char* -> "string";  void -> null
  params  const char*  -> "string" (cwrap copies to a temp C string; null -> NULL)
          everything else (numbers, enums, pointers, handles, callbacks) -> "number"
Functions with no string in/out are bound directly to Module._name (no cwrap).
"""

from __future__ import annotations

import argparse
import ast
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HEADER_DIR_REL = Path("include/openswmm/engine")

# Headers compiled out of the WASM build. None: 2D is built (without its HDF5
# results writer). Kept so a future optional feature can be listed here.
EXCLUDED_HEADERS: set[str] = set()
# Headers of the 2D module. Bound in raw.ts either way; a build configured
# with -DOPENSWMM_WASM_2D=OFF links exported_functions.no2d.json instead, and
# calling one of these then throws "export ... is not available".
OPTIONAL_2D_HEADERS = {
    "openswmm_2d.h",
    "openswmm_coupling.h",
    "openswmm_surface_ownership.h",
    "openswmm_infil2d.h",
    "openswmm_gw2d.h",
    "openswmm_gw_transport.h",
    "openswmm_sq2d.h",
}
# Non-API headers. The callbacks header declares no functions. Function-pointer
# typedefs (there and in the API headers) are parsed separately
# (parse_callbacks) so the TS layer gets each callback's wasm32 addFunction()
# signature.
CALLBACK_HEADER = "openswmm_callbacks.h"
SKIP_HEADERS = {"openswmm_engine_export.h", CALLBACK_HEADER}

CALLBACK_RE = re.compile(
    r"typedef\s+(?P<ret>[\w\s*]+?)\s*\(\s*\*\s*(?P<name>SWMM_\w+)\s*\)\s*\((?P<params>[^;]*?)\)\s*;",
    re.S,
)

# Structs passed by pointer through the C API; field layouts are emitted so the
# TS layer can read/write them on the heap without hand-maintained offsets.
STRUCTS_OF_INTEREST = [
    "SWMM_ImpactEntry",
    "SWMM_ImpactReport",
    "SWMM_ConversionResult",
    "SWMM_TypeChange",
    "SWMM_ThreadInfo",
    "SWMM_InletDesign",
    "SWMM_InletUsage",
    "SWMM_2DRunStats",
    "SWMM_Infil2DOptions",
    "SWMM_Infil2DRow",
    "SWMM_GwClockStats",
    # Snow (wave B): openswmm_snow.h / openswmm_climate.h
    "SWMM_SnowLedger",
    "SWMM_UebSnowpack",
    "SWMM_RadiationConfig",
    "SWMM_ClimateCloudConfig",
    "SWMM_ClimateMetSummary",
    "SWMM_SnowpackEdit",
    "SWMM_SnowState",
    # Nodes (wave B): openswmm_nodes.h
    "SWMM_OutfallExportReceipt",
    "SWMM_DividerParams",
    # Climate (wave C): openswmm_climate.h
    "SWMM_EvapPreviewSample",
    "SWMM_EvapPreviewSummary",
    "SWMM_EvapPreviewConfig",
    # Optional result series: openswmm_statistics.h, openswmm_output.h, openswmm_geopackage.h
    "SWMM_ResultSeries",
    "SWMM_OutputColumn",
    "SWMM_GpkgRunFacts",
    "SWMM_GpkgResultObject",
    "SWMM_GpkgResultVariable",
    # Checkpoints (wave C): openswmm_checkpoint.h
    "SWMM_CheckpointSessionOptions",
    # Infrastructure (wave D): openswmm_infrastructure.h
    "SWMM_LidNodeLayer",
    "SWMM_LidLayerTreatment",
    "SWMM_LidRichardsOptions",
    "SWMM_LidRichardsMaterial",
    "SWMM_LidRichardsStatistics",
    "SWMM_LidBottomState",
    "SWMM_StorageLidState",
    "SWMM_StorageLidAnchor",
    "SWMM_LidUsageRecord",
    # Transport (wave E): openswmm_engine.h
    "SWMM_TransportCell",
    "SWMM_TransportMatrix",
    "SWMM_TransportDraft",
    # Process components, mesh snow (wave E)
    "SWMM_ComponentLibraryInfo",
    "SWMM_MeshSnowLedger",
    "SWMM_MeshSnowOverrides",
    # Heat (wave E): openswmm_heat.h
    "SWMM_Heat2DStatus",
    "SWMM_GroundHeatStatus",
    "SWMM_ChannelGroundStatus",
    "SWMM_ChannelGroundContact",
    "SWMM_ChannelGroundPreview",
    # 2D remainder (wave E): authored infiltration rows, node coupling, surface owners
    "SWMM_Infil2DAuthoredRow",
    "SWMM_NodeCoupling2DParam",
    "SWMM_SurfaceOwnerObject",
    "SWMM_SurfaceOwnerShare",
    # Groundwater (wave E): openswmm_gw2d.h / openswmm_gw_transport.h
    "SWMM_GwNodeBed",
    "SWMM_LidNodeBottomEdit",
    "SWMM_GwExecutionStatus",
    "SWMM_GwBoundary",
    "SWMM_GwParams",
    # Coupling family (wave F): openswmm_coupling.h / _passive_exchange.h / _trace.h
    "SWMM_CouplingSource",
    "SWMM_CouplingReceipt",
    "SWMM_CouplingBoundary",
    "SWMM_CouplingForcing",
    "SWMM_CouplingClear",
    "SWMM_CouplingFrame",
    "SWMM_PassiveAmountV1",
    "SWMM_PassiveStatusV1",
    "SWMM_PassivePoolV1",
    "SWMM_PassiveReceiptV1",
    "SWMM_PassiveRowV1",
    "SWMM_PassiveLegV1",
    "SWMM_PassiveLegV2",
    "SWMM_TraceNodeInput",
    "SWMM_TraceLinkInput",
    "SWMM_TraceOptions",
    "SWMM_TraceNodeAverage",
    "SWMM_TraceLinkAverage",
    "SWMM_TraceInfo",
    "SWMM_TraceValue",
    "SWMM_TraceSummary",
    # Scenario history (wave S): openswmm_scenario.h
    "SWMM_ScnActor",
    "SWMM_ScnAttachment",
    "SWMM_ScnStatus",
    "SWMM_ScnChange",
    "SWMM_ScnRevision",
    "SWMM_ScnRef",
    "SWMM_ScnPatchFilter",
    "SWMM_ScnPatchInfo",
    "SWMM_ScnResolution",
    "SWMM_ScnApplyOptions",
    "SWMM_ScnApplySummary",
    "SWMM_ScnMergeSummary",
    "SWMM_ScnMergeConflict",
    "SWMM_ScnUpdateResolution",
    "SWMM_ScnUpdateOptions",
    "SWMM_ScnUpdateScenario",
    "SWMM_ScnUpdateChange",
    # What a run's GeoPackage kept of its controls: openswmm_geopackage.h
    "SWMM_GpkgControlAction",
    "SWMM_GpkgRunEvent",
    "SWMM_ScnApplyChange",
    "SWMM_ScnJournalEntry",
    # Flow-units change (wave T): openswmm_model.h
    "SWMM_UnitsChangeSummary",
    # Backends and GPU devices (wave P): openswmm_engine.h
    "SWMM_BackendInfo",
    "SWMM_GpuDeviceInfo",
    # Particle tracking on saved 2D results: openswmm_particle_tracking.h
    "SWMM_ParticleSettings",
    "SWMM_ParticleSchedule",
    "SWMM_ParticleSource",
    "SWMM_ParticleResultsInfo",
    "SWMM_ParticleRunInfo",
    "SWMM_ParticleTraceInfo",
    "SWMM_ParticleRecord",
]

WASM32 = {
    "int": (4, 4),
    "uint32_t": (4, 4),
    "unsigned": (4, 4),
    "unsigned int": (4, 4),
    "unsigned long": (4, 4),
    "size_t": (4, 4),
    "uint64_t": (8, 8),
    "unsigned long long": (8, 8),
    "int64_t": (8, 8),
    "long long": (8, 8),
    "double": (8, 8),
    "float": (4, 4),
    "long": (4, 4),
    "char": (1, 1),
    "ptr": (4, 4),
}

PROTO_RE = re.compile(
    r"SWMM_ENGINE_API\s+(?P<ret>[^;{]+?)\s*(?P<name>swmm_\w+)\s*\((?P<params>[^;]*?)\)\s*;",
    re.S,
)


def strip_comments(text: str) -> str:
    text = re.sub(r"/\*.*?\*/", "", text, flags=re.S)
    return re.sub(r"//[^\n]*", "", text)


def norm(t: str) -> str:
    t = " ".join(t.split())
    t = re.sub(r"\s*\*", "*", t)  # "double *" -> "double*"
    return t


def split_param(p: str) -> tuple[str, str]:
    """'const char* name' -> ('const char*', 'name'); arrays -> pointer."""
    p = " ".join(p.split())
    if p.endswith("*"):  # unnamed pointer parameter such as 'const SWMM_CouplingFrame*'
        return norm(p), ""
    m = re.match(r"^(.*?)(\w+)\s*(\[[^\]]*\])?$", p)
    if not m:
        raise ValueError(f"cannot parse param {p!r}")
    typ, name, arr = m.group(1), m.group(2), m.group(3)
    typ = norm(typ)
    if arr:
        typ += "*"
    if not typ:  # unnamed parameter such as 'void'
        return norm(p), ""
    return typ, name


# 64-bit integers passed by value are wasm i64 values, which Emscripten's
# default WASM_BIGINT build maps to JavaScript BigInt (a number throws).
INT64_BY_VALUE = {"int64_t", "uint64_t", "long long", "unsigned long long"}


def js_kind(ctype: str, *, is_return: bool) -> str | None:
    if ctype == "void":
        return None if is_return else "number"
    if ctype == "const char*":
        return "string"
    if ctype in INT64_BY_VALUE:
        return "bigint"
    return "number"


def parse_headers(header_dir: Path):
    funcs = []
    excluded = []
    for h in sorted(header_dir.glob("*.h")):
        if h.name in SKIP_HEADERS:
            continue
        text = strip_comments(h.read_text(encoding="utf-8"))
        if h.name in EXCLUDED_HEADERS:
            excluded += [m.group("name") for m in PROTO_RE.finditer(text)]
            continue
        for m in PROTO_RE.finditer(text):
            ret = norm(m.group("ret"))
            name = m.group("name")
            raw_params = m.group("params").strip()
            params = []
            if raw_params and raw_params != "void":
                for p in raw_params.split(","):
                    typ, pname = split_param(p)
                    params.append(
                        {"name": pname, "type": typ, "kind": js_kind(typ, is_return=False)}
                    )
            funcs.append(
                {
                    "name": name,
                    "header": h.name,
                    "ret": ret,
                    "retKind": js_kind(ret, is_return=True),
                    "params": params,
                }
            )
    names = [f["name"] for f in funcs]
    dupes = {n for n in names if names.count(n) > 1}
    if dupes:
        raise SystemExit(f"duplicate prototypes: {sorted(dupes)}")
    return funcs, sorted(excluded)


def wasm_sig_char(ctype: str, *, is_return: bool) -> str:
    """Emscripten addFunction() signature character for a wasm32 C type."""
    if ctype == "void" and is_return:
        return "v"
    if ctype == "double":
        return "d"
    if ctype == "float":
        return "f"
    return "i"  # int, enums, handles, pointers, const char*


def parse_callbacks(header_dir: Path):
    """Function-pointer typedefs -> name, prototype, addFunction signature.

    openswmm_callbacks.h comes first; typedefs declared next to the API that
    takes them (heat edits, split and trace callbacks, ...) follow by header.
    """
    headers = [header_dir / CALLBACK_HEADER] + [
        h for h in sorted(header_dir.glob("openswmm_*.h")) if h.name not in SKIP_HEADERS
    ]
    text = "\n".join(strip_comments(h.read_text(encoding="utf-8")) for h in headers)
    callbacks = []
    for m in CALLBACK_RE.finditer(text):
        ret = norm(m.group("ret"))
        params = []
        raw_params = m.group("params").strip()
        if raw_params and raw_params != "void":
            for p in raw_params.split(","):
                typ, pname = split_param(p)
                params.append({"name": pname, "type": typ})
        sig = wasm_sig_char(ret, is_return=True) + "".join(
            wasm_sig_char(p["type"], is_return=False) for p in params
        )
        callbacks.append({"name": m.group("name"), "ret": ret, "params": params, "signature": sig})
    if not callbacks:
        raise SystemExit(f"no callback typedefs found in {CALLBACK_HEADER}")
    return callbacks


def parse_defines(header_dir: Path) -> dict[str, int]:
    """Integer object-like macros and explicitly valued enum constants (array
    bounds such as SWMM_INFIL2D_MAX_PARAMS and SWMM_TRACE_TERMINAL_COUNT)."""
    defines = {}
    for h in sorted(header_dir.glob("*.h")):
        text = strip_comments(h.read_text(encoding="utf-8"))
        for m in re.finditer(r"^\s*#\s*define\s+(\w+)\s+\(?\s*(\d+)\s*\)?\s*$", text, re.M):
            defines[m.group(1)] = int(m.group(2))
        for body in re.findall(r"\benum\b[^{;]*\{([^}]*)\}", text):
            for m in re.finditer(r"\b(\w+)\s*=\s*(\d+)\s*(?=,|$)", body.strip()):
                defines[m.group(1)] = int(m.group(2))
    return defines


def parse_struct_field(decl: str, defines: dict[str, int]) -> tuple[str, str, int]:
    """'double p[N]' -> ('double', 'p', N); scalars and pointers have count 1."""
    m = re.match(r"^(.*?)(\w+)\s*((?:\[\s*\w+\s*\]\s*)+)$", decl.strip())
    if not m:
        typ, fname = split_param(decl)
        return typ, fname, 1
    count = 1
    for bound in re.findall(r"\[\s*(\w+)\s*\]", m.group(3)):
        dimension = int(bound) if bound.isdigit() else defines.get(bound)
        if dimension is None:
            raise SystemExit(f"array bound {bound!r} is not an integer macro")
        count *= dimension
    return norm(m.group(1)), m.group(2), count


def parse_structs(header_dir: Path):
    """Compute wasm32 layouts for the structs of interest.

    A field whose type is another struct of interest takes that struct's
    layout (nested structs must be listed too); layouts are computed on demand,
    so declaration order across headers does not matter.
    """
    defines = parse_defines(header_dir)
    bodies = {}
    for h in sorted(header_dir.glob("*.h")):
        if h.name in EXCLUDED_HEADERS:
            continue
        text = strip_comments(h.read_text(encoding="utf-8"))
        for m in re.finditer(r"typedef\s+struct\s*(\w*)\s*\{(.*?)\}\s*(\w+)\s*;", text, re.S):
            if m.group(3) in STRUCTS_OF_INTEREST:
                bodies[m.group(3)] = (h.name, m.group(2))

    structs = {}

    def layout(sname):
        if sname in structs:
            return structs[sname]
        header, body = bodies[sname]
        fields = []
        offset = 0
        max_align = 1
        declarations = []
        for group in body.split(";"):
            parts = group.strip().split(",")
            if not parts[0]:
                continue
            declarations.append(parts[0])
            if len(parts) > 1:
                typ, _, _ = parse_struct_field(parts[0], defines)
                declarations.extend(f"{typ} {part.strip()}" for part in parts[1:])
        for decl in declarations:
            decl = decl.strip()
            if not decl:
                continue
            typ, fname, count = parse_struct_field(decl, defines)
            base = "ptr" if typ.endswith("*") else typ.replace("const ", "")
            if base in WASM32:
                size, align = WASM32[base]
            elif base in bodies:
                nested = layout(base)
                size, align = nested["size"], nested["align"]
            else:
                raise SystemExit(f"{sname}.{fname}: unsupported field type {typ!r}")
            offset = (offset + align - 1) // align * align
            field = {
                "name": fname,
                "type": typ if count == 1 else f"{typ}[{count}]",
                "offset": offset,
                "size": size * count,
            }
            if count != 1:
                field["count"] = count
            fields.append(field)
            offset += size * count
            max_align = max(max_align, align)
        total = (offset + max_align - 1) // max_align * max_align
        structs[sname] = {"header": header, "size": total, "align": max_align, "fields": fields}
        return structs[sname]

    for sname in bodies:
        layout(sname)
    missing = set(STRUCTS_OF_INTEREST) - set(structs)
    if missing:
        raise SystemExit(f"structs not found: {sorted(missing)}")
    return structs


# ---------------------------------------------------------------------------
# Emitters
# ---------------------------------------------------------------------------


def emit_exported(funcs, *, with_2d: bool = True) -> str:
    names = ["_malloc", "_free"] + [
        "_" + f["name"] for f in funcs if with_2d or f["header"] not in OPTIONAL_2D_HEADERS
    ]
    return json.dumps(names, indent=0) + "\n"


def ts_type(kind: str | None, *, is_return: bool) -> str:
    if kind is None:
        return "void"
    if kind == "string":
        return "string" if is_return else "string | null"
    if kind == "bigint":
        return "bigint"
    return "number"


TS_RESERVED = {
    "var",
    "let",
    "const",
    "function",
    "new",
    "delete",
    "in",
    "of",
    "class",
    "default",
    "export",
    "import",
    "return",
    "this",
    "void",
    "with",
    "yield",
    "enum",
    "package",
    "interface",
    "typeof",
    "switch",
    "case",
    "do",
    "if",
}


def ts_param_name(name: str, i: int) -> str:
    if not name:
        return f"a{i}"
    return name + "_" if name in TS_RESERVED else name


def emit_raw_ts(funcs, structs, callbacks) -> str:
    out = []
    out.append(
        "/**\n * @file raw.ts\n * @brief GENERATED by tools/gen_bindings.py — do not edit.\n *\n"
        " * Typed access to every exported OpenSWMM Engine C function. Pointers and\n"
        " * handles are heap offsets (numbers); `const char*` inputs are JS strings\n"
        " * (copied to a temporary C string per call; `null` passes NULL); 64-bit\n"
        " * integers passed by value are `bigint`.\n"
        " * Functions from the 2D headers throw when the module was built with\n"
        " * -DOPENSWMM_WASM_2D=OFF.\n */\n\n"
    )
    out.append(
        "/** Emscripten module surface the raw layer needs. */\n"
        "export interface RawModule {\n"
        "  cwrap(name: string, ret: string | null, args: string[]): (...a: unknown[]) => unknown;\n"
        "  [exportName: `_${string}`]: unknown;\n"
        "}\n\n"
    )
    out.append("export interface RawApi {\n")
    for f in funcs:
        args = ", ".join(
            f"{ts_param_name(p['name'], i)}: {ts_type(p['kind'], is_return=False)}"
            for i, p in enumerate(f["params"])
        )
        out.append(
            f"  /** `{f['header']}` */\n  {f['name']}({args}): {ts_type(f['retKind'], is_return=True)};\n"
        )
    out.append("}\n\n")
    out.append(
        "/** Bind every C function on `mod`. Direct `_name` binding when no strings are involved. */\n"
        "/** Module helpers for string arguments copied to the heap. */\n"
        "interface HeapStrings {\n"
        "  _malloc(bytes: number): number;\n"
        "  _free(ptr: number): void;\n"
        "  lengthBytesUTF8(text: string): number;\n"
        "  stringToUTF8(text: string, ptr: number, bytes: number): void;\n"
        "  UTF8ToString(ptr: number): string;\n"
        "}\n\n"
        "/**\n"
        " * cwrap copies string arguments onto the module's 1 MB stack, and a larger\n"
        " * one overruns it and corrupts memory. Strings longer than this many\n"
        " * characters (at most three UTF-8 bytes each) are copied to the heap.\n"
        " */\n"
        "const HEAP_STRING_CHARS = 16384;\n\n"
        "export function bindRaw(mod: RawModule): RawApi {\n"
        "  const api: Record<string, unknown> = {};\n"
        "  const missing = (name: string) => () => {\n"
        "    throw new Error(`openswmm wasm: export _${name} is not available in this module`);\n"
        "  };\n"
        "  /** Call an export with its string arguments in heap copies (freed afterwards). */\n"
        "  const heapCall = (name: string, ret: string | null, args: string[], values: unknown[]) => {\n"
        "    const m = mod as unknown as HeapStrings;\n"
        "    const fn = mod[`_${name}`];\n"
        '    if (typeof fn !== "function") return missing(name)();\n'
        "    const owned: number[] = [];\n"
        "    try {\n"
        "      const native = values.map((v, i) => {\n"
        '        if (args[i] !== "string") return v;\n'
        "        if (v === null || v === undefined) return 0;\n"
        "        const text = String(v);\n"
        "        const bytes = m.lengthBytesUTF8(text) + 1;\n"
        "        const ptr = m._malloc(bytes);\n"
        "        if (!ptr) throw new Error(`openswmm wasm: cannot allocate ${bytes} bytes for ${name}`);\n"
        "        owned.push(ptr);\n"
        "        m.stringToUTF8(text, ptr, bytes);\n"
        "        return ptr;\n"
        "      });\n"
        "      const result = (fn as (...a: unknown[]) => unknown)(...native);\n"
        '      return ret === "string" ? m.UTF8ToString(result as number) : result;\n'
        "    } finally {\n"
        "      for (const ptr of owned) m._free(ptr);\n"
        "    }\n"
        "  };\n"
        "  const bind = (name: string, ret: string | null, args: string[]): void => {\n"
        '    if (ret !== "string" && !args.includes("string")) {\n'
        "      const fn = mod[`_${name}`];\n"
        '      api[name] = typeof fn === "function" ? fn : missing(name);\n'
        "    } else {\n"
        "      const wrapped = mod.cwrap(name, ret, args);\n"
        "      api[name] = (...values: unknown[]) =>\n"
        "        values.some(\n"
        '          (v, i) => args[i] === "string" && typeof v === "string" && v.length > HEAP_STRING_CHARS,\n'
        "        )\n"
        "          ? heapCall(name, ret, args, values)\n"
        "          : wrapped(...values);\n"
        "    }\n"
        "  };\n"
    )
    for f in funcs:
        args = json.dumps([p["kind"] for p in f["params"]])
        ret = json.dumps(f["retKind"])
        out.append(f"  bind({json.dumps(f['name'])}, {ret}, {args});\n")
    out.append("  return api as unknown as RawApi;\n}\n\n")
    out.append(
        "/** wasm32 layouts of C structs passed through the API (byte offsets). */\n"
        "export const STRUCTS = "
    )
    out.append(
        json.dumps(
            {
                k: {
                    "size": v["size"],
                    "fields": {
                        fl["name"]: {
                            "offset": fl["offset"],
                            "type": fl["type"],
                            **({"count": fl["count"]} if "count" in fl else {}),
                        }
                        for fl in v["fields"]
                    },
                }
                for k, v in structs.items()
            },
            indent=2,
        )
    )
    out.append(" as const;\n\n")
    out.append(
        "/** wasm32 `addFunction()` signatures of the C callback typedefs (openswmm_callbacks.h). */\n"
        "export const CALLBACK_SIGNATURES = {\n"
    )
    for cb in callbacks:
        ptypes = ", ".join(p["type"] for p in cb["params"]) or "void"
        out.append(
            f"  /** `{cb['ret']} (*)({ptypes})` */\n  {cb['name']}: {json.dumps(cb['signature'])},\n"
        )
    out.append("} as const;\n\n")
    out.append(
        f"/** Number of C functions in this layer. */\nexport const RAW_FUNCTION_COUNT = {len(funcs)};\n"
    )
    return "".join(out)


def emit_manifest(funcs, structs, excluded, callbacks) -> str:
    return (
        json.dumps(
            {
                "functions": {
                    f["name"]: {
                        "header": f["header"],
                        "ret": f["ret"],
                        "params": [[p["type"], p["name"]] for p in f["params"]],
                    }
                    for f in funcs
                },
                "structs": structs,
                "callbacks": {
                    cb["name"]: {
                        "ret": cb["ret"],
                        "params": [[p["type"], p["name"]] for p in cb["params"]],
                        "signature": cb["signature"],
                    }
                    for cb in callbacks
                },
                "excludedHeaders": sorted(EXCLUDED_HEADERS),
                "excludedFunctions": excluded,
                "optionalHeaders": {"2d": sorted(OPTIONAL_2D_HEADERS)},
            },
            indent=1,
        )
        + "\n"
    )


def emit_raw_check(funcs, structs, callbacks) -> str:
    out = [
        "// GENERATED by tools/gen_bindings.py — do not edit.\n"
        "// Compiled natively by tools/host_shim/check.sh: every parsed prototype must\n"
        "// match the real one (signature drift => compile error), and struct layouts\n"
        "// must match the compiler's under a wasm32-like ABI check.\n"
        "#include <type_traits>\n#include <cstddef>\n#include <cstdint>\n"
        '#include "openswmm/engine/openswmm_engine.h"\n'
    ]
    for h in sorted(
        {f["header"] for f in funcs} | {s["header"] for s in structs.values()} | {CALLBACK_HEADER}
    ):
        out.append(f'#include "openswmm/engine/{h}"\n')
    out.append("\n")
    for f in funcs:
        ptypes = ", ".join(p["type"] for p in f["params"]) or "void"
        out.append(
            f"static_assert(std::is_same_v<decltype(&{f['name']}), {f['ret']} (*)({ptypes})>, "
            f'"{f["name"]}: prototype drift");\n'
        )
    out.append(
        "\n// Callback typedefs: the TS layer derives addFunction() signatures from these.\n"
    )
    for cb in callbacks:
        ptypes = ", ".join(p["type"] for p in cb["params"]) or "void"
        out.append(
            f"static_assert(std::is_same_v<{cb['name']}, {cb['ret']} (*)({ptypes})>, "
            f'"{cb["name"]}: callback typedef drift");\n'
        )
    out.append(
        "\n// Struct layouts are asserted only under a 32-bit-pointer ABI (the wasm32 model).\n"
        "#if UINTPTR_MAX == 0xffffffffu\n"
    )
    for s, v in structs.items():
        out.append(f'static_assert(sizeof({s}) == {v["size"]}, "{s}: size");\n')
        for fl in v["fields"]:
            out.append(
                f'static_assert(offsetof({s}, {fl["name"]}) == {fl["offset"]}, "{s}.{fl["name"]}: offset");\n'
            )
    out.append("#endif\n")
    return "".join(out)


def emit_enums(engine_root: Path) -> str:
    """Read numeric Python enum declarations without importing native modules."""
    source = engine_root / "python/openswmm/engine/_enums.py"
    tree = ast.parse(source.read_text(encoding="utf-8"))
    out = [
        "// GENERATED by tools/gen_bindings.py from the pinned engine's Python enums.\n",
        "// Selectors for disabled features are constants, not an availability guarantee.\n\n",
    ]
    for node in tree.body:
        if not isinstance(node, ast.ClassDef):
            continue
        if not any(isinstance(b, ast.Name) and b.id in ("IntEnum", "IntFlag") for b in node.bases):
            continue
        out.append(f"export enum {node.name} {{\n")
        for stmt in node.body:
            if not isinstance(stmt, ast.Assign):
                continue
            value = ast.literal_eval(stmt.value)
            if type(value) is not int:
                raise ValueError(f"{node.name}: expected an integer enum value")
            for target in stmt.targets:
                if not isinstance(target, ast.Name):
                    raise ValueError(f"{node.name}: unsupported enum assignment")
                out.append(f"  {target.id} = {value},\n")
        out.append("}\n\n")
    return "".join(out).rstrip() + "\n"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--engine-root", default=str(ROOT / "extern" / "openswmm.engine"))
    ap.add_argument("--check", action="store_true")
    a = ap.parse_args()
    header_dir = Path(a.engine_root) / HEADER_DIR_REL
    if not header_dir.is_dir():
        print(f"gen_bindings: headers not found at {header_dir}", file=sys.stderr)
        return 2

    funcs, excluded = parse_headers(header_dir)
    structs = parse_structs(header_dir)
    callbacks = parse_callbacks(header_dir)
    outputs = {
        ROOT / "src/bindings/exported_functions.json": emit_exported(funcs),
        ROOT / "src/bindings/exported_functions.no2d.json": emit_exported(funcs, with_2d=False),
        ROOT / "src/js/raw.ts": emit_raw_ts(funcs, structs, callbacks),
        ROOT / "src/js/enums.ts": emit_enums(Path(a.engine_root)),
        ROOT / "src/js/raw.manifest.json": emit_manifest(funcs, structs, excluded, callbacks),
        ROOT / "tools/host_shim/raw_check.cpp": emit_raw_check(funcs, structs, callbacks),
    }
    stale = []
    for path, content in outputs.items():
        if a.check:
            if not path.exists() or path.read_text(encoding="utf-8") != content:
                stale.append(path.relative_to(ROOT))
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding="utf-8", newline="\n")
    if a.check:
        if stale:
            print(
                "gen_bindings: outputs out of date, run `npm run gen`: "
                + ", ".join(map(str, stale))
            )
            return 1
        print(f"gen_bindings: up to date ({len(funcs)} functions, {len(structs)} structs)")
        return 0
    by_header = {}
    for f in funcs:
        by_header[f["header"]] = by_header.get(f["header"], 0) + 1
    print(
        f"gen_bindings: {len(funcs)} functions from {len(by_header)} headers, {len(structs)} structs"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
