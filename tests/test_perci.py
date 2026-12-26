import json
from pathlib import Path

import pytest

from visasm.perci.runner import (
    normalize_algorithm,
    normalize_function_name,
    normalize_search_options,
    prepare_perci_commands,
    select_function_names,
)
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
    assert prepared.commands[0][2] == "print-config"
    assert "-include-func=foo" in prepared.commands[0]
    assert "-O2" in prepared.commands[0] and "-lm" in prepared.commands[0]
    assert "-g" not in prepared.commands[0] and "-Wl,-q" not in prepared.commands[0]
    assert prepared.commands[1][1:4] == ["-m", "visasm.perci", "filter-config"]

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
