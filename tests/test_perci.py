import csv
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from visasm.perci.runner import (
    filter_config,
    normalize_algorithm,
    normalize_function_name,
    normalize_search_options,
    prepare_perci_commands,
    select_function_names,
)
from visasm.perci.report import build_perci_report
from visasm.perci.service import start_perci_job
from visasm.web.workspace import AnalysisJob, Workspace


def _fake_perci_root(tmp_path):
    root = tmp_path / "perci-tuner"
    scripts = root / "scripts"
    scripts.mkdir(parents=True)
    run = scripts / "run.sh"
    run.write_text(
        "#!/bin/sh\n"
        "mode=\"$1\"\n"
        "shift\n"
        "case \"$mode\" in\n"
        "  print-config)\n"
        "    printf '%s\\n' '{\"local\":{\"foo\":[{\"type\":\"double\"}],\"bar\":[]},"
        "\"calls\":{\"foo\":[],\"bar\":[]},\"global\":[],\"structs\":{}}' > config.json\n"
        "    : > output.bc\n"
        "    ;;\n"
        "  search-optimize)\n"
        "    echo '>>> Perci-Tuner Report <<<'\n"
        "    echo \"algorithm=$*\"\n"
        "    ;;\n"
        "esac\n"
    )
    preprocess = scripts / "hifptuner_preprocess.py"
    preprocess.write_text(
        "import argparse, json\n"
        "from pathlib import Path\n"
        "p = argparse.ArgumentParser()\n"
        "p.add_argument('--out-dir', required=True)\n"
        "args, _ = p.parse_known_args()\n"
        "out = Path(args.out_dir)\n"
        "out.mkdir(parents=True, exist_ok=True)\n"
        "(out / 'sorted_partition.json').write_text(json.dumps([]))\n"
    )
    return root


def _minimal_report_job(tmp_path, algorithm, log_text):
    job_dir = tmp_path / f"job-{algorithm.lower()}"
    work_dir = job_dir / "perci"
    config_dir = work_dir / "config"
    config_dir.mkdir(parents=True)
    sources_dir = work_dir / "sources"
    sources_dir.mkdir()
    (sources_dir / "demo.c").write_text(
        "void kernel(void) {\n"
        "    double s = 0.0;\n"
        "    double t = 1.0;\n"
        "}\n",
        encoding="utf-8",
    )
    baseline = {
        "global": [],
        "local": {
            "kernel": [
                {
                    "type": "double", "name": "s", "file": "sources/demo.c",
                    "line": 2, "column": 5,
                },
                {
                    "type": "double", "name": "t", "file": "sources/demo.c",
                    "line": 3, "column": 5,
                },
            ]
        },
        "structs": {},
        "calls": {},
    }
    (config_dir / "1.json").write_text(json.dumps(baseline))
    (work_dir / "config.json").write_text(json.dumps(baseline))
    with (work_dir / "run_history.csv").open("w", newline="", encoding="utf-8") as stream:
        writer = csv.DictWriter(stream, fieldnames=[
            "run_id", "parent", "acc_rate", "seconds", "compile_seconds",
            "rel_err", "result", "changes",
        ])
        writer.writeheader()
        writer.writerow({
            "run_id": 1, "parent": 1, "acc_rate": "inf%",
            "seconds": "1e-3", "compile_seconds": "2e-2",
            "rel_err": "inf", "result": "0x1.0p+0", "changes": "{}",
        })
    log = job_dir / "output.log"
    log.write_text(log_text, encoding="utf-8")
    job = SimpleNamespace(
        id="job",
        directory=job_dir,
        log=log,
        updated_at="2026-12-27T02:15:30+00:00",
        metadata={
            "work_dir": str(work_dir),
            "config": str(work_dir / "config.json"),
            "algorithm": algorithm,
            "selected_functions": ["kernel"],
            "profile_title": "demo",
            "search_options": {"threshold": "1e-6"},
        },
    )
    return job, work_dir


def test_normalize_function_and_algorithm_names():
    assert normalize_function_name("mix/1") == "mix"
    assert normalize_function_name("foo(int)/1(*2)") == "foo(int)"
    assert normalize_algorithm("rdd_fast") == "RDD_fast"
    with pytest.raises(ValueError):
        normalize_algorithm("unknown")

    payload = {
        "functions": [
            {"raw_name": "mix/1", "display": "mix/1"},
            {"raw_name": "_Z3fooi", "display": "foo(int)"},
        ]
    }
    assert select_function_names(payload, ["mix/1"]) == ["mix"]
    assert select_function_names(payload, ["_Z3fooi"]) == ["foo(int)", "_Z3fooi"]


def test_normalize_search_options_requires_threshold():
    with pytest.raises(ValueError, match="threshold is required"):
        normalize_search_options({})
    with pytest.raises(ValueError, match="positive finite"):
        normalize_search_options({"threshold": "0"})
    with pytest.raises(ValueError, match="search_range"):
        normalize_search_options({"threshold": "1e-6", "search_range": []})

    options = normalize_search_options({
        "threshold": "1e-9",
        "repeat": 3,
        "timeout": 2.5,
        "time_mode": "kernel",
        "search_range": [64, 32, 64],
        "shuffled": True,
        "mxp": True,
        "fp128_to_dd": True,
        "mix_binop": True,
        "refresh_preprocess": True,
    })
    assert options.threshold == 1e-9
    assert options.repeat == 3
    assert options.timeout == 2.5
    assert options.time_mode == "kernel"
    assert options.search_range == (64, 32)
    assert options.shuffled and options.mxp and options.fp128_to_dd
    assert options.mix_binop and options.refresh_preprocess


@pytest.mark.parametrize(
    ("algorithm", "expected"),
    [
        ("PEDD", ["-algorithm=pedd"]),
        ("DD", ["-algorithm=dd"]),
        ("HIDD", ["-algorithm=hidd"]),
        ("RDD", ["-algorithm=dd", "-enable-reorder"]),
        ("RDD_fast", ["-algorithm=dd", "-enable-reorder", "-rdd-fast"]),
    ],
)
def test_prepare_perci_commands(tmp_path, algorithm, expected):
    project = tmp_path / "project"
    project.mkdir()
    source = project / "sum.c"
    source.write_text("int main(void) { return 0; }\n")
    header_dir = project / "include"
    header_dir.mkdir()
    perci_root = _fake_perci_root(tmp_path)
    prepared = prepare_perci_commands(
        perci_root=perci_root,
        work_dir=tmp_path / "job",
        sources=[source],
        header_dirs=[header_dir],
        flags=["-O2", "-g", "-Wl,-q", "-lm", "-Lrelative-lib"],
        arguments=["100", "relative-input"],
        original_cwd=project,
        compiler=["/usr/local/bin/clang"],
        functions=["foo"],
        algorithm=algorithm,
        search_options={"threshold": "1e-6"},
    )

    assert prepared.cwd == tmp_path / "job" / "perci"
    assert prepared.extra_env["PERCI_TUNER"] == str(perci_root)
    assert prepared.metadata["config"].endswith("/perci/config.json")
    assert prepared.metadata["preprocess_config"].endswith(
        "/perci/preprocess-config.json"
    )
    assert prepared.commands[0][2] == "print-config"
    assert not any(
        item.startswith("-include-func=") for item in prepared.commands[0]
    )
    assert "-O2" in prepared.commands[0] and "-lm" in prepared.commands[0]
    assert "-g" not in prepared.commands[0] and "-Wl,-q" not in prepared.commands[0]
    assert prepared.commands[1][1:4] == ["-m", "visasm.perci", "filter-config"]
    assert "--full-copy" in prepared.commands[1]

    search = prepared.commands[-1]
    assert search[:3] == ["sh", str(perci_root / "scripts/run.sh"), "search-optimize"]
    assert "-refresh-config=false" in search
    for value in expected:
        assert value in search
    assert "-thres=1e-06" in search
    assert "-repeat=1" in search
    assert "-timeout=1.5" in search
    assert "-time-mode=program" in search
    assert "-search-range=128,64,32,16" in search
    assert "-mix-binop=false" in search
    assert "-arg=100" in search
    assert "-L" + str(project / "relative-lib") in search

    staged = Path(search[-1])
    assert staged.parent.name == "sources"
    assert staged.read_text() == source.read_text()
    if algorithm == "HIDD":
        preprocess = prepared.commands[2]
        assert preprocess[1].endswith("hifptuner_preprocess.py")
        assert any(arg.startswith("-partition=") for arg in search)
    else:
        assert len(prepared.commands) == 3


def test_filter_config_preserves_full_source_copy(tmp_path):
    config = {
        "global": [{"name": "seed", "type": "long double"}],
        "local": {
            "selected": [{"name": "a", "type": "long double"}],
            "other": [{"name": "b", "type": "double"}],
        },
        "structs": {
            "State": [{"member_index": 0, "type": "long double"}],
        },
        "calls": {
            "selected": [{"type": "sqrtl"}],
            "other": [{"type": "cosl"}],
        },
    }
    config_path = tmp_path / "config.json"
    full_copy = tmp_path / "preprocess-config.json"
    config_path.write_text(json.dumps(config), encoding="utf-8")

    filtered = filter_config(config_path, ["selected"], full_copy)

    assert json.loads(full_copy.read_text(encoding="utf-8")) == config
    assert json.loads(config_path.read_text(encoding="utf-8")) == filtered
    assert filtered["local"] == {"selected": config["local"]["selected"]}
    assert filtered["calls"] == {"selected": config["calls"]["selected"]}
    assert filtered["global"] == config["global"]
    assert filtered["structs"] == config["structs"]


def test_prepare_perci_commands_applies_search_controls(tmp_path):
    project = tmp_path / "project"
    project.mkdir()
    source = project / "sum.c"
    source.write_text("int main(void) { return 0; }\n")
    perci_root = _fake_perci_root(tmp_path)
    prepared = prepare_perci_commands(
        perci_root=perci_root,
        work_dir=tmp_path / "job",
        sources=[source],
        header_dirs=[],
        flags=["-O2", "-lm"],
        arguments=[],
        original_cwd=project,
        compiler=None,
        functions=["foo"],
        algorithm="RDD_fast",
        search_options={
            "threshold": "1e-17",
            "repeat": 4,
            "timeout": 2.25,
            "time_mode": "kernel",
            "search_range": [128, 64],
            "shuffled": True,
            "mxp": True,
            "fp128_to_dd": True,
            "mix_binop": True,
            "refresh_preprocess": True,
        },
    )

    print_config = prepared.commands[0]
    search = prepared.commands[-1]
    for flag in ("-mxp", "-fp128todd", "-mix-binop=true"):
        assert flag in print_config
        assert flag in search
    for flag in (
        "-algorithm=dd",
        "-enable-reorder",
        "-rdd-fast",
        "-thres=1e-17",
        "-repeat=4",
        "-timeout=2.25",
        "-time-mode=kernel",
        "-search-range=128,64",
        "-shuffled",
        "-refresh-preprocess",
    ):
        assert flag in search
    assert prepared.metadata["search_options"]["threshold"] == 1e-17
    assert prepared.extra_env["VISASM_PREPROCESS_CONFIG"].endswith(
        "/perci/preprocess-config.json"
    )


def test_build_perci_report_parses_history_and_precision_counts(tmp_path):
    job_dir = tmp_path / "job"
    work_dir = job_dir / "perci"
    config_dir = work_dir / "config"
    config_dir.mkdir(parents=True)
    sources_dir = work_dir / "sources"
    sources_dir.mkdir()
    (sources_dir / "demo.c").write_text(
        "void kernel(void) {\n"
        "    double s = 0.0;\n"
        "    double acc = 1.0;\n"
        "}\n",
        encoding="utf-8",
    )
    baseline = {
        "global": [],
        "local": {
            "kernel": [
                {
                    "type": "double", "name": "s", "file": "sources/demo.c",
                    "line": 2, "column": 5,
                },
                {
                    "type": "double", "name": "acc", "file": "sources/demo.c",
                    "line": 3, "column": 5,
                },
            ]
        },
        "structs": {},
        "calls": {},
    }
    (config_dir / "1.json").write_text(json.dumps(baseline))
    (work_dir / "config.json").write_text(json.dumps(baseline))
    history = work_dir / "run_history.csv"
    with history.open("w", newline="", encoding="utf-8") as stream:
        writer = csv.DictWriter(stream, fieldnames=[
            "run_id", "parent", "acc_rate", "seconds", "compile_seconds",
            "rel_err", "result", "changes",
        ])
        writer.writeheader()
        writer.writerow({
            "run_id": 1, "parent": 1, "acc_rate": "inf%",
            "seconds": "1e-3", "compile_seconds": "2e-2",
            "rel_err": "inf", "result": "0x1.0p+0", "changes": "{}",
        })
        writer.writerow({
            "run_id": 2, "parent": 1, "acc_rate": "25.0%",
            "seconds": "8e-4", "compile_seconds": "2e-2",
            "rel_err": "1e-8", "result": "0x1.0p+0",
            "changes": "{'local.kernel.0.type': 'double->float'}",
        })
        writer.writerow({
            "run_id": 3, "parent": 1, "acc_rate": "40.0%",
            "seconds": "6e-4", "compile_seconds": "2e-2",
            "rel_err": "1e-2", "result": "0x1.1p+0",
            "changes": "{'local.kernel.1.type': 'double->float'}",
        })
        writer.writerow({
            "run_id": 4, "parent": 2, "acc_rate": "nan%",
            "seconds": "inf", "compile_seconds": "2e-2",
            "rel_err": "inf", "result": "TIMEOUT",
            "changes": "{'local.kernel.1.type': 'double->float'}",
        })
    log = job_dir / "output.log"
    log.write_text(
        "Search spent: 1.25e-01s\n"
        "Search space size: 2\n"
        "Optimized config index [ 2 ] saved in config/ IR/ exec/\n"
        "Optimized cost: 8e-4 s\n"
        "Original time: 1e-3 s\n"
        "Acc rate: 25.0 %\n",
        encoding="utf-8",
    )
    job = SimpleNamespace(
        id="job123",
        directory=job_dir,
        log=log,
        updated_at="2026-12-27T02:15:30+00:00",
        metadata={
            "work_dir": str(work_dir),
            "config": str(work_dir / "config.json"),
            "algorithm": "DD",
            "selected_functions": ["kernel"],
            "profile_title": "demo",
            "search_options": {"threshold": "1e-6"},
        },
    )

    report = build_perci_report(job)

    assert report["history_available"] is True
    assert report["summary"] == {
        "total_runs": 4,
        "valid_runs": 2,
        "improved_runs": 1,
        "invalid_runs": 1,
        "failed_runs": 1,
        "baseline_run_id": 1,
        "best_run_id": 2,
        "best_acc_rate": 25.0,
        "best_speedup_ratio": 1.25,
        "baseline_seconds": 1e-3,
        "best_seconds": 8e-4,
        "best_rel_err": 1e-8,
        "threshold": 1e-6,
        "search_spent_seconds": 0.125,
        "search_space_size": 2,
    }
    assert [run["status"] for run in report["runs"]] == [
        "baseline", "improved", "invalid", "failed",
    ]
    assert [run["status_label"] for run in report["runs"]] == [
        "Baseline", "Faster", "Exceeds threshold", "Timeout",
    ]
    assert [run["speedup_ratio"] for run in report["runs"]] == [
        1.0, 1.25, 1.4, None,
    ]
    assert report["runs"][1]["changes"] == [{
        "key": "local.kernel.0.type",
        "label": "kernel.s",
        "display_label": "[kernel.s]",
        "source": {
            "file": "demo.c",
            "path": "sources/demo.c",
            "line": 2,
            "column": 5,
            "text": "double s = 0.0;",
        },
        "from": "double",
        "to": "float",
    }]
    assert report["runs"][1]["precision_counts"] == {
        "fp16": 0,
        "float": 1,
        "double": 1,
        "long_double": 0,
    }
    assert report["best_changes"] == report["runs"][1]["changes"]


def test_pedd_strategy_reports_pruned_variables_with_source(tmp_path):
    job, _ = _minimal_report_job(
        tmp_path,
        "PEDD",
        "Remove config with {'func': 'kernel', 'fvar_index': 0, "
        "'name': 's', 'type': 'double'}\n",
    )

    strategy = build_perci_report(job)["strategy"]

    assert strategy["kind"] == "pedd"
    assert strategy["meta"] == "1 pruned variable"
    assert strategy["items"] == [{
        "key": "local.kernel.0",
        "label": "kernel.s",
        "display_label": "[kernel.s]",
        "kind": "local",
        "owner": "kernel",
        "baseline_type": "double",
        "source": {
            "file": "demo.c",
            "path": "sources/demo.c",
            "line": 2,
            "column": 5,
            "text": "double s = 0.0;",
        },
        "candidate_type": "double",
    }]


def test_reordered_strategies_report_order_measurements_and_source(tmp_path):
    log = (
        ">>> Reordered-DD preprocessing spent: 7.50e-02s (measure)\n"
        ">>> Reordered-DD: sorted 2 elements "
        "(sequence similarity vs original order = 0.0000)\n"
    )
    job, work_dir = _minimal_report_job(tmp_path, "RDD_fast", log)
    (work_dir / "reordered_dd_order.json").write_text(json.dumps({
        "lowered": ["local.kernel.1", "local.kernel.0"],
    }))
    (work_dir / "reordered_dd_preprocess.json").write_text(json.dumps({
        "original_order": ["local.kernel.0", "local.kernel.1"],
        "measurements": {
            "local.kernel.0": {"relative_error": 2e-8, "speedup": 0.2},
            "local.kernel.1": {"relative_error": 1e-8, "speedup": 0.1},
        },
        "reference": {
            "all_double": {"relative_error": 0.0, "speedup": 0.206},
        },
    }))

    strategy = build_perci_report(job)["strategy"]

    assert strategy["kind"] == "rdd_fast"
    assert strategy["similarity"] == 0.0
    assert strategy["preprocess_seconds"] == 0.075
    assert strategy["cache"] == {
        "status": "fresh",
        "label": "Built fresh preprocessing",
    }
    assert strategy["threshold"] == 1e-6
    assert strategy["reference"] == {
        "all_double": {"relative_error": 0.0, "speedup": 0.206},
    }
    assert [item["display_label"] for item in strategy["items"]] == [
        "[kernel.t]", "[kernel.s]",
    ]
    assert strategy["items"][0]["original_rank"] == 2
    assert strategy["items"][0]["relative_error"] == 1e-8
    assert strategy["items"][0]["source"]["file"] == "demo.c"


def test_rdd_strategy_uses_full_source_preprocess_descriptors(tmp_path):
    job, work_dir = _minimal_report_job(tmp_path, "RDD", "")
    preprocess_config = {
        "global": [],
        "local": {
            "kernel": [
                {
                    "type": "long double", "name": "s",
                    "file": "sources/demo.c", "line": 2, "column": 5,
                },
            ],
            "other": [
                {
                    "type": "long double", "name": "u",
                    "file": "sources/demo.c", "line": 2, "column": 5,
                },
            ],
        },
        "structs": {},
        "calls": {
            "other": [{
                "type": "sqrtl",
                "file": "sources/demo.c", "line": 2, "column": 5,
            }],
        },
    }
    (work_dir / "preprocess-config.json").write_text(
        json.dumps(preprocess_config),
        encoding="utf-8",
    )
    (work_dir / "reordered_dd_preprocess.json").write_text(json.dumps({
        "original_order": [
            "local.kernel.0", "local.other.0", "calls.other.0",
        ],
        "measurements": {
            "local.other.0": {"relative_error": 1e-8, "speedup": 0.2},
            "local.kernel.0": {"relative_error": 2e-8, "speedup": 0.1},
            "calls.other.0": {"relative_error": 3e-8, "speedup": 0.3},
        },
        "reference": {
            "all_double": {"relative_error": 1e-5, "speedup": 2.0},
        },
    }))

    strategy = build_perci_report(job)["strategy"]

    assert [item["display_label"] for item in strategy["items"]] == [
        "[other.u]", "[kernel.s]", "[other.sqrtl]",
    ]
    assert strategy["items"][0]["source"]["file"] == "demo.c"
    assert strategy["items"][2]["source"]["file"] == "demo.c"
    assert strategy["reference"]["all_double"]["relative_error"] == 1e-5


def test_hidd_strategy_reports_partition_levels_and_topological_order(tmp_path):
    job, work_dir = _minimal_report_job(tmp_path, "HIDD", "")
    hifptuner = work_dir / "hifptuner"
    hifptuner.mkdir()
    (hifptuner / "sorted_partition.json").write_text(json.dumps([
        {"kernel.s": 0, "kernel.t": 1},
    ]))
    (hifptuner / "topolOrder_pro.json").write_text(json.dumps([
        "kernel.s", "kernel.t",
    ]))
    (hifptuner / "hifptuner_preprocess.json").write_text(json.dumps({
        "dependency_pairs": 1,
        "partition_nodes": 2,
        "preprocess_seconds": 0.05,
    }))

    strategy = build_perci_report(job)["strategy"]

    assert strategy["kind"] == "hidd"
    assert strategy["stats"]["dependency_pairs"] == 1
    assert strategy["cache"] == {
        "status": "fresh",
        "label": "Fresh preprocessing",
    }
    assert strategy["levels"] == [{
        "level": 1,
        "groups": [
            {
                "id": "0",
                "items": [{
                    "key": "kernel.s",
                    "label": "kernel.s",
                    "display_label": "[kernel.s]",
                    "kind": "local",
                    "owner": "kernel",
                    "baseline_type": "double",
                    "source": {
                        "file": "demo.c",
                        "path": "sources/demo.c",
                        "line": 2,
                        "column": 5,
                        "text": "double s = 0.0;",
                    },
                }],
            },
            {
                "id": "1",
                "items": [{
                    "key": "kernel.t",
                    "label": "kernel.t",
                    "display_label": "[kernel.t]",
                    "kind": "local",
                    "owner": "kernel",
                    "baseline_type": "double",
                    "source": {
                        "file": "demo.c",
                        "path": "sources/demo.c",
                        "line": 3,
                        "column": 5,
                        "text": "double t = 1.0;",
                    },
                }],
            },
        ],
    }]
    assert [item["display_label"] for item in strategy["order"]] == [
        "[kernel.s]", "[kernel.t]",
    ]


def test_reordered_cache_reuse_and_forced_refresh_markers(tmp_path):
    cached_job, _ = _minimal_report_job(
        tmp_path / "cached",
        "RDD",
        ">>> Reordered-DD: reusing cached preprocessing data\n",
    )
    forced_job, _ = _minimal_report_job(
        tmp_path / "forced",
        "RDD",
        ">>> Reordered-DD: -refresh-preprocess enabled, rebuilding preprocessing\n",
    )

    cached = build_perci_report(cached_job)["strategy"]["cache"]
    forced = build_perci_report(forced_job)["strategy"]["cache"]

    assert cached == {
        "status": "cached",
        "label": "Reused cached preprocessing",
    }
    assert forced == {
        "status": "forced_refresh",
        "label": "Forced preprocessing refresh",
    }


def test_workspace_start_perci_uses_isolated_service(tmp_path, monkeypatch):
    project = tmp_path / "project"
    project.mkdir()
    source = project / "foo.c"
    source.write_text("double foo(void) { return 1.0; }\nint main(void) { return 0; }\n")
    store = tmp_path / "store"
    store.mkdir()
    perci_root = _fake_perci_root(tmp_path)

    workspace = Workspace(project, store)
    profile = AnalysisJob(store, project, [], "profile")
    profile.returncode = 0
    profile.report.write_text(
        '<script>\nconst DATA = '
        + json.dumps({
            "functions": [
                {"raw_name": "foo/1", "display": "foo/1", "name": "foo"},
                {"raw_name": "main", "display": "main", "name": "main"},
            ]
        })
        + ';\n</script>\n'
    )
    profile.metadata = {
        "sources": [str(source)],
        "header_dirs": [],
        "flags": ["-O2", "-lm"],
        "arguments": ["100"],
        "cwd": str(project),
        "compiler": ["clang"],
    }
    workspace.jobs[profile.id] = profile

    monkeypatch.setattr("visasm.perci.service.find_perci_root", lambda: perci_root)
    with pytest.raises(ValueError, match="threshold is required"):
        start_perci_job(
            workspace,
            {"report_id": profile.id, "functions": ["foo/1"], "algorithm": "DD"},
        )
    job = start_perci_job(
        workspace,
        {
            "report_id": profile.id,
            "functions": ["foo/1"],
            "algorithm": "DD",
            "search_options": {"threshold": "1e-6"},
        },
    )
    try:
        job.worker.join(timeout=10)
        result = job.poll(0)
        assert result["state"] == "complete", result["output"]
        assert result["mode"] == "perci"
        assert ">>> Perci-Tuner Report <<<" in result["output"]
        config = json.loads(Path(job.metadata["config"]).read_text())
        assert set(config["local"]) == {"foo"}
        assert set(config["calls"]) == {"foo"}
        assert {path.name for path in project.iterdir()} == {"foo.c"}
    finally:
        workspace.close()
