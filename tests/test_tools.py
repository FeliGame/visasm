import pytest

from visasm.bolt import _env, find_tool


def _executable(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("#!/bin/sh\n")
    path.chmod(0o755)
    return path


@pytest.fixture(autouse=True)
def _clear_llvm_env(monkeypatch):
    for name in ("LLVM_BIN", "LLVM_HOME", "LLVM_DIR", "LLVM_CONFIG"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.delenv("LD_LIBRARY_PATH", raising=False)


def test_find_tool_uses_path(monkeypatch, tmp_path):
    bin_dir = tmp_path / "bin"
    tool = _executable(bin_dir / "llvm-bolt")
    monkeypatch.setenv("PATH", str(bin_dir))
    assert find_tool("llvm-bolt") == str(tool)


@pytest.mark.parametrize(
    ("variable", "directory"),
    [
        ("LLVM_BIN", lambda root: root),
        ("LLVM_HOME", lambda root: root / "bin"),
    ],
)
def test_find_tool_uses_llvm_directories(monkeypatch, tmp_path, variable, directory):
    root = tmp_path / "llvm"
    tool = _executable(directory(root) / "llvm-bolt")
    monkeypatch.setenv("PATH", "")
    monkeypatch.setenv(variable, str(root))
    assert find_tool("llvm-bolt") == str(tool)


def test_find_tool_uses_llvm_dir_cmake_layout(monkeypatch, tmp_path):
    root = tmp_path / "llvm"
    cmake_dir = root / "lib" / "cmake" / "llvm"
    cmake_dir.mkdir(parents=True)
    tool = _executable(root / "bin" / "llvm-bolt")
    monkeypatch.setenv("PATH", "")
    monkeypatch.setenv("LLVM_DIR", str(cmake_dir))
    assert find_tool("llvm-bolt") == str(tool)


def test_find_tool_uses_llvm_config(monkeypatch, tmp_path):
    bin_dir = tmp_path / "llvm" / "bin"
    tool = _executable(bin_dir / "llvm-bolt")
    config = tmp_path / "llvm-config"
    config.write_text(f"#!/bin/sh\nprintf '%s\\n' '{bin_dir}'\n")
    config.chmod(0o755)
    monkeypatch.setenv("PATH", "")
    monkeypatch.setenv("LLVM_CONFIG", str(config))
    assert find_tool("llvm-bolt") == str(tool)


def test_find_tool_derives_bin_from_ld_library_path(monkeypatch, tmp_path):
    root = tmp_path / "llvm"
    (root / "lib").mkdir(parents=True)
    tool = _executable(root / "bin" / "llvm-bolt")
    monkeypatch.setenv("PATH", "")
    monkeypatch.setenv("LD_LIBRARY_PATH", str(root / "lib"))
    assert find_tool("llvm-bolt") == str(tool)


def test_env_preserves_ld_library_path(monkeypatch):
    monkeypatch.setenv("LD_LIBRARY_PATH", "/usr/local/lib")
    assert _env()["LD_LIBRARY_PATH"] == "/usr/local/lib"
