"""CLI command for function-level precision sensitivity preprocessing."""

from __future__ import annotations

import json
import shlex
import sys
import tempfile
from pathlib import Path

from .engine import HotspotOptions, analyze_function_hotspots


def cmd_hotspots(args) -> int:
    work_dir = (
        Path(args.work_dir).expanduser().resolve()
        if args.work_dir
        else Path(tempfile.mkdtemp(prefix="visasm-hotspots-")).resolve()
    )
    flags = args.compile_flag if args.compile_flag is not None else ["-O2", "-lm"]
    try:
        result = analyze_function_hotspots(
            HotspotOptions(
                sources=tuple(Path(item) for item in args.sources),
                work_dir=work_dir,
                compiler_command=tuple(shlex.split(args.compiler_command)),
                compile_flags=tuple(flags),
                include_dirs=tuple(Path(item) for item in (args.include_dir or [])),
                run_args=tuple([*(args.run_arg or []), *(getattr(args, "program_args", []) or [])]),
                baseline=args.baseline,
                runs=args.runs,
                warmups=args.warmups,
                timeout=args.timeout,
                run_cwd=Path(args.run_cwd) if args.run_cwd else None,
                llvm_bin=args.llvm_bin,
            )
        )
    except Exception as exc:
        result = {
            "status": "error",
            "error": str(exc),
            "baseline_mode": args.baseline,
            "rows": [],
            "all_double": None,
        }
        print(f"visasm: function hotspots: {exc}", file=sys.stderr)
        output = Path(args.output).expanduser()
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
        return 0 if args.best_effort else 2

    output = Path(args.output).expanduser()
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    ok = sum(row.get("status") == "OK" for row in result.get("rows") or [])
    print(f"hotspots            : {output}")
    print(f"baseline            : {result.get('baseline_mode')}")
    print(f"functions measured  : {ok}/{len(result.get('rows') or [])}")
    if result.get("status") == "error":
        print(
            f"visasm: function hotspots: {result.get('error')}",
            file=sys.stderr,
        )
        return 0 if args.best_effort else 1
    return 0
