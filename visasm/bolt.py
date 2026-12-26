"""Thin wrapper around the LLVM 22 BOLT tools.

visasm does not re-implement binary decoding or profile matching: it drives
``llvm-bolt`` so that the machine CFG and the per-basic-block counters come
from BOLT itself.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Optional


class BoltError(RuntimeError):
    pass


def _env() -> dict[str, str]:
    """Return the active environment, including PATH and LD_LIBRARY_PATH."""
    return dict(os.environ)


def _llvm_config_bindir(value: str) -> Optional[Path]:
    command = shutil.which(value)
    if command is None:
        candidate = Path(value).expanduser()
        if candidate.is_file() and os.access(candidate, os.X_OK):
            command = str(candidate)
    if command is None:
        return None
    try:
        proc = subprocess.run(
            [command, "--bindir"],
            env=_env(),
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=True,
        )
    except (OSError, subprocess.CalledProcessError):
        return None
    bindir = proc.stdout.strip()
    return Path(bindir).expanduser() if bindir else None


def _ld_library_bin_dirs() -> list[Path]:
    """Derive bin directories from library directories in LD_LIBRARY_PATH."""
    dirs: list[Path] = []
    for raw in os.environ.get("LD_LIBRARY_PATH", "").split(os.pathsep):
        if not raw:
            continue
        lib_dir = Path(raw).expanduser()
        dirs.append(lib_dir)
        dirs.append(lib_dir.parent / "bin")
        if (
            lib_dir.name in ("lib", "lib32", "lib64")
            and lib_dir.parent.name in ("lib", "lib32", "lib64")
        ):
            dirs.append(lib_dir.parent.parent / "bin")
    return dirs


def _llvm_env_bin_dirs() -> list[Path]:
    """Return directories implied by common LLVM environment variables."""
    dirs: list[Path] = []

    llvm_bin = os.environ.get("LLVM_BIN")
    if llvm_bin:
        dirs.append(Path(llvm_bin).expanduser())

    llvm_home = os.environ.get("LLVM_HOME")
    if llvm_home:
        dirs.append(Path(llvm_home).expanduser() / "bin")

    llvm_dir = os.environ.get("LLVM_DIR")
    if llvm_dir:
        root = Path(llvm_dir).expanduser()
        try:
            root = root.resolve()
        except OSError:
            pass
        dirs.append(root / "bin")
        # LLVM_DIR conventionally points to <prefix>/lib/cmake/llvm.
        if (
            root.name == "llvm"
            and root.parent.name == "cmake"
            and len(root.parents) >= 3
        ):
            dirs.append(root.parents[2] / "bin")

    llvm_config = os.environ.get("LLVM_CONFIG")
    if llvm_config:
        bindir = _llvm_config_bindir(llvm_config)
        if bindir is not None:
            dirs.append(bindir)

    return dirs


def find_tool(name: str, llvm_bin: Optional[str] = None) -> str:
    candidates: list[Path] = []
    if llvm_bin:
        candidates.append(Path(llvm_bin).expanduser() / name)

    found = shutil.which(name)
    if found:
        candidates.append(Path(found))

    candidates.extend(directory / name for directory in _ld_library_bin_dirs())
    candidates.extend(directory / name for directory in _llvm_env_bin_dirs())

    llvm_config = shutil.which("llvm-config")
    if llvm_config:
        bindir = _llvm_config_bindir(llvm_config)
        if bindir is not None:
            candidates.append(bindir / name)

    seen = set()
    for cand in candidates:
        key = str(cand)
        if key in seen:
            continue
        seen.add(key)
        if cand.is_file() and os.access(cand, os.X_OK):
            return str(cand)
    raise BoltError(
        f"cannot find {name}; pass --llvm-bin <dir>, add the LLVM bin "
        "directory to PATH, or expose an LLVM installation through "
        "LD_LIBRARY_PATH/LLVM_BIN/LLVM_HOME/LLVM_DIR/LLVM_CONFIG"
    )


@dataclass
class Bolt:
    llvm_bin: Optional[str] = None
    verbose: bool = False

    def __post_init__(self) -> None:
        self.bolt = find_tool("llvm-bolt", self.llvm_bin)
        self.runtime_lib = self._find_runtime_lib()

    def _find_runtime_lib(self) -> Optional[str]:
        tool = Path(self.bolt).resolve()
        roots = [tool.parent.parent, tool.parent.parent.parent]
        candidates = []
        for root in roots:
            for rel in ("lib", "bolt_rt-bins/lib"):
                cand = root / rel / "libbolt_rt_instr.a"
                candidates.append(cand)
        for raw in os.environ.get("LD_LIBRARY_PATH", "").split(os.pathsep):
            if raw:
                candidates.append(Path(raw).expanduser() / "libbolt_rt_instr.a")
        for cand in candidates:
            if cand.is_file():
                return str(cand)
        return None

    def _run(self, argv: list[str], **kwargs) -> subprocess.CompletedProcess:
        if self.verbose:
            print("+ " + " ".join(argv))
        try:
            return subprocess.run(
                argv, env=_env(), check=True, text=True,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, **kwargs
            )
        except subprocess.CalledProcessError as exc:
            raise BoltError(
                f"command failed ({exc.returncode}): {' '.join(argv)}\n"
                f"{exc.stderr[-4000:]}"
            ) from exc

    # -- pipeline steps ----------------------------------------------------

    def instrument(
        self,
        binary: str,
        output: str,
        profile: str,
        extra_opts: Optional[list[str]] = None,
    ) -> None:
        """Insert per-basic-block counters at the machine-code level."""
        output = os.path.abspath(output)
        profile = os.path.abspath(profile)
        argv = [
            self.bolt,
            binary,
            "-o",
            output,
            "-instrument",
            f"-instrumentation-file={profile}",
            f"-instrumentation-binpath={output}",
            "--instrument-calls",
        ]
        if self.runtime_lib:
            argv.append(f"-runtime-instrumentation-lib={self.runtime_lib}")
        if extra_opts:
            argv.extend(extra_opts)
        self._run(argv)
        if not Path(output).exists():
            raise BoltError(f"llvm-bolt did not produce {output}")

    def dump_cfg(
        self,
        binary: str,
        profile: Optional[str] = None,
        only: Optional[str] = None,
        debug_info: bool = True,
    ) -> str:
        """Return the machine CFG dump with execution counts attached."""
        argv = [self.bolt, binary, "-o", "/dev/null", "--print-cfg"]
        if debug_info:
            # BOLT only loads DWARF units (and therefore can annotate
            # instruction addresses with file:line) when asked to update them.
            argv.extend(["--print-debug-info", "--update-debug-sections"])
        if profile:
            argv.append(f"--data={profile}")
        if only:
            argv.append(f"--print-only={only}")
        proc = self._run(argv)
        return proc.stdout

def run_instrumented(binary: str, args: list[str], cwd: Optional[str] = None) -> int:
    try:
        start = time.monotonic_ns()
        subprocess.run([os.path.abspath(binary), *args], cwd=cwd, env=_env(), check=True)
        return time.monotonic_ns() - start
    except subprocess.CalledProcessError as exc:
        raise BoltError(f"instrumented program exited with {exc.returncode}") from exc
