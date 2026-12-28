"""Command line interface for visasm."""

from __future__ import annotations

import argparse
import sys

from . import __version__
from .bolt import BoltError
from .hotspots.commands import cmd_hotspots
from .profile.commands import cmd_instrument, cmd_profile, cmd_report, cmd_run
from .web.server import cmd_serve


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="visasm",
        description=(
            "Visualize machine basic blocks with BOLT hotspot profiles."
        ),
    )
    p.add_argument("--version", action="version", version=f"visasm {__version__}")
    sub = p.add_subparsers(dest="cmd", required=True, title="commands", metavar="COMMAND")
    program_args_help = "Pass target program arguments after '--'."

    def common(sp):
        sp.add_argument(
            "--llvm-bin",
            help="LLVM bin directory (overrides PATH and LLVM_* lookup variables)",
        )
        sp.add_argument("-v", "--verbose", action="store_true")

    web = sub.add_parser("serve", help="Open the local browser workspace for BOLT Profile")
    web.add_argument("root", nargs="?", default=".", help="starting directory shown in the file browser")
    web.add_argument("--port", type=int, default=8765, help="loopback port (default: 8765, use 0 for automatic)")
    web.set_defaults(func=cmd_serve)

    pa = sub.add_parser(
        "profile",
        help="Build a BB hotspot report with BOLT",
        description="Instrument and run an ELF executable with BOLT, then visualize BB execution counts.",
        epilog=program_args_help,
    )
    pa.add_argument("binary", help="original ELF executable")
    pa.add_argument("-o", "--output", help="HTML output (default: visasm-output/profile/<binary>/report.html)")
    pa.add_argument("--json", help="also write the parsed model as JSON")
    pa.add_argument("--work-dir", "--workdir", help="directory for the instrumented ELF and fdata")
    pa.add_argument("--fdata-out", "--profile", help="path for the generated BOLT fdata")
    pa.add_argument("--function", "--func", dest="function_filter", help="filter report functions with BOLT --print-only")
    pa.add_argument("--no-source", action="store_true", help="skip DWARF source lines")
    pa.add_argument("--bolt-opt", action="append", help="extra llvm-bolt option")
    pa.add_argument("--title", help="report title")
    pa.add_argument(
        "--function-sensitivity",
        help="function-level precision sensitivity JSON to embed in the report",
    )
    common(pa)
    pa.set_defaults(func=cmd_profile)

    pi = sub.add_parser("instrument", help="BOLT hotspot workflow: insert counters")
    pi.add_argument("binary")
    pi.add_argument("-o", "--output", help="instrumented ELF (default: visasm-output/profile/<binary>/<binary>.inst)")
    pi.add_argument("--fdata-out", "--profile", help="path for the generated BOLT fdata")
    pi.add_argument("--bolt-opt", action="append", help="extra llvm-bolt option")
    common(pi)
    pi.set_defaults(func=cmd_instrument)

    pr = sub.add_parser(
        "run",
        help="BOLT hotspot workflow: run an instrumented binary",
        epilog=program_args_help,
    )
    pr.add_argument("binary")
    pr.add_argument("--expect-fdata", "--profile", help="verify this fdata file exists after the run")
    common(pr)
    pr.set_defaults(func=cmd_run)

    pp = sub.add_parser("report", help="BOLT hotspot workflow: render a CFG with optional profile counts")
    pp.add_argument("binary", help="original (non-instrumented) binary")
    pp.add_argument("--fdata", "--data", help="include BOLT hotspot counts from this file")
    pp.add_argument("-o", "--output", help="HTML output (default: visasm-output/profile/<binary>/report.html)")
    pp.add_argument("--json", help="also write the parsed model as JSON")
    pp.add_argument("--function", "--func", dest="function_filter", help="filter report functions with BOLT --print-only")
    pp.add_argument("--no-source", action="store_true", help="skip DWARF source lines")
    pp.add_argument("--title")
    pp.add_argument(
        "--function-sensitivity",
        help="function-level precision sensitivity JSON to embed in the report",
    )
    common(pp)
    pp.set_defaults(func=cmd_report)

    hs = sub.add_parser(
        "hotspots",
        help="Measure function-level precision sensitivity through Perci-Tuner",
        description=(
            "Build a high-precision baseline, lower one function at a time, "
            "and write function-level speedup/error measurements."
        ),
        epilog=program_args_help,
    )
    hs.add_argument("sources", nargs="+", help="C/C++ source files")
    hs.add_argument("-o", "--output", default="visasm-hotspots.json", help="output JSON path")
    hs.add_argument("--work-dir", help="persistent Perci-Tuner scratch directory")
    hs.add_argument("--compiler-command", default="clang", help="compiler command prefix")
    hs.add_argument(
        "--compile-flag",
        action="append",
        help="compiler/linker flag passed through to Perci-Tuner; repeat as needed",
    )
    hs.add_argument("--include-dir", action="append", help="include directory")
    hs.add_argument("--run-arg", action="append", help="argument passed to the target program")
    hs.add_argument("--run-cwd", help="working directory used when running generated binaries")
    hs.add_argument(
        "--baseline",
        choices=("long-double", "long-double-values", "source"),
        default="long-double",
        help="baseline precision (falls back safely when a mode cannot run)",
    )
    hs.add_argument("--runs", type=int, default=3, help="measured runs per variant")
    hs.add_argument("--warmups", type=int, default=1, help="unmeasured warmup runs")
    hs.add_argument("--timeout", type=float, default=300.0, help="per-run timeout in seconds")
    hs.add_argument(
        "--best-effort",
        action="store_true",
        help="write an error JSON and exit zero if preprocessing cannot run",
    )
    common(hs)
    hs.set_defaults(func=cmd_hotspots)

    return p


def main(argv: Optional[list[str]] = None) -> int:
    if argv is None:
        argv = sys.argv[1:]

    # Everything after "--" belongs to the profiled program.
    program_args: list[str] = []
    if "--" in argv:
        split = argv.index("--")
        argv, program_args = argv[:split], argv[split + 1 :]

    parser = build_parser()
    args, extra = parser.parse_known_args(argv)
    if extra:
        if args.cmd not in ("run", "profile", "hotspots"):
            parser.error(f"unrecognized arguments: {' '.join(extra)}")
        program_args = extra + program_args
    args.program_args = program_args
    try:
        return args.func(args)
    except BoltError as exc:
        print(f"visasm: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
