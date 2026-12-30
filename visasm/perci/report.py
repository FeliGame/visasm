"""Build structured Perci-Tuner search results for the web report."""

from __future__ import annotations

import ast
import csv
import json
import math
import re
from pathlib import Path
from typing import Optional


_PRECISION_KEYS = ("fp16", "float", "double", "long_double")
_ERROR_MARKERS = ("ERROR", "TIMEOUT", "SKIP", "NAN")
_MATH_BASES = {
    "sin", "cos", "tan", "asin", "acos", "atan", "sinh", "cosh", "tanh",
    "exp", "log", "exp2", "log2", "log10", "sqrt", "cbrt", "pow", "hypot",
    "fabs", "round", "fmod", "atan2", "erf", "tgamma",
}


def _number(value: object) -> Optional[float]:
    if value is None:
        return None
    text = str(value).strip().removesuffix("%")
    if not text:
        return None
    try:
        number = float(text)
    except ValueError:
        return None
    return number if math.isfinite(number) else None


def _integer(value: object, default: Optional[int] = None) -> Optional[int]:
    if isinstance(value, bool):
        return default
    try:
        return int(str(value).strip())
    except (TypeError, ValueError):
        return default


def _speedup_ratio(acc_rate: Optional[float]) -> Optional[float]:
    return 1.0 + acc_rate / 100.0 if acc_rate is not None else None


def _source_location(item: dict, work_dir: Path) -> Optional[dict]:
    raw_file = str(item.get("file") or "").strip()
    line = _integer(item.get("line"))
    if not raw_file or line is None or line < 1:
        return None
    path = Path(raw_file)
    candidate = path if path.is_absolute() else work_dir / path
    text = ""
    try:
        lines = candidate.read_text(encoding="utf-8", errors="replace").splitlines()
        if line <= len(lines):
            text = lines[line - 1].strip()
    except OSError:
        pass
    column = _integer(item.get("column"))
    return {
        "file": path.name,
        "path": raw_file,
        "line": line,
        "column": column if column and column > 0 else None,
        "text": text,
    }


def _descriptor(
    section: str,
    owner: Optional[str],
    index: int,
    item: dict,
    work_dir: Path,
) -> Optional[dict]:
    precision = _precision_name(item.get("type"))
    if precision is None and section == "calls":
        precision = _math_precision(item.get("type"))
    if not precision:
        return None
    raw_name = str(item.get("name") or item.get("type") or "").strip()
    if section == "global":
        element_key = f"global.{index}"
        name = raw_name or f"global_{index}"
        label = f"global.{name}"
        partition_key = label
    else:
        assert owner is not None
        element_key = f"{section}.{owner}.{index}"
        if section == "calls":
            name = raw_name or f"call_{index}"
            label = f"{owner}.{name}"
        else:
            name = raw_name or f"var_{index}"
            label = f"{owner}.{name}"
        partition_key = label
    return {
        "key": element_key + ".type",
        "element_key": element_key,
        "partition_key": partition_key,
        "kind": section,
        "owner": owner,
        "name": name,
        "label": label,
        "display_label": f"[{label}]",
        "baseline_type": item.get("type"),
        "precision": precision,
        "source": _source_location(item, work_dir),
    }


def _config_elements(config: dict, work_dir: Path) -> dict[str, dict]:
    elements: dict[str, dict] = {}

    global_items = config.get("global")
    if isinstance(global_items, list):
        for index, item in enumerate(global_items):
            if not isinstance(item, dict):
                continue
            descriptor = _descriptor("global", None, index, item, work_dir)
            if descriptor:
                elements[descriptor["key"]] = descriptor

    for section in ("local", "structs", "calls"):
        mapping = config.get(section)
        if not isinstance(mapping, dict):
            continue
        for owner, items in mapping.items():
            if not isinstance(items, list):
                continue
            for index, item in enumerate(items):
                if not isinstance(item, dict):
                    continue
                descriptor = _descriptor(section, str(owner), index, item, work_dir)
                if descriptor:
                    elements[descriptor["key"]] = descriptor
    return elements


def _fallback_descriptor(key: str) -> dict:
    label = key[:-5] if key.endswith(".type") else key
    return {
        "key": key,
        "element_key": label,
        "partition_key": label,
        "kind": "unknown",
        "owner": None,
        "name": label,
        "label": label,
        "display_label": f"[{label}]",
        "baseline_type": None,
        "precision": None,
        "source": None,
    }


def _changes(value: str, descriptors: dict[str, dict]) -> list[dict]:
    if not value:
        return []
    try:
        parsed = ast.literal_eval(value)
    except (SyntaxError, ValueError):
        return []
    if not isinstance(parsed, dict):
        return []
    result: list[dict] = []
    for key, transition in parsed.items():
        key = str(key)
        descriptor = descriptors.get(key) or _fallback_descriptor(key)
        text = str(transition or "")
        if "->" in text:
            before, after = text.split("->", 1)
        else:
            before, after = "", text
        result.append({
            "key": key,
            "label": descriptor["label"],
            "display_label": descriptor["display_label"],
            "source": descriptor.get("source"),
            "from": before.strip(),
            "to": after.strip(),
        })
    return result


def _precision_name(type_name: object) -> Optional[str]:
    text = re.sub(r"\bconst\b", "", str(type_name or "").lower())
    text = re.sub(r"\[[^\]]*\]", "", text)
    text = text.replace("*", "").strip()
    if "__fp16" in text or re.search(r"\bfp16\b", text):
        return "fp16"
    if text.startswith("long double") or text.startswith("__float128"):
        return "long_double"
    if text.startswith("double"):
        return "double"
    if text.startswith("float"):
        return "float"
    return None


def _math_precision(function_name: object) -> Optional[str]:
    name = str(function_name or "").strip()
    base = name
    precision = "double"
    if name.endswith("l") and name[:-1] in _MATH_BASES:
        base = name[:-1]
        precision = "long_double"
    elif name.endswith("f") and name[:-1] in _MATH_BASES:
        base = name[:-1]
        precision = "float"
    if base not in _MATH_BASES:
        return None
    return precision


def _precision_counts(base: dict[str, str], changes: list[dict]) -> dict[str, int]:
    states = dict(base)
    for change in changes:
        key = change["key"]
        if key not in states:
            continue
        final = _precision_name(change["to"])
        if final:
            states[key] = final
    counts = {key: 0 for key in _PRECISION_KEYS}
    for precision in states.values():
        counts[precision] += 1
    return counts


def _read_history(path: Path) -> list[dict[str, str]]:
    if not path.is_file():
        return []
    try:
        with path.open(newline="", encoding="utf-8") as stream:
            return list(csv.DictReader(stream))
    except (OSError, UnicodeError, csv.Error):
        return []


def _log_metrics(path: Path) -> dict[str, object]:
    if not path.is_file():
        return {}
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return {}
    number = r"[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?"
    patterns = {
        "best_run_id": r"Optimized config index \[\s*(\d+)\s*\]",
        "optimized_seconds": rf"Optimized cost:\s*({number})\s*s",
        "original_seconds": rf"Original time:\s*({number})\s*s",
        "best_acc_rate": rf"Acc rate:\s*({number})\s*%",
        "search_spent_seconds": rf"Search spent:\s*({number})s",
        "search_space_size": r"Search space size:\s*(\d+)",
    }
    metrics: dict[str, object] = {}
    for key, pattern in patterns.items():
        matches = re.findall(pattern, text)
        if not matches:
            continue
        raw = matches[-1]
        if key in ("best_run_id", "search_space_size"):
            metrics[key] = _integer(raw)
        else:
            value = _number(raw)
            if value is not None:
                metrics[key] = value
    return metrics


def _status(row: dict, threshold: Optional[float]) -> tuple[str, str]:
    if row["run_id"] == 1:
        return "baseline", "Baseline"
    result = str(row.get("result_text") or "").upper()
    if "COMPILE-TIMEOUT" in result:
        return "failed", "Compile timeout"
    if "TIMEOUT" in result:
        return "failed", "Timeout"
    if "RUNTIME-ERROR" in result:
        return "failed", "Runtime error"
    if "SKIP" in result:
        return "failed", "Skipped"
    if "NAN" in result:
        return "failed", "Non-finite result"
    if any(marker in result for marker in _ERROR_MARKERS):
        return "failed", "Execution failed"
    rel_err = row.get("rel_err")
    if rel_err is None:
        return "failed", "Non-finite error"
    if threshold is not None and rel_err > threshold:
        return "invalid", "Exceeds threshold"
    acc_rate = row.get("acc_rate")
    if acc_rate is not None and acc_rate > 0:
        return "improved", "Faster"
    return "valid", "Within threshold"


def _read_json(path: Path) -> dict:
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _read_json_value(path: Path):
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, ValueError):
        return None


def _read_log_text(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""


def _element_key_from_dict(element: object) -> Optional[str]:
    if not isinstance(element, dict):
        return None
    if "gvar_index" in element:
        index = _integer(element.get("gvar_index"))
        return f"global.{index}" if index is not None else None
    if "fvar_index" in element and "func" in element:
        index = _integer(element.get("fvar_index"))
        return f"local.{element['func']}.{index}" if index is not None else None
    if "fcall_index" in element and "caller" in element:
        index = _integer(element.get("fcall_index"))
        return f"calls.{element['caller']}.{index}" if index is not None else None
    if "member_index" in element and "struct" in element:
        index = _integer(element.get("member_index"))
        return f"structs.{element['struct']}.{index}" if index is not None else None
    return None


def _lookup_descriptor(
    key: str,
    by_element: dict[str, dict],
    by_partition: dict[str, dict],
) -> dict:
    descriptor = by_element.get(key) or by_partition.get(key)
    if descriptor:
        return {
            "key": key,
            "label": descriptor["label"],
            "display_label": descriptor["display_label"],
            "kind": descriptor.get("kind"),
            "owner": descriptor.get("owner"),
            "baseline_type": descriptor.get("baseline_type"),
            "source": descriptor.get("source"),
        }
    fallback = _fallback_descriptor(key)
    return {
        "key": key,
        "label": fallback["label"],
        "display_label": fallback["display_label"],
        "kind": None,
        "owner": None,
        "baseline_type": None,
        "source": None,
    }


def _pedd_strategy(
    log_text: str,
    by_element: dict[str, dict],
    by_partition: dict[str, dict],
) -> dict:
    items: list[dict] = []
    seen: set[str] = set()
    marker = "Remove config with "
    for line in log_text.splitlines():
        if marker not in line:
            continue
        raw = line.split(marker, 1)[1].strip()
        try:
            element = ast.literal_eval(raw)
        except (SyntaxError, ValueError):
            continue
        element_key = _element_key_from_dict(element)
        if not element_key or element_key in seen:
            continue
        seen.add(element_key)
        item = _lookup_descriptor(element_key, by_element, by_partition)
        item["candidate_type"] = element.get("type") if isinstance(element, dict) else None
        items.append(item)
    return {
        "kind": "pedd",
        "title": "PEDD pruning",
        "description": (
            "Variables removed when an error-sensitive intersection identified "
            "them as the bottleneck of the current precision set."
        ),
        "meta": f"{len(items)} pruned variable{'' if len(items) == 1 else 's'}",
        "items": items,
        "empty": "No variables were pruned by PEDD during this search.",
    }


def _rdd_strategy(
    work_dir: Path,
    algorithm: str,
    by_element: dict[str, dict],
    by_partition: dict[str, dict],
    log_text: str,
    search_options: dict,
) -> dict:
    order_payload = _read_json_value(work_dir / "reordered_dd_order.json")
    order_keys = []
    if isinstance(order_payload, dict) and isinstance(order_payload.get("lowered"), list):
        order_keys = [str(key) for key in order_payload["lowered"]]
    preprocess = _read_json(work_dir / "reordered_dd_preprocess.json")
    original_order = [
        str(key) for key in preprocess.get("original_order", [])
    ] if isinstance(preprocess.get("original_order"), list) else []
    measurements = (
        preprocess.get("measurements")
        if isinstance(preprocess.get("measurements"), dict)
        else {}
    )
    if not order_keys and measurements:
        def sort_key(key: str) -> tuple[float, float]:
            measurement = measurements.get(key)
            if not isinstance(measurement, dict):
                return float("inf"), 0.0
            error = _number(measurement.get("relative_error"))
            speedup = _number(measurement.get("speedup"))
            return (
                error if error is not None else float("inf"),
                speedup if speedup is not None else 0.0,
            )

        order_keys = sorted(
            measurements,
            key=sort_key,
        )

    original_rank = {key: index + 1 for index, key in enumerate(original_order)}
    items: list[dict] = []
    for index, key in enumerate(order_keys):
        item = _lookup_descriptor(key, by_element, by_partition)
        measurement = measurements.get(key) if isinstance(measurements.get(key), dict) else {}
        item.update({
            "rank": index + 1,
            "original_rank": original_rank.get(key),
            "relative_error": _number(measurement.get("relative_error")),
            "speedup": _number(measurement.get("speedup")),
        })
        items.append(item)

    similarity = None
    for pattern in (
        r"sequence similarity vs original order = ([0-9.]+)",
        r"sequence similarity \(sorted vs original\):\s*([0-9.]+)",
    ):
        matches = re.findall(pattern, log_text)
        if matches:
            similarity = _number(matches[-1])
    preprocess_seconds = None
    matches = re.findall(
        r"Reordered-DD preprocessing spent:\s*([0-9.eE+\-]+)s",
        log_text,
    )
    if matches:
        preprocess_seconds = _number(matches[-1])
    if preprocess_seconds is None and isinstance(preprocess.get("timings"), dict):
        preprocess_seconds = _number(preprocess["timings"].get("preprocess_seconds"))

    fast = algorithm.upper() == "RDD_FAST"
    if (
        search_options.get("refresh_preprocess") is True
        or "-refresh-preprocess enabled, rebuilding preprocessing" in log_text
    ):
        cache = {
            "status": "forced_refresh",
            "label": "Forced preprocessing refresh",
        }
    elif "reusing cached preprocessing data" in log_text:
        cache = {
            "status": "cached",
            "label": "Reused cached preprocessing",
        }
    else:
        cache = {
            "status": "fresh",
            "label": "Built fresh preprocessing",
        }
    reference_value = preprocess.get("reference")
    reference = reference_value if isinstance(reference_value, dict) else {}
    all_double = reference.get("all_double")
    if isinstance(all_double, dict):
        all_double = {
            "relative_error": _number(all_double.get("relative_error")),
            "speedup": _number(all_double.get("speedup")),
        }
    else:
        all_double = None
    meta = f"{len(items)} ordered element{'' if len(items) == 1 else 's'}"
    if similarity is not None:
        meta += f" · order similarity {similarity:.4f}"
    return {
        "kind": "rdd_fast" if fast else "rdd",
        "title": "RDD_fast preprocessing order" if fast else "RDD preprocessing order",
        "description": (
            "Single-element probes are ranked by relative error and measured "
            "speedup before DD search."
            + (
                " RDD_fast skips complement trials when safe-side lowering exceeds the threshold."
                if fast
                else ""
            )
        ),
        "meta": meta,
        "items": items,
        "cache": cache,
        "threshold": _number(search_options.get("threshold")),
        "reference": {"all_double": all_double} if all_double else {},
        "similarity": similarity,
        "preprocess_seconds": preprocess_seconds,
    }


def _hidd_strategy(
    work_dir: Path,
    by_element: dict[str, dict],
    by_partition: dict[str, dict],
    log_text: str,
) -> dict:
    partition = _read_json_value(work_dir / "hifptuner" / "sorted_partition.json")
    raw_levels = partition if isinstance(partition, list) else [partition] if isinstance(partition, dict) else []
    levels: list[dict] = []
    for level_index, level in enumerate(raw_levels):
        if not isinstance(level, dict):
            continue
        grouped: dict[str, list[dict]] = {}
        for key, group_id in level.items():
            text = str(group_id)
            grouped.setdefault(text, []).append(
                _lookup_descriptor(str(key), by_element, by_partition)
            )
        groups = []
        numeric = lambda value: (_integer(value, 10**9), value)
        for group_id in sorted(grouped, key=numeric):
            groups.append({
                "id": group_id,
                "items": grouped[group_id],
            })
        levels.append({"level": level_index + 1, "groups": groups})

    order_value = _read_json_value(work_dir / "hifptuner" / "topolOrder_pro.json")
    order_keys = order_value if isinstance(order_value, list) else []
    order = []
    for index, key in enumerate(order_keys):
        if not isinstance(key, str):
            continue
        item = _lookup_descriptor(key, by_element, by_partition)
        item["rank"] = index + 1
        order.append(item)

    preprocess = _read_json(work_dir / "hifptuner" / "hifptuner_preprocess.json")
    preprocess_seconds = _number(preprocess.get("preprocess_seconds"))
    matches = re.findall(
        r"HiFPTuner preprocessing spent:\s*([0-9.eE+\-]+)s",
        log_text,
    )
    if matches:
        preprocess_seconds = _number(matches[-1])
    dependency_pairs = _integer(preprocess.get("dependency_pairs"))
    partition_nodes = _integer(preprocess.get("partition_nodes"))
    meta_parts = [
        f"{len(levels)} level{'' if len(levels) == 1 else 's'}",
    ]
    if partition_nodes is not None:
        meta_parts.append(f"{partition_nodes} partition node{'' if partition_nodes == 1 else 's'}")
    if dependency_pairs is not None:
        meta_parts.append(f"{dependency_pairs} dependence edge{'' if dependency_pairs == 1 else 's'}")
    return {
        "kind": "hidd",
        "title": "HiFPTuner partition and order",
        "description": (
            "Dependence profiling builds a weighted variable hierarchy; HIDD "
            "then searches groups from the deepest partition level upward and "
            "follows this topological order."
        ),
        "meta": " · ".join(meta_parts),
        "levels": levels,
        "order": order,
        "cache": {
            "status": "fresh",
            "label": "Fresh preprocessing",
        },
        "stats": {
            "dependency_pairs": dependency_pairs,
            "partition_levels": len(levels),
            "partition_nodes": partition_nodes,
            "preprocess_seconds": preprocess_seconds,
        },
    }


def _build_strategy(
    algorithm: str,
    work_dir: Path,
    descriptors: dict[str, dict],
    log_text: str,
    search_options: dict,
) -> Optional[dict]:
    by_element = {
        descriptor["element_key"]: descriptor
        for descriptor in descriptors.values()
    }
    by_partition = {
        descriptor["partition_key"]: descriptor
        for descriptor in descriptors.values()
    }
    normalized = str(algorithm or "").upper()
    if normalized == "PEDD":
        return _pedd_strategy(log_text, by_element, by_partition)
    if normalized in ("RDD", "RDD_FAST"):
        return _rdd_strategy(
            work_dir,
            normalized,
            by_element,
            by_partition,
            log_text,
            search_options,
        )
    if normalized == "HIDD":
        return _hidd_strategy(
            work_dir, by_element, by_partition, log_text
        )
    return None


def build_perci_report(job) -> dict:
    """Convert a completed Perci-Tuner job into JSON for the result page."""
    metadata = dict(job.metadata or {})
    work_dir = Path(metadata.get("work_dir") or (job.directory / "perci"))
    history_path = work_dir / "run_history.csv"
    log_path = Path(job.log)
    search_options = metadata.get("search_options") or {}
    threshold = _number(search_options.get("threshold"))
    log_metrics = _log_metrics(log_path)
    log_text = _read_log_text(log_path)

    baseline_path = work_dir / "config" / "1.json"
    if not baseline_path.is_file():
        baseline_path = Path(metadata.get("config") or (work_dir / "config.json"))
    baseline_config = _read_json(baseline_path)
    descriptors = _config_elements(baseline_config, work_dir)
    preprocess_config_path = Path(
        metadata.get("preprocess_config")
        or (work_dir / "preprocess-config.json")
    )
    strategy_descriptors = _config_elements(
        _read_json(preprocess_config_path),
        work_dir,
    )
    strategy_descriptors.update(descriptors)
    base_elements = {
        key: descriptor["precision"]
        for key, descriptor in descriptors.items()
        if descriptor.get("kind") != "calls" and descriptor.get("precision")
    }

    runs: list[dict] = []
    for raw in _read_history(history_path):
        run_id = _integer(raw.get("run_id"))
        parent = _integer(raw.get("parent"), 0)
        if run_id is None:
            continue
        changes = _changes(raw.get("changes") or "", descriptors)
        acc_rate = None if run_id == 1 else _number(raw.get("acc_rate"))
        run = {
            "run_id": run_id,
            "parent": parent or 0,
            "acc_rate": acc_rate,
            "speedup_ratio": 1.0 if run_id == 1 else _speedup_ratio(acc_rate),
            "acc_rate_text": str(raw.get("acc_rate") or ""),
            "seconds": _number(raw.get("seconds")),
            "compile_seconds": _number(raw.get("compile_seconds")),
            "rel_err": _number(raw.get("rel_err")),
            "rel_err_text": str(raw.get("rel_err") or ""),
            "result_text": str(raw.get("result") or ""),
            "changes": changes,
            "precision_counts": _precision_counts(base_elements, changes),
        }
        run["status"], run["status_label"] = _status(run, threshold)
        runs.append(run)
    runs.sort(key=lambda item: item["run_id"])

    baseline = next((row for row in runs if row["run_id"] == 1), None)
    best_id = _integer(log_metrics.get("best_run_id"))
    if best_id is None or not any(row["run_id"] == best_id for row in runs):
        candidates = [row for row in runs if row["status"] == "improved"]
        best_id = (
            max(candidates, key=lambda row: row["acc_rate"] or 0.0)["run_id"]
            if candidates
            else 1
        )
    best = next((row for row in runs if row["run_id"] == best_id), baseline)

    baseline_seconds = (
        log_metrics.get("original_seconds")
        if log_metrics.get("original_seconds") is not None
        else baseline.get("seconds") if baseline
        else None
    )
    best_seconds = (
        log_metrics.get("optimized_seconds")
        if log_metrics.get("optimized_seconds") is not None
        else best.get("seconds") if best
        else None
    )
    best_acc_rate = (
        log_metrics.get("best_acc_rate")
        if log_metrics.get("best_acc_rate") is not None
        else best.get("acc_rate") if best and best["run_id"] != 1
        else 0.0
    )
    if best_acc_rate is None:
        best_acc_rate = 0.0
    best_speedup_ratio = _speedup_ratio(best_acc_rate)
    if best_speedup_ratio is None:
        best_speedup_ratio = 1.0

    if log_metrics.get("search_spent_seconds") is not None:
        search_spent = log_metrics["search_spent_seconds"]
    else:
        search_spent = sum(
            (row.get("seconds") or 0.0) + (row.get("compile_seconds") or 0.0)
            for row in runs
        )
    algorithm = metadata.get("algorithm") or ""
    strategy = _build_strategy(
        algorithm, work_dir, strategy_descriptors, log_text, search_options
    )

    return {
        "job_id": job.id,
        "title": metadata.get("profile_title") or metadata.get("title") or "Perci-Tuner",
        "algorithm": algorithm,
        "functions": metadata.get("selected_functions") or metadata.get("functions") or [],
        "search_options": search_options,
        "completed_at": job.updated_at,
        "config_path": metadata.get("config"),
        "best_config_path": str(work_dir / "config" / f"{best_id}.json"),
        "history_available": bool(runs),
        "summary": {
            "total_runs": len(runs),
            "valid_runs": sum(
                row["status"] in ("baseline", "improved", "valid")
                for row in runs
            ),
            "improved_runs": sum(row["status"] == "improved" for row in runs),
            "invalid_runs": sum(row["status"] == "invalid" for row in runs),
            "failed_runs": sum(row["status"] == "failed" for row in runs),
            "baseline_run_id": 1,
            "best_run_id": best_id,
            "best_acc_rate": best_acc_rate,
            "best_speedup_ratio": best_speedup_ratio,
            "baseline_seconds": baseline_seconds,
            "best_seconds": best_seconds,
            "best_rel_err": best.get("rel_err") if best else None,
            "threshold": threshold,
            "search_spent_seconds": search_spent,
            "search_space_size": log_metrics.get("search_space_size"),
        },
        "best_changes": best.get("changes") if best else [],
        "strategy": strategy,
        "runs": runs,
    }
