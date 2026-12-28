"""Merge function-level sensitivity data into a BOLT profile payload."""

from __future__ import annotations

import math
import re
from pathlib import Path
from typing import Optional


_SUFFIX_RE = re.compile(r"(?:/\d+|\(\*\d+\))+$")
_DEBUG_RE = re.compile(r"^(.+?):([1-9]\d*)(?::\d+)?$")


def normalize_function_name(value: object) -> str:
    return _SUFFIX_RE.sub("", str(value or "").strip())


def _canonical_file(raw: str, source_files: dict) -> str:
    if raw in source_files:
        return str(Path(raw).resolve()) if Path(raw).is_absolute() else raw
    candidate = Path(raw)
    if candidate.is_absolute():
        try:
            resolved = str(candidate.resolve(strict=True))
            if resolved in source_files:
                return resolved
        except (OSError, RuntimeError):
            pass
        return raw
    parts = candidate.parts
    matches = {
        str(Path(item).resolve())
        for item in source_files
        if len(Path(item).parts) >= len(parts) and tuple(Path(item).parts[-len(parts):]) == parts
    }
    return next(iter(matches)) if len(matches) == 1 else raw


def _function_spans(payload: dict) -> dict[int, list[dict]]:
    source_files = payload.get("source_files") or {}
    instruction_files = payload.get("instruction_files") or {}
    result: dict[int, list[dict]] = {}
    for index, function in enumerate(payload.get("functions") or []):
        by_file: dict[str, list[int]] = {}
        for block in function.get("blocks") or []:
            for inst in block.get("insts") or []:
                match = _DEBUG_RE.fullmatch(str(inst.get("debug") or ""))
                if not match:
                    continue
                raw_file, line_text = match.groups()
                file = str(instruction_files.get(str(inst.get("addr")), raw_file))
                file = _canonical_file(file, source_files)
                if source_files and file not in source_files:
                    continue
                line = int(line_text)
                pair = by_file.setdefault(file, [line, line])
                pair[0] = min(pair[0], line)
                pair[1] = max(pair[1], line)
        result[index] = [
            {"file": file, "start_line": lines[0], "end_line": lines[1]}
            for file, lines in sorted(by_file.items())
        ]
    return result


def _heat(flow: int, max_flow: int) -> float:
    if max_flow <= 0 or flow <= 0:
        return 0.0
    return math.log1p(flow) / math.log1p(max_flow)


def attach_function_data(payload: dict, sensitivity: Optional[dict] = None) -> dict:
    """Attach BOLT hotness and source ranges to function sensitivity rows."""
    functions = payload.get("functions") or []
    max_flow = max(
        (int(function.get("flow") or 0) for function in functions),
        default=0,
    )
    lookup: dict[str, int] = {}
    for index, function in enumerate(functions):
        for key in ("raw_name", "display", "name"):
            normalized = normalize_function_name(function.get(key))
            if normalized:
                lookup.setdefault(normalized, index)
    spans = _function_spans(payload)

    enriched = dict(sensitivity or {})
    rows = [dict(row) for row in (sensitivity or {}).get("rows") or []]
    for row in rows:
        normalized = normalize_function_name(row.get("function"))
        index = lookup.get(normalized)
        row["bolt_function_index"] = index
        if index is not None:
            function = functions[index]
            flow = int(function.get("flow") or 0)
            row["bolt_display"] = function.get("display") or function.get("raw_name")
            row["bolt_raw_name"] = function.get("raw_name")
            row["bolt_flow"] = flow
            row["bolt_exec_count"] = function.get("exec_count")
            row["bolt_heat"] = _heat(flow, max_flow)
            row["source_spans"] = spans.get(index, [])
            if not row.get("source") and row["source_spans"]:
                first = row["source_spans"][0]
                row["source"] = {
                    "file": Path(first["file"]).name,
                    "path": first["file"],
                    "line": first["start_line"],
                    "column": 0,
                }
        else:
            row["bolt_display"] = None
            row["bolt_raw_name"] = None
            row["bolt_flow"] = 0
            row["bolt_exec_count"] = None
            row["bolt_heat"] = 0.0
            row["source_spans"] = []
    enriched["rows"] = rows

    payload["function_sensitivity"] = enriched
    return payload
