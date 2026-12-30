"""Function-level precision sensitivity through Perci-Tuner scripts.

This module treats Perci-Tuner as the compiler/config backend:

1. ``run.sh print-config`` discovers adjustable floating-point elements.
2. ``run.sh change-by-config`` builds an all-long-double baseline and then one
   variant per function by lowering only that function's local variables and
   math calls to double.
3. Each generated executable is measured, producing speedup and relative-error
   data for a function-level precision hotspot map.

An all-double reference is measured as well so reports can render the same
reference line used by Perci-Tuner's Reordered-DD preprocessing plot.
"""

from __future__ import annotations

import copy
import json
import math
import os
import re
import shlex
import shutil
import statistics
import subprocess
import time
from dataclasses import dataclass, replace
from decimal import Decimal, InvalidOperation
from fractions import Fraction
from pathlib import Path
from typing import Optional, Sequence

from ..perci.runner import find_perci_root


FLOAT_TYPE_RE = re.compile(r"\b(?:long double|double|float|__fp16)\b")
LAST_NUMBER_RE = re.compile(
    r"([-+]?0x[0-9a-fA-F]+\.?[0-9a-fA-F]*(?:[pP][-+]?\d+)?"
    r"|[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?"
    r"|[-+]?(?:nan|inf(?:inity)?))\s*$",
    re.IGNORECASE,
)
MATH_BASES = {
    "sin", "cos", "tan", "asin", "acos", "atan", "sinh", "cosh", "tanh",
    "exp", "log", "exp2", "log2", "log10", "sqrt", "cbrt", "pow", "hypot",
    "fabs", "round", "fmod", "atan2", "erf", "tgamma",
}
CXX_SOURCE_SUFFIXES = {".cc", ".cpp", ".cxx", ".c++", ".C"}
_BOTH_STAGE_FLAG_PREFIXES = (
    "-fopenmp", "-fsanitize=", "-flto", "-fprofile", "-fcoverage",
    "-stdlib=", "-rtlib=", "-march=", "-mcpu=", "-mtune=", "-mfpu=",
    "--target=", "--sysroot=", "-B",
)
_BOTH_STAGE_FLAG_NAMES = {"-pthread", "-m32", "-m64"}
_LINK_ONLY_FLAG_PREFIXES = (
    "-static", "-shared", "-rdynamic", "-nostdlib", "-nodefaultlibs", "-fuse-ld=",
)
_LINK_ONLY_FLAG_NAMES = {"-r"}
_PAIRED_BOTH_FLAGS = {"-target", "-isysroot"}


class FunctionHotspotError(RuntimeError):
    """A user-facing function precision analysis error."""


@dataclass(frozen=True)
class HotspotOptions:
    sources: tuple[Path, ...]
    work_dir: Path
    compiler_command: tuple[str, ...] = ("clang",)
    compile_flags: tuple[str, ...] = ()
    include_dirs: tuple[Path, ...] = ()
    run_args: tuple[str, ...] = ()
    baseline: str = "long-double"
    runs: int = 3
    warmups: int = 1
    timeout: float = 300.0
    run_cwd: Optional[Path] = None
    perci_root: Optional[Path] = None
    llvm_bin: Optional[str] = None


@dataclass
class RunMeasurement:
    seconds: float
    result: str
    stdout: str
    stderr: str
    samples: list[float]


@dataclass(frozen=True)
class PerciInvocation:
    root: Path
    run_script: Path
    env: dict[str, str]
    flags: tuple[str, ...]
    sources: tuple[Path, ...]


def is_float_type(type_name: object) -> bool:
    return bool(FLOAT_TYPE_RE.search(str(type_name)))


def change_type_precision(type_name: object, precision: str) -> str:
    text = str(type_name)
    if not is_float_type(text):
        return text
    return FLOAT_TYPE_RE.sub(precision, text, count=1)


def math_base(function_name: object) -> Optional[str]:
    name = str(function_name).strip()
    if name in MATH_BASES:
        return name
    if name.endswith(("f", "l")) and name[:-1] in MATH_BASES:
        return name[:-1]
    return None


def math_name_for_precision(function_name: object, precision: str) -> str:
    name = str(function_name)
    base = math_base(name)
    if base is None:
        return name
    if precision in ("float", "__fp16"):
        return base + "f"
    if precision == "long double":
        return base + "l"
    return base


def set_config_precision(
    config: dict,
    precision: str,
    *,
    preserve_storage_declarations: bool = False,
) -> dict:
    updated = copy.deepcopy(config)

    def change(value: object) -> str:
        text = str(value or "")
        if preserve_storage_declarations and any(marker in text for marker in ("*", "[")):
            return text
        return change_type_precision(text, precision)

    for item in updated.get("global") or []:
        item["type"] = change(item.get("type"))
    for section in ("local", "structs"):
        for items in (updated.get(section) or {}).values():
            for item in items or []:
                item["type"] = change(item.get("type"))
    for calls in (updated.get("calls") or {}).values():
        for call in calls or []:
            call["type"] = math_name_for_precision(call.get("type"), precision)
    return updated


def set_function_precision(config: dict, function: str, precision: str) -> dict:
    updated = copy.deepcopy(config)
    for item in (updated.get("local") or {}).get(function, []) or []:
        item["type"] = change_type_precision(item.get("type"), precision)
    for call in (updated.get("calls") or {}).get(function, []) or []:
        call["type"] = math_name_for_precision(call.get("type"), precision)
    return updated


def function_element_counts(config: dict, function: str) -> tuple[int, int]:
    local = (config.get("local") or {}).get(function, []) or []
    calls = (config.get("calls") or {}).get(function, []) or []
    variables = sum(is_float_type(item.get("type")) for item in local)
    math_calls = sum(math_base(call.get("type")) is not None for call in calls)
    return variables, math_calls


def config_element_counts(config: dict) -> tuple[int, int]:
    variables = sum(
        is_float_type(item.get("type"))
        for item in config.get("global") or []
    )
    for section in ("local", "structs"):
        for items in (config.get(section) or {}).values():
            variables += sum(is_float_type(item.get("type")) for item in items or [])
    math_calls = sum(
        math_base(call.get("type")) is not None
        for calls in (config.get("calls") or {}).values()
        for call in calls or []
    )
    return variables, math_calls


def discover_functions(config: dict) -> list[str]:
    names = set((config.get("local") or {}).keys())
    names.update((config.get("calls") or {}).keys())
    result = []
    for name in sorted(names):
        variables, calls = function_element_counts(config, name)
        if variables + calls:
            result.append(name)
    return result


def _read_json(path: Path) -> dict:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, ValueError) as exc:
        raise FunctionHotspotError(f"cannot read JSON {path}: {exc}") from exc
    if not isinstance(value, dict):
        raise FunctionHotspotError(f"expected JSON object in {path}")
    return value


def _write_json(path: Path, value: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")


def _resolved_compiler_command(command: Sequence[str]) -> tuple[str, ...]:
    resolved = []
    for token in command:
        if not token or token.startswith("-"):
            raise FunctionHotspotError(
                "compiler command must be an executable prefix without compiler flags"
            )
        candidate = Path(token).expanduser()
        if candidate.parent != Path(".") or os.path.sep in token:
            if not candidate.is_file():
                raise FunctionHotspotError(f"compiler executable not found: {token}")
            resolved.append(str(candidate.absolute()))
            continue
        found = shutil.which(token)
        if found is None:
            raise FunctionHotspotError(f"compiler executable not found: {token}")
        resolved.append(str(Path(found).absolute()))
    if not resolved:
        raise FunctionHotspotError("compiler command is empty")
    return tuple(resolved)


def _is_bolt_relocation_flag(token: str) -> bool:
    if not token.startswith("-Wl,"):
        return False
    return any(part.lstrip("-") == "q" for part in token[4:].split(","))


def _compiler_passthrough_flags(
    flags: Sequence[str],
) -> tuple[tuple[str, ...], tuple[str, ...]]:
    """Map compiler options to the appropriate wrapper invocation."""
    raw = list(flags)
    compile_flags: list[str] = []
    link_flags: list[str] = []
    index = 0
    while index < len(raw):
        token = raw[index]
        if token in ("-o", "-c", "-S", "-E"):
            index += 2 if index + 1 < len(raw) else 1
            continue
        if token in ("-I", "-L", "-l"):
            value = raw[index + 1] if index + 1 < len(raw) else None
            if value is not None:
                if token == "-I":
                    compile_flags.append("-I" + str(Path(value).expanduser().resolve()))
                else:
                    link_flags.append(token + value)
            index += 2 if value is not None else 1
            continue
        if token.startswith("-I"):
            compile_flags.append("-I" + str(Path(token[2:]).expanduser().resolve()))
            index += 1
            continue
        if token.startswith("-L"):
            link_flags.append("-L" + str(Path(token[2:]).expanduser().resolve()))
            index += 1
            continue
        if token.startswith("-l"):
            link_flags.append(token)
            index += 1
            continue
        if token.startswith("-O"):
            link_flags.append(token)
            index += 1
            continue
        if token.startswith("-g"):
            index += 1
            continue
        if _is_bolt_relocation_flag(token):
            index += 1
            continue
        if token in _PAIRED_BOTH_FLAGS:
            pair = raw[index:index + 2]
            compile_flags.extend(pair)
            link_flags.extend(pair)
            index += len(pair)
            continue
        if token == "-Xlinker":
            pair = raw[index:index + 2]
            link_flags.extend(pair)
            index += len(pair)
            continue
        if token.startswith("-Wl,"):
            link_flags.append(token)
        elif token in _BOTH_STAGE_FLAG_NAMES or token.startswith(_BOTH_STAGE_FLAG_PREFIXES):
            compile_flags.append(token)
            link_flags.append(token)
        elif token in _LINK_ONLY_FLAG_NAMES or token.startswith(_LINK_ONLY_FLAG_PREFIXES):
            link_flags.append(token)
        else:
            compile_flags.append(token)
        index += 1
    return tuple(compile_flags), tuple(link_flags)


def _compiler_wrapper(
    compiler: Sequence[str],
    compile_flags: Sequence[str],
    link_flags: Sequence[str],
    directory: Path,
) -> Path:
    wrapper_dir = directory / "toolchain"
    wrapper_dir.mkdir(parents=True, exist_ok=True)
    wrapper = wrapper_dir / "clang"
    compiler_command = shlex.join(compiler)
    compile_suffix = (" " + shlex.join(compile_flags)) if compile_flags else ""
    link_suffix = (" " + shlex.join(link_flags)) if link_flags else ""
    wrapper.write_text(
        "#!/bin/sh\n"
        'if [ "$#" -eq 1 ] && [ "$1" = "--version" ]; then\n'
        f'  exec {compiler_command} "$@"\n'
        "fi\n"
        "target_link=false\n"
        "for argument in \"$@\"; do\n"
        '  case "$argument" in\n'
        '    -emit-llvm)\n'
        f'      exec {compiler_command} "$@"{compile_suffix}\n'
        "      ;;\n"
        "    output.bc|changed_output.bc|*/output.bc|*/changed_output.bc)\n"
        "      target_link=true\n"
        "      ;;\n"
        "  esac\n"
        "done\n"
        'if [ "$target_link" = true ]; then\n'
        f'  exec {compiler_command} "$@"{link_suffix}\n'
        "fi\n"
        f'exec {compiler_command} "$@"\n',
        encoding="utf-8",
    )
    wrapper.chmod(0o755)
    return wrapper_dir


def _uses_cxx(compiler_command: Sequence[str], sources: Sequence[Path]) -> bool:
    return any(path.suffix in CXX_SOURCE_SUFFIXES for path in sources) or any(
        "++" in Path(token).name for token in compiler_command
    )


def _invocation(options: HotspotOptions) -> PerciInvocation:
    if options.baseline not in ("long-double", "long-double-values", "source"):
        raise FunctionHotspotError(f"unsupported baseline: {options.baseline}")
    if options.runs < 1 or options.warmups < 0 or options.timeout <= 0:
        raise FunctionHotspotError("runs and timeout must be positive; warmups must be >= 0")
    sources = tuple(path.expanduser().resolve() for path in options.sources)
    if not sources:
        raise FunctionHotspotError("at least one source file is required")
    missing = [str(path) for path in sources if not path.is_file()]
    if missing:
        raise FunctionHotspotError("source files not found: " + ", ".join(missing))

    root = (
        options.perci_root.expanduser().resolve()
        if options.perci_root is not None
        else find_perci_root()
    )
    run_script = root / "scripts" / "run.sh"
    if not run_script.is_file():
        raise FunctionHotspotError(f"Perci-Tuner run.sh not found: {run_script}")

    compiler = _resolved_compiler_command(options.compiler_command or ("clang",))
    compiler_path = Path(compiler[-1]) if compiler else None
    compile_overrides, link_overrides = _compiler_passthrough_flags(
        options.compile_flags
    )
    compile_flags = list(compile_overrides)
    link_flags = list(link_overrides)
    compile_flags.extend(
        "-I" + str(path.expanduser().resolve()) for path in options.include_dirs
    )
    if not any(re.fullmatch(r"-O(?:[0-3sgz]|fast)?", flag) for flag in link_flags):
        link_flags.append("-O2")
    if "-lm" not in link_flags:
        link_flags.append("-lm")
    suppresses_cxx_runtime = any(
        flag.startswith("-stdlib=") or flag in ("-nostdlib", "-nodefaultlibs")
        for flag in link_flags
    )
    if (
        _uses_cxx(options.compiler_command or ("clang",), sources)
        and not suppresses_cxx_runtime
    ):
        link_flags.append("-lstdc++")
    wrapper_dir = _compiler_wrapper(
        compiler,
        tuple(dict.fromkeys(compile_flags)),
        tuple(dict.fromkeys(link_flags)),
        options.work_dir,
    )
    env = dict(os.environ)
    env["PERCI_TUNER"] = str(root)
    path_parts = [str(wrapper_dir)]
    if options.llvm_bin:
        llvm_bin = str(Path(options.llvm_bin).expanduser().resolve())
        path_parts.append(llvm_bin)
    if compiler_path is not None:
        path_parts.append(str(compiler_path.parent))
    current = env.get("PATH", "")
    if current:
        path_parts.append(current)
    env["PATH"] = os.pathsep.join(path_parts)
    return PerciInvocation(
        root=root,
        run_script=run_script,
        env=env,
        flags=(),
        sources=sources,
    )


def _run_perci(
    invocation: PerciInvocation,
    mode: str,
    extra: Sequence[str],
    cwd: Path,
) -> subprocess.CompletedProcess:
    command = ["sh", str(invocation.run_script), mode, *extra, *map(str, invocation.sources)]
    try:
        completed = subprocess.run(
            command,
            cwd=cwd,
            env=invocation.env,
            text=True,
            encoding="utf-8",
            errors="replace",
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
    except OSError as exc:
        raise FunctionHotspotError(
            f"could not run Perci-Tuner: {' '.join(command)}: {exc}"
        ) from exc
    if completed.returncode != 0:
        detail = (completed.stderr or completed.stdout or "").strip()
        if len(detail) > 4000:
            detail = detail[-4000:]
        raise FunctionHotspotError(
            f"Perci-Tuner {mode} failed ({completed.returncode})\n"
            f"{detail or '(no diagnostic output)'}"
        )
    return completed


def _generate_config(
    invocation: PerciInvocation,
    work_dir: Path,
) -> Path:
    _run_perci(invocation, "print-config", invocation.flags, work_dir)
    config = work_dir / "config.json"
    if not config.is_file():
        raise FunctionHotspotError("Perci-Tuner print-config produced no config.json")
    return config


def _change_by_config(
    invocation: PerciInvocation,
    config: Path,
    cwd: Path,
) -> Path:
    _run_perci(
        invocation,
        "change-by-config",
        [f"-target={config}", *invocation.flags],
        cwd,
    )
    executable = cwd / "changed_output"
    if not executable.is_file():
        raise FunctionHotspotError(
            "Perci-Tuner change-by-config produced no changed_output executable"
        )
    return executable


def _parse_final_result(stdout: str) -> Optional[str]:
    lines = [line.strip() for line in stdout.splitlines() if line.strip()]
    if not lines:
        return None
    match = LAST_NUMBER_RE.search(lines[-1])
    return match.group(1) if match else None


def _normalize_result(result: str) -> str:
    value = result.strip()
    lowered = value.lower()
    if "nan" in lowered:
        return "nan"
    if lowered.lstrip("+-") in {"inf", "infinity"}:
        return "-inf" if lowered.startswith("-") else "inf"
    return value


def decimal_output_value(value: str) -> Decimal:
    text = value.strip().rstrip("lL")
    if not text.lower().startswith(("0x", "-0x", "+0x")):
        return Decimal(text)
    sign = Decimal(-1 if text.startswith("-") else 1)
    if text.startswith(("-", "+")):
        text = text[1:]
    mantissa_text, separator, exponent_text = text.lower().partition("p")
    mantissa_text = mantissa_text[2:]
    if "." in mantissa_text:
        integer_text, fraction_text = mantissa_text.split(".", 1)
    else:
        integer_text, fraction_text = mantissa_text, ""
    mantissa = int((integer_text or "0") + fraction_text, 16)
    exponent = int(exponent_text) if separator else 0
    exponent -= 4 * len(fraction_text)
    return sign * Decimal(mantissa) * (Decimal(2) ** exponent)


def _exact_output_value(value: str) -> Fraction:
    """Parse a program result into an exact rational value."""
    text = value.strip().rstrip("lL")
    if not text.lower().startswith(("0x", "-0x", "+0x")):
        return Fraction(Decimal(text))
    sign = Fraction(-1 if text.startswith("-") else 1)
    if text.startswith(("-", "+")):
        text = text[1:]
    mantissa_text, separator, exponent_text = text.lower().partition("p")
    mantissa_text = mantissa_text[2:]
    if "." in mantissa_text:
        integer_text, fraction_text = mantissa_text.split(".", 1)
    else:
        integer_text, fraction_text = mantissa_text, ""
    mantissa = int((integer_text or "0") + fraction_text, 16)
    exponent = int(exponent_text) if separator else 0
    exponent -= 4 * len(fraction_text)
    return sign * Fraction(mantissa, 1) * (Fraction(2, 1) ** exponent)


def relative_error(new_result: str, baseline_result: str) -> float:
    new_result = _normalize_result(new_result)
    baseline_result = _normalize_result(baseline_result)
    if new_result in {"nan", "inf", "-inf"} or baseline_result in {"nan", "inf", "-inf"}:
        return math.nan if "nan" in (new_result, baseline_result) else math.inf
    try:
        new_value = _exact_output_value(new_result)
        base_value = _exact_output_value(baseline_result)
        if base_value == 0:
            result = abs(new_value)
        else:
            result = abs((new_value - base_value) / base_value)
        return float(result)
    except OverflowError:
        return math.inf
    except (ValueError, InvalidOperation, ZeroDivisionError):
        return math.nan


def _measure(
    executable: Path,
    options: HotspotOptions,
    work_dir: Path,
) -> RunMeasurement:
    if not executable.is_file():
        raise FunctionHotspotError(f"executable does not exist: {executable}")
    executable.chmod(executable.stat().st_mode | 0o111)
    run_cwd = (
        options.run_cwd.expanduser().resolve()
        if options.run_cwd is not None
        else work_dir
    )
    if not run_cwd.is_dir():
        raise FunctionHotspotError(f"program working directory not found: {run_cwd}")
    for _ in range(options.warmups):
        _run_program(executable, options, run_cwd, options.timeout)
    samples = []
    outputs = []
    stderr = ""
    for _ in range(options.runs):
        started = time.perf_counter()
        completed = _run_program(executable, options, run_cwd, options.timeout)
        samples.append(time.perf_counter() - started)
        outputs.append(completed.stdout)
        stderr = completed.stderr
    results = [_parse_final_result(output) for output in outputs]
    if not results or results[-1] is None:
        raise FunctionHotspotError(
            "the program's final output line does not end in a numeric value"
        )
    normalized = [_normalize_result(result or "") for result in results]
    if any(result != normalized[-1] for result in normalized):
        raise FunctionHotspotError(
            "program output changed across repeated runs; "
            "final numeric output must be deterministic"
        )
    return RunMeasurement(
        seconds=statistics.median(samples),
        result=normalized[-1],
        stdout=outputs[-1],
        stderr=stderr,
        samples=samples,
    )


def _run_program(
    executable: Path,
    options: HotspotOptions,
    work_dir: Path,
    timeout: float,
) -> subprocess.CompletedProcess:
    try:
        return subprocess.run(
            [str(executable), *options.run_args],
            cwd=work_dir,
            env=dict(os.environ),
            text=True,
            encoding="utf-8",
            errors="replace",
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=timeout,
            check=True,
        )
    except subprocess.TimeoutExpired as exc:
        raise FunctionHotspotError(
            f"program timed out after {timeout}s: {executable}"
        ) from exc
    except subprocess.CalledProcessError as exc:
        detail = (exc.stderr or exc.stdout or "").strip()
        raise FunctionHotspotError(
            f"program failed ({exc.returncode}): {executable}"
            + (f"\n{detail[-2000:]}" if detail else "")
        ) from exc
    except OSError as exc:
        raise FunctionHotspotError(f"could not run program {executable}: {exc}") from exc


def _source_for_function(
    config: dict,
    function: str,
    sources: Sequence[Path],
    source_map: Optional[dict[str, Path]] = None,
) -> Optional[dict]:
    by_name = {path.name: path for path in sources}
    by_name.update(source_map or {})
    candidates = []
    candidates.extend((config.get("local") or {}).get(function, []) or [])
    candidates.extend((config.get("calls") or {}).get(function, []) or [])
    for item in candidates:
        line = item.get("line")
        raw = str(item.get("file") or "")
        if not raw or not isinstance(line, int) or line < 1:
            continue
        path = by_name.get(Path(raw).name)
        if path is None:
            candidate = Path(raw).expanduser()
            path = candidate.resolve() if candidate.is_file() else None
        return {
            "file": path.name if path is not None else Path(raw).name,
            "path": str(path) if path else raw,
            "line": line,
            "column": int(item.get("column") or 0),
        }
    return None


def _json_number(value: Optional[float]) -> Optional[float]:
    return value if isinstance(value, (int, float)) and math.isfinite(value) else None


def _row(
    *,
    function: str,
    variable_elements: int,
    math_call_elements: int,
    baseline_mode: str,
    baseline: RunMeasurement,
    variant: Optional[RunMeasurement],
    speedup: Optional[float],
    rel_err: Optional[float],
    status: str,
    note: str,
    source: Optional[dict],
    config_path: Path,
    executable_path: Path,
) -> dict:
    acceleration = (
        (speedup - 1.0) * 100.0 if speedup is not None and math.isfinite(speedup) else None
    )
    if rel_err is None:
        error_text = None
    elif math.isnan(rel_err):
        error_text = "nan"
    elif math.isinf(rel_err):
        error_text = "inf"
    else:
        error_text = f"{rel_err:.8g}"
    return {
        "function": function,
        "variable_elements": variable_elements,
        "math_call_elements": math_call_elements,
        "elements": variable_elements + math_call_elements,
        "baseline_mode": baseline_mode,
        "baseline_seconds": _json_number(baseline.seconds),
        "variant_seconds": _json_number(variant.seconds) if variant else None,
        "speedup": _json_number(speedup),
        "acceleration_pct": _json_number(acceleration),
        "relative_error": _json_number(rel_err),
        "relative_error_text": error_text,
        "baseline_result": baseline.result,
        "variant_result": variant.result if variant else "",
        "status": status,
        "note": note,
        "source": source,
        "config": str(config_path),
        "executable": str(executable_path),
    }


def _evaluate_variant(
    *,
    invocation: PerciInvocation,
    baseline: RunMeasurement,
    baseline_mode: str,
    options: HotspotOptions,
    function: str,
    variable_elements: int,
    math_call_elements: int,
    variant_config: dict,
    work_dir: Path,
    tag: str,
    source: Optional[dict],
) -> dict:
    safe = re.sub(r"[^A-Za-z0-9_.-]+", "_", function)
    config_path = work_dir / "variants" / f"{tag}-{safe}.json"
    _write_json(config_path, variant_config)
    executable_path = work_dir / "changed_output"
    try:
        executable_path = _change_by_config(invocation, config_path, work_dir)
        variant = _measure(executable_path, options, work_dir)
        speedup = baseline.seconds / variant.seconds if variant.seconds > 0 else None
        rel_err = relative_error(variant.result, baseline.result)
        if math.isnan(rel_err):
            status, note = "NONFINITE_OUTPUT", "relative error is NaN"
        elif not math.isfinite(rel_err):
            status, note = "NONFINITE_OUTPUT", "relative error is infinite"
        else:
            status, note = "OK", ""
        return _row(
            function=function,
            variable_elements=variable_elements,
            math_call_elements=math_call_elements,
            baseline_mode=baseline_mode,
            baseline=baseline,
            variant=variant,
            speedup=speedup,
            rel_err=rel_err,
            status=status,
            note=note,
            source=source,
            config_path=config_path,
            executable_path=executable_path,
        )
    except FunctionHotspotError as exc:
        return _row(
            function=function,
            variable_elements=variable_elements,
            math_call_elements=math_call_elements,
            baseline_mode=baseline_mode,
            baseline=baseline,
            variant=None,
            speedup=None,
            rel_err=None,
            status="FAILED",
            note=" ".join(str(exc).split()),
            source=source,
            config_path=config_path,
            executable_path=executable_path,
        )


def analyze_function_hotspots(options: HotspotOptions) -> dict:
    """Run function-level lowering through Perci-Tuner and return results."""
    sources = tuple(path.expanduser().resolve() for path in options.sources)
    work_dir = options.work_dir.expanduser().resolve()
    work_dir.mkdir(parents=True, exist_ok=True)
    stage_dir = work_dir / "sources"
    stage_dir.mkdir(parents=True, exist_ok=True)
    staged_sources = []
    source_map: dict[str, Path] = {}
    for index, source in enumerate(sources):
        staged = stage_dir / f"{index:03d}-{source.name}"
        shutil.copy2(source, staged)
        staged_sources.append(staged)
        source_map[staged.name] = source
        source_map[str(staged)] = source
    include_dirs = tuple(
        dict.fromkeys(
            [
                *(source.parent for source in sources),
                *(path.expanduser().resolve() for path in options.include_dirs),
            ]
        )
    )
    execution_options = replace(
        options,
        sources=tuple(staged_sources),
        include_dirs=include_dirs,
    )
    invocation = _invocation(execution_options)
    config_path = _generate_config(invocation, work_dir)
    original_config = _read_json(config_path)
    functions = discover_functions(original_config)
    if not functions:
        raise FunctionHotspotError(
            "Perci-Tuner found no floating-point variables or math calls to lower"
        )

    attempts = {
        "long-double": ("long-double", "long-double-values", "source"),
        "long-double-values": ("long-double-values", "source"),
        "source": ("source",),
    }[options.baseline]
    baseline = None
    baseline_config = None
    baseline_mode = None
    baseline_error = None
    for mode in attempts:
        candidate = (
            copy.deepcopy(original_config)
            if mode == "source"
            else set_config_precision(
                original_config,
                "long double",
                preserve_storage_declarations=(mode == "long-double-values"),
            )
        )
        candidate_path = work_dir / "variants" / f"baseline-{mode}.json"
        _write_json(candidate_path, candidate)
        try:
            if mode == "source":
                executable = work_dir / "output"
            else:
                executable = _change_by_config(invocation, candidate_path, work_dir)
            baseline = _measure(executable, execution_options, work_dir)
            baseline_config = candidate
            baseline_mode = mode
            break
        except FunctionHotspotError as exc:
            baseline_error = str(exc)
    if baseline is None or baseline_config is None or baseline_mode is None:
        raise FunctionHotspotError(
            "all baseline precision modes failed: " + (baseline_error or "")
        )

    all_double_variables, all_double_calls = config_element_counts(baseline_config)
    all_double = _evaluate_variant(
        invocation=invocation,
        baseline=baseline,
        baseline_mode=baseline_mode,
        options=execution_options,
        function="all elements -> double",
        variable_elements=all_double_variables,
        math_call_elements=all_double_calls,
        variant_config=set_config_precision(baseline_config, "double"),
        work_dir=work_dir,
        tag="all-double",
        source=None,
    )

    rows = []
    for index, function in enumerate(functions):
        variables, calls = function_element_counts(original_config, function)
        rows.append(
            _evaluate_variant(
                invocation=invocation,
                baseline=baseline,
                baseline_mode=baseline_mode,
                options=execution_options,
                function=function,
                variable_elements=variables,
                math_call_elements=calls,
                variant_config=set_function_precision(
                    baseline_config, function, "double"
                ),
                work_dir=work_dir,
                tag=f"function-{index:03d}",
                source=_source_for_function(
                    original_config,
                    function,
                    sources,
                    source_map,
                ),
            )
        )
    ok = sum(row["status"] == "OK" for row in rows)
    return {
        "status": "ok" if ok == len(rows) else "partial" if ok else "error",
        "error": None if ok else "all function variants failed",
        "baseline_mode": baseline_mode,
        "baseline_seconds": _json_number(baseline.seconds),
        "baseline_result": baseline.result,
        "all_double": all_double,
        "rows": rows,
        "sources": [str(path) for path in sources],
        "runs": execution_options.runs,
        "warmups": execution_options.warmups,
        "timeout": execution_options.timeout,
    }
