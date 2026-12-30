import json
import shutil
from pathlib import Path

import pytest

from visasm.bolt import find_tool
from visasm.hotspots.engine import (
    HotspotOptions,
    analyze_function_hotspots,
    config_element_counts,
    relative_error,
    set_config_precision,
    set_function_precision,
)
from visasm.hotspots.merge import attach_function_data
from visasm.web.workspace import Workspace


def _clang():
    try:
        return find_tool("clang")
    except Exception:
        return shutil.which("clang")


def _perci_plugin():
    return Path.home() / "perci-tuner" / "build" / "PerciTuner.so"


def _clangxx():
    return shutil.which("clang++")


def test_function_precision_transform_only_changes_one_function():
    config = {
        "global": [],
        "local": {
            "foo": [
                {"name": "a", "type": "double", "file": "demo.c", "line": 3},
                {"name": "b", "type": "float", "file": "demo.c", "line": 4},
            ],
            "bar": [
                {"name": "c", "type": "double", "file": "demo.c", "line": 9},
            ],
        },
        "structs": {},
        "calls": {
            "foo": [
                {"type": "sin", "file": "demo.c", "line": 5, "column": 4},
                {"type": "printf", "file": "demo.c", "line": 6, "column": 4},
            ],
            "bar": [{"type": "cos", "file": "demo.c", "line": 10, "column": 4}],
        },
    }

    baseline = set_config_precision(config, "long double")
    assert baseline["local"]["foo"][0]["type"] == "long double"
    assert baseline["local"]["bar"][0]["type"] == "long double"
    assert baseline["calls"]["foo"][0]["type"] == "sinl"
    assert baseline["calls"]["foo"][1]["type"] == "printf"
    assert baseline["calls"]["bar"][0]["type"] == "cosl"

    variant = set_function_precision(baseline, "foo", "double")
    assert variant["local"]["foo"][0]["type"] == "double"
    assert variant["local"]["foo"][1]["type"] == "double"
    assert variant["local"]["bar"][0]["type"] == "long double"
    assert variant["calls"]["foo"][0]["type"] == "sin"
    assert variant["calls"]["bar"][0]["type"] == "cosl"
    assert config["local"]["foo"][0]["type"] == "double"
    assert config_element_counts(config) == (3, 2)


def test_relative_error_uses_exact_hex_float_arithmetic():
    baseline = "0x1.b706f469818e4efa92af8753f46dp+14"
    variant = "0x1.b706f46980237p+14"

    assert relative_error(variant, baseline) == 7.517285642770235e-13


def test_attach_function_data_merges_bolt_heat_and_source_spans():
    source = "/tmp/demo.c"
    source_lines = [
        "double foo(int x) {",
        "  double value = x;",
        "  value += 1.0;",
        "  return value;",
        "}",
        "",
        "/* double phantom(int x) { */",
        "double bar(int x) {",
        "  return x + 1;",
        "}",
    ] + [""] * 10
    payload = {
        "functions": [
            {
                "name": "foo/1",
                "raw_name": "foo/1",
                "display": "foo",
                "flow": 10,
                "exec_count": 1,
                "blocks": [
                    {
                        "insts": [
                            {"addr": 0x1000, "debug": "demo.c:2:1"},
                            {"addr": 0x1010, "debug": "demo.c:4:1"},
                        ]
                    }
                ],
            },
            {
                "name": "bar/1",
                "raw_name": "bar/1",
                "display": "bar",
                "flow": 100,
                "exec_count": 2,
                "blocks": [{"insts": [{"addr": 0x2000, "debug": "demo.c:9:1"}]}],
            },
        ],
        "source_files": {source: source_lines},
        "instruction_files": {"4096": source, "4112": source, "8192": source},
    }
    sensitivity = {
        "status": "ok",
        "rows": [{
            "function": "foo",
            "speedup": 1.5,
            "relative_error": 1e-8,
            "status": "OK",
            "elements": 2,
            "source": None,
            "source_spans": [],
        }],
    }

    attach_function_data(payload, sensitivity)

    row = payload["function_sensitivity"]["rows"][0]
    assert row["bolt_display"] == "foo"
    assert row["bolt_flow"] == 10
    assert 0 < row["bolt_heat"] < 1
    assert row["source_spans"] == [{
        "file": source,
        "start_line": 2,
        "end_line": 4,
    }]
    assert row["source"]["line"] == 2
    assert "source_functions" not in payload


@pytest.mark.skipif(
    not _perci_plugin().is_file() or _clangxx() is None,
    reason="PerciTuner plugin or clang++ is not available",
)
def test_function_hotspots_links_cpp_through_perci_scripts(tmp_path):
    header_dir = tmp_path / "include dir"
    header_dir.mkdir()
    (header_dir / "extra.hpp").write_text(
        "#define EXTRA_SCALE 2\n",
        encoding="utf-8",
    )
    source = tmp_path / "probe.cpp"
    source.write_text(
        "#include <extra.hpp>\n"
        "#if !defined(EXTRA_SCALE) || EXTRA_SCALE != 2\n"
        "#error missing compiler definition\n"
        "#endif\n"
        "inline constexpr double step = 0.01;\n"
        "extern \"C\" double sin(double);\n"
        "extern \"C\" int printf(const char *, ...);\n"
        "__attribute__((noinline))\n"
        "double accumulate(int count) {\n"
        "  double value = 0.0;\n"
        "  for (int i = 1; i <= count; ++i) {\n"
        "    value += sin(static_cast<double>(i) * step);\n"
        "  }\n"
        "  return value;\n"
        "}\n"
        "__attribute__((noinline))\n"
        "int explode(int value) {\n"
        "  if (value > 0) throw value;\n"
        "  return 0;\n"
        "}\n"
        "int main(int argc, char **) {\n"
        "  if (argc > 1) return explode(argc);\n"
        "  printf(\"%.17g\\n\", accumulate(2000));\n"
        "  return 0;\n"
        "}\n",
        encoding="utf-8",
    )

    result = analyze_function_hotspots(HotspotOptions(
        sources=(source,),
        work_dir=tmp_path / "work",
        compiler_command=("clang++",),
        compile_flags=(
            "-O2", "-lm", "-I", str(header_dir), "-std=c++17",
            "-pthread", "-Wl,-z,relro", "-Werror",
        ),
        runs=1,
        warmups=0,
        timeout=60,
    ))

    assert result["status"] == "ok", result
    rows = {row["function"]: row for row in result["rows"]}
    assert rows["accumulate(int)"]["status"] == "OK"
    assert rows["accumulate(int)"]["speedup"] > 0
    assert not list(tmp_path.glob("*.bc"))


@pytest.mark.skipif(
    not _perci_plugin().is_file() or _clang() is None,
    reason="PerciTuner plugin or clang is not available",
)
def test_workspace_profile_embeds_function_sensitivity(tmp_path):
    try:
        find_tool("llvm-bolt")
    except Exception:
        pytest.skip("llvm-bolt is not available")

    project = tmp_path / "project"
    project.mkdir()
    source = project / "probe.c"
    source.write_text(
        "#include <math.h>\n"
        "#include <stdio.h>\n"
        "#include <stdlib.h>\n"
        "__attribute__((noinline))\n"
        "double harmonic(int n) {\n"
        "  double sum = 0.0;\n"
        "  for (int i = 1; i <= n; ++i) sum += 1.0 / i;\n"
        "  return sum;\n"
        "}\n"
        "__attribute__((noinline))\n"
        "double spiral(int n) {\n"
        "  double value = 1.0;\n"
        "  for (int i = 0; i < n; ++i) value += sin(value * 0.001);\n"
        "  return value;\n"
        "}\n"
        "int main(int argc, char **argv) {\n"
        "  int n = argc > 1 ? atoi(argv[1]) : 1000;\n"
        "  printf(\"%.17g\\n\", harmonic(n) + spiral(n));\n"
        "  return 0;\n"
        "}\n",
        encoding="utf-8",
    )
    store = tmp_path / "store"
    store.mkdir()
    workspace = Workspace(project, store)
    job = workspace.start({
        "mode": "profile",
        "inputs": [source.name],
        "compiler_command": f"{_clang()} -O2 -g -Wl,-q -lm",
        "arguments": "20000",
    })
    try:
        job.worker.join(timeout=60)
        result = job.poll(0)
        assert result["state"] == "complete", result["output"]
        html = job.report.read_text(encoding="utf-8")
        assert 'id="tab-function-hotspot"' in html
        assert 'id="tab-function-profiling"' in html
        assert "Single function test" in html
        assert ">Profiling" in html.replace("\n", "").replace(" ", "")
        assert 'id="hotspot-scatter"' in html
        assert 'id="select-all-hotspot-functions"' in html
        assert 'id="hotspot-perci-generate"' in html
        assert 'id="overview-title"' not in html
        assert 'id="view-hotspots"' not in html
        payload = json.loads(
            html.split("const DATA = ", 1)[1].split(";\n</script>", 1)[0]
        )
        sensitivity = payload["function_sensitivity"]
        assert sensitivity["status"] == "ok"
        rows = {row["function"]: row for row in sensitivity["rows"]}
        assert {"harmonic", "spiral"}.issubset(rows)
        assert rows["spiral"]["status"] == "OK"
        assert rows["spiral"]["bolt_flow"] > 0
        assert rows["spiral"]["source_spans"]
        assert rows["spiral"]["source"]["file"] == "probe.c"
        assert "source_functions" not in payload
        heat = job.source_heat()
        assert "functions" not in heat
        assert set(project.iterdir()) == {source}
        assert list(project.glob("*.bc")) == []
    finally:
        workspace.close()
