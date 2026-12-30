"""Helpers for running Perci-Tuner from the visasm Profile workspace."""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import shutil
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable, Optional


ALGORITHMS = {
    "PEDD": ("-algorithm=pedd",),
    "DD": ("-algorithm=dd",),
    "HIDD": ("-algorithm=hidd",),
    "RDD": ("-algorithm=dd", "-enable-reorder"),
    "RDD_fast": ("-algorithm=dd", "-enable-reorder", "-rdd-fast"),
}
_ALGORITHM_LOOKUP = {name.casefold(): name for name in ALGORITHMS}
_ALIAS_SUFFIX_RE = re.compile(r"\(\*\d+\)$")
_INSTANCE_SUFFIX_RE = re.compile(r"/\d+$")
_DEFAULT_SEARCH_RANGE = (128, 64, 32, 16)
_SEARCH_RANGE_WIDTHS = {16, 32, 64, 128}


def normalize_algorithm(value: str) -> str:
    key = _ALGORITHM_LOOKUP.get(str(value or "").strip().casefold())
    if key is None:
        raise ValueError(
            "Unsupported Perci-Tuner search algorithm: "
            f"{value!r} (expected PEDD, DD, HIDD, RDD, or RDD_fast)"
        )
    return key


def normalize_function_name(value: object) -> str:
    name = str(value or "").strip()
    while True:
        updated = _INSTANCE_SUFFIX_RE.sub("", _ALIAS_SUFFIX_RE.sub("", name))
        if updated == name:
            return name
        name = updated


@dataclass(frozen=True)
class PerciSearchOptions:
    threshold: float
    repeat: int = 1
    timeout: float = 1.5
    time_mode: str = "program"
    search_range: tuple[int, ...] = _DEFAULT_SEARCH_RANGE
    shuffled: bool = False
    mxp: bool = False
    fp128_to_dd: bool = False
    mix_binop: bool = False
    refresh_preprocess: bool = False


def _float_option(
    raw: dict,
    name: str,
    *,
    default: Optional[float] = None,
    required: bool = False,
) -> float:
    value = raw.get(name)
    if value is None or (isinstance(value, str) and not value.strip()):
        if required:
            raise ValueError(f"Perci-Tuner {name.replace('_', ' ')} is required")
        assert default is not None
        return default
    if isinstance(value, bool):
        raise ValueError(f"Perci-Tuner {name} must be a number")
    try:
        number = float(value)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"Perci-Tuner {name} must be a number") from exc
    if not math.isfinite(number) or number <= 0:
        raise ValueError(f"Perci-Tuner {name} must be a positive finite number")
    return number


def _int_option(raw: dict, name: str, default: int) -> int:
    value = raw.get(name, default)
    if isinstance(value, bool):
        raise ValueError(f"Perci-Tuner {name} must be a positive integer")
    if isinstance(value, int):
        number = value
    elif isinstance(value, str) and re.fullmatch(r"[+-]?\d+", value.strip()):
        number = int(value)
    else:
        raise ValueError(f"Perci-Tuner {name} must be a positive integer")
    if number < 1:
        raise ValueError(f"Perci-Tuner {name} must be at least 1")
    return number


def _bool_option(raw: dict, name: str, default: bool = False) -> bool:
    value = raw.get(name, default)
    if not isinstance(value, bool):
        raise ValueError(f"Perci-Tuner {name} must be true or false")
    return value


def normalize_search_options(value: object) -> PerciSearchOptions:
    if isinstance(value, PerciSearchOptions):
        return value
    if value is None:
        raise ValueError("Perci-Tuner error threshold is required")
    if not isinstance(value, dict):
        raise ValueError("Perci-Tuner search options must be an object")

    threshold = _float_option(value, "threshold", required=True)
    repeat = _int_option(value, "repeat", 1)
    timeout = _float_option(value, "timeout", default=1.5)

    time_mode = value.get("time_mode", "program")
    if not isinstance(time_mode, str) or time_mode.strip().lower() not in ("program", "kernel"):
        raise ValueError("Perci-Tuner time_mode must be 'program' or 'kernel'")
    time_mode = time_mode.strip().lower()

    raw_range = value.get("search_range", _DEFAULT_SEARCH_RANGE)
    if isinstance(raw_range, str):
        range_items = raw_range.split(",")
    elif isinstance(raw_range, (list, tuple)):
        range_items = list(raw_range)
    else:
        raise ValueError("Perci-Tuner search_range must be a list or comma-separated string")
    search_range: list[int] = []
    for item in range_items:
        if isinstance(item, bool):
            raise ValueError("Perci-Tuner search_range values must be 16, 32, 64, or 128")
        token = str(item).strip()
        if not token:
            continue
        if token not in {str(width) for width in _SEARCH_RANGE_WIDTHS}:
            raise ValueError("Perci-Tuner search_range values must be 16, 32, 64, or 128")
        width = int(token)
        if width not in search_range:
            search_range.append(width)
    if not search_range:
        raise ValueError("Perci-Tuner search_range requires at least one precision width")

    fp128_to_dd = _bool_option(value, "fp128_to_dd")
    mix_requested = _bool_option(value, "mix_binop", True)
    return PerciSearchOptions(
        threshold=threshold,
        repeat=repeat,
        timeout=timeout,
        time_mode=time_mode,
        search_range=tuple(search_range),
        shuffled=_bool_option(value, "shuffled"),
        mxp=_bool_option(value, "mxp"),
        fp128_to_dd=fp128_to_dd,
        mix_binop=fp128_to_dd and mix_requested,
        refresh_preprocess=_bool_option(value, "refresh_preprocess"),
    )


def perci_function_names(function: dict) -> list[str]:
    names: list[str] = []
    for key in ("display", "raw_name", "name"):
        name = normalize_function_name(function.get(key))
        if name and name not in names:
            names.append(name)
    return names


def select_function_names(payload: dict, identifiers: Iterable[str]) -> list[str]:
    by_identifier: dict[str, dict] = {}
    for function in payload.get("functions") or []:
        for key in ("raw_name", "display", "name"):
            value = function.get(key)
            if isinstance(value, str) and value:
                by_identifier.setdefault(value, function)

    selected: list[str] = []
    matched = False
    for identifier in identifiers:
        function = by_identifier.get(str(identifier))
        if function is None:
            continue
        matched = True
        for name in perci_function_names(function):
            if name not in selected:
                selected.append(name)
    if not matched or not selected:
        raise ValueError("None of the selected functions are present in this Profile report")
    return selected


def find_perci_root() -> Path:
    candidates: list[Path] = []
    configured = os.environ.get("PERCI_TUNER")
    if configured:
        candidates.append(Path(configured).expanduser())
    candidates.append(Path.home() / "perci-tuner")
    for candidate in candidates:
        if (candidate / "scripts" / "run.sh").is_file():
            return candidate.resolve()
    raise ValueError(
        "Perci-Tuner was not found; expected ~/perci-tuner or PERCI_TUNER"
    )


def _resolve_from(value: str, cwd: Path) -> Path:
    path = Path(value).expanduser()
    return path.resolve() if path.is_absolute() else (cwd / path).resolve()


def _take_flag_value(flags: list[str], index: int, prefix: str) -> tuple[Optional[str], int]:
    token = flags[index]
    if token == prefix:
        if index + 1 < len(flags):
            return flags[index + 1], index + 2
        return None, index + 1
    if token.startswith(prefix):
        return token[len(prefix):], index + 1
    return None, index


def _build_perci_flags(
    flags: Iterable[str],
    original_cwd: Path,
    include_dirs: list[Path],
) -> list[str]:
    raw = list(flags)
    result: list[str] = []
    index = 0
    while index < len(raw):
        flag = raw[index]
        if flag == "-I" or flag.startswith("-I"):
            value, index = _take_flag_value(raw, index, "-I")
            if value:
                directory = _resolve_from(value, original_cwd)
                if directory not in include_dirs:
                    include_dirs.append(directory)
            continue
        if flag == "-L" or flag.startswith("-L"):
            value, index = _take_flag_value(raw, index, "-L")
            if value:
                result.append("-L" + str(_resolve_from(value, original_cwd)))
            continue
        if flag.startswith("-l") or flag.startswith("-O"):
            result.append(flag)
        index += 1

    for directory in include_dirs:
        token = "-I" + str(directory)
        if token not in result:
            result.append(token)
    return result


def _resolve_run_arguments(arguments: Iterable[str], original_cwd: Path) -> list[str]:
    resolved: list[str] = []
    for argument in arguments:
        candidate = Path(argument)
        if not candidate.is_absolute():
            path = (original_cwd / candidate).resolve()
            if path.exists():
                resolved.append(str(path))
                continue
        resolved.append(str(argument))
    return resolved


@dataclass
class PreparedPerci:
    commands: list[list[str]]
    cwd: Path
    extra_env: dict[str, str]
    metadata: dict


def prepare_perci_commands(
    *,
    perci_root: Path,
    work_dir: Path,
    sources: Iterable[Path],
    header_dirs: Iterable[Path],
    flags: Iterable[str],
    arguments: Iterable[str],
    original_cwd: Path,
    compiler: Optional[list[str]],
    functions: Iterable[str],
    algorithm: str,
    search_options: object,
) -> PreparedPerci:
    algorithm = normalize_algorithm(algorithm)
    search = normalize_search_options(search_options)
    if search.refresh_preprocess and algorithm not in ("RDD", "RDD_fast"):
        raise ValueError(
            "Perci-Tuner refresh preprocessing is only available for RDD and RDD_fast"
        )
    selected = []
    for function in functions:
        name = normalize_function_name(function)
        if name and name not in selected:
            selected.append(name)
    if not selected:
        raise ValueError("Select at least one function")

    source_paths = [Path(source).expanduser().resolve() for source in sources]
    if not source_paths:
        raise ValueError("Perci-Tuner requires at least one C/C++ source file")
    missing = [str(source) for source in source_paths if not source.is_file()]
    if missing:
        raise ValueError("Source files are no longer available: " + ", ".join(missing))

    perci_dir = work_dir / "perci"
    stage_dir = perci_dir / "sources"
    stage_dir.mkdir(parents=True, exist_ok=True)
    staged_sources: list[Path] = []
    used_names: set[str] = set()
    for index, source in enumerate(source_paths):
        name = source.name
        if name in used_names:
            name = f"{index:02d}_{name}"
        used_names.add(name)
        staged = stage_dir / name
        shutil.copy2(source, staged)
        staged_sources.append(staged)

    include_dirs: list[Path] = []

    def add_include_dir(path: Path | str) -> None:
        directory = _resolve_from(str(path), original_cwd)
        if directory not in include_dirs:
            include_dirs.append(directory)

    add_include_dir(original_cwd)
    for source in source_paths:
        add_include_dir(source.parent)
    for header_dir in header_dirs:
        add_include_dir(header_dir)

    perci_flags = _build_perci_flags(flags, original_cwd, include_dirs)
    run_args = _resolve_run_arguments(arguments, original_cwd)

    scripts = perci_root / "scripts"
    run_sh = scripts / "run.sh"
    if not run_sh.is_file():
        raise ValueError(f"Perci-Tuner run.sh was not found: {run_sh}")

    config_path = perci_dir / "config.json"
    preprocess_config_path = perci_dir / "preprocess-config.json"
    runtime_flags = [
        "-mix-binop=" + ("true" if search.mix_binop else "false"),
    ]
    if search.mxp:
        runtime_flags.insert(0, "-mxp")
    if search.fp128_to_dd:
        runtime_flags.insert(1, "-fp128todd")

    commands: list[list[str]] = [
        [
            "sh", str(run_sh), "print-config",
            *runtime_flags,
            *perci_flags,
            *(str(source) for source in staged_sources),
        ],
        [
            sys.executable, "-m", "visasm.perci", "filter-config",
            "--config", str(config_path),
            "--full-copy", str(preprocess_config_path),
            *(item for name in selected for item in ("--function", name)),
        ],
    ]

    partition_arg: Optional[str] = None
    if algorithm == "HIDD":
        preprocess = scripts / "hifptuner_preprocess.py"
        if not preprocess.is_file():
            raise ValueError(f"HiFPTuner preprocess script was not found: {preprocess}")
        hi_dir = perci_dir / "hifptuner"
        preprocess_cmd = [
            sys.executable, str(preprocess),
            "--case-dir", str(perci_dir),
            "--out-dir", str(hi_dir),
        ]
        for source in staged_sources:
            preprocess_cmd.extend(["--source", str(source)])
        for directory in include_dirs:
            preprocess_cmd.extend(["--include-dir", str(directory)])
        for argument in run_args:
            preprocess_cmd.extend(["--run-arg", argument])
        commands.append(preprocess_cmd)
        partition_arg = f"-partition={hi_dir / 'sorted_partition.json'}"

    search_cmd = [
        "sh", str(run_sh), "search-optimize", "-refresh-config=false",
        *ALGORITHMS[algorithm],
        *runtime_flags,
        "-thres=" + format(search.threshold, ".15g"),
        f"-repeat={search.repeat}",
        "-timeout=" + format(search.timeout, ".15g"),
        f"-time-mode={search.time_mode}",
        "-search-range=" + ",".join(str(width) for width in search.search_range),
    ]
    if search.shuffled:
        search_cmd.append("-shuffled")
    if search.refresh_preprocess:
        search_cmd.append("-refresh-preprocess")
    if partition_arg:
        search_cmd.append(partition_arg)
    search_cmd.extend(f"-arg={argument}" for argument in run_args)
    search_cmd.extend(perci_flags)
    search_cmd.extend(str(source) for source in staged_sources)
    commands.append(search_cmd)

    extra_env = {"PERCI_TUNER": str(perci_root)}
    if algorithm in ("RDD", "RDD_fast"):
        extra_env["VISASM_PREPROCESS_CONFIG"] = str(preprocess_config_path)
    if compiler:
        compiler_path = Path(compiler[0]).expanduser()
        if compiler_path.is_file():
            current_path = os.environ.get("PATH", "")
            extra_env["PATH"] = str(compiler_path.parent) + (
                os.pathsep + current_path if current_path else ""
            )

    return PreparedPerci(
        commands=commands,
        cwd=perci_dir,
        extra_env=extra_env,
        metadata={
            "algorithm": algorithm,
            "functions": selected,
            "work_dir": str(perci_dir),
            "config": str(config_path),
            "preprocess_config": str(preprocess_config_path),
            "search_options": {
                "threshold": search.threshold,
                "repeat": search.repeat,
                "timeout": search.timeout,
                "time_mode": search.time_mode,
                "search_range": list(search.search_range),
                "shuffled": search.shuffled,
                "mxp": search.mxp,
                "fp128_to_dd": search.fp128_to_dd,
                "mix_binop": search.mix_binop,
                "refresh_preprocess": search.refresh_preprocess,
            },
        },
    )


def filter_config(
    config_path: Path,
    functions: Iterable[str],
    full_copy: Optional[Path] = None,
) -> dict:
    if not config_path.is_file():
        raise ValueError(f"Perci-Tuner did not generate {config_path}")
    wanted = {normalize_function_name(name) for name in functions if name}
    data = json.loads(config_path.read_text(encoding="utf-8"))
    if full_copy is not None:
        full_copy.parent.mkdir(parents=True, exist_ok=True)
        full_copy.write_text(json.dumps(data, indent=4) + "\n", encoding="utf-8")
    for section in ("local", "calls"):
        entries = data.get(section)
        if isinstance(entries, dict):
            data[section] = {
                key: value
                for key, value in entries.items()
                if normalize_function_name(key) in wanted
            }
    config_path.write_text(json.dumps(data, indent=4) + "\n", encoding="utf-8")
    local_count = len(data.get("local") or {}) if isinstance(data.get("local"), dict) else 0
    calls_count = len(data.get("calls") or {}) if isinstance(data.get("calls"), dict) else 0
    print(
        f">>> VISASM: filtered Perci-Tuner config to "
        f"{local_count} local and {calls_count} call entries"
    )
    return data


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(prog="visasm.perci")
    subparsers = parser.add_subparsers(dest="command", required=True)
    filter_parser = subparsers.add_parser("filter-config")
    filter_parser.add_argument("--config", required=True)
    filter_parser.add_argument("--full-copy")
    filter_parser.add_argument("--function", action="append", required=True)
    args = parser.parse_args(argv)
    if args.command == "filter-config":
        filter_config(
            Path(args.config),
            args.function,
            Path(args.full_copy) if args.full_copy else None,
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
