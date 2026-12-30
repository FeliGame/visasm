"""File browsing and analysis jobs for the local workspace."""

from __future__ import annotations

import json
import os
import re
import shlex
import signal
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from threading import Lock, Thread
from uuid import uuid4


SOURCE_EXTENSIONS = {".c", ".cc", ".cpp", ".cxx", ".c++", ".C", ".s", ".S"}
HEADER_EXTENSIONS = {".h", ".hh", ".hpp", ".hxx", ".h++", ".H"}
_CXX_EXTENSIONS = {".cc", ".cpp", ".cxx", ".c++", ".C"}
_PREVIEW_BYTES = 256 * 1024
_DEBUG_LOCATION_RE = re.compile(r"^(.+?):([1-9]\d*)(?::\d+)?$")


def file_kind(path: Path) -> str:
    with path.open("rb") as stream:
        if stream.read(4) == b"\x7fELF":
            return "elf"
    if path.suffix in SOURCE_EXTENSIONS:
        return "source"
    if path.suffix in HEADER_EXTENSIONS:
        return "header"
    return "text"


def text_option(options: dict, name: str, default: str = "") -> str:
    value = options.get(name, default)
    if not isinstance(value, str) or "\0" in value:
        raise ValueError(f"Invalid {name}")
    return value


def split_compiler_command(command: str) -> tuple[list[str], list[str]]:
    tokens = shlex.split(command)
    if not tokens:
        raise ValueError("Enter a compiler command")
    split = next(
        (index for index, token in enumerate(tokens) if token.startswith("-")),
        len(tokens),
    )
    compiler = tokens[:split]
    if not compiler:
        raise ValueError("Compiler command must start with a compiler executable")
    return compiler, tokens[split:]


def _report_payload(report: Path) -> dict:
    text = report.read_text(encoding="utf-8")
    marker = "const DATA = "
    start = text.find(marker)
    if start < 0:
        raise ValueError("Report data is unavailable")
    start += len(marker)
    end = text.find(";\n</script>", start)
    if end < 0:
        raise ValueError("Report data is incomplete")
    return json.loads(text[start:end])


def _canonical_source_file(path: str, source_files: dict) -> str:
    if path in source_files:
        return str(Path(path).resolve())
    candidate = Path(path)
    if candidate.is_absolute():
        try:
            return str(candidate.resolve(strict=True))
        except (OSError, RuntimeError):
            return str(candidate)
    parts = candidate.parts
    matches = {
        str(Path(item).resolve())
        for item in source_files
        if len(Path(item).parts) >= len(parts) and Path(item).parts[-len(parts):] == parts
    }
    return matches.pop() if len(matches) == 1 else path


def build_source_heat(report: Path) -> dict:
    """Extract profile heat per source file and line from an HTML report."""
    payload = _report_payload(report)
    if not payload.get("profile"):
        return {
            "files": {},
            "metrics": {},
            "max_count": 1,
            "run_duration_ns": None,
        }

    source_files = payload.get("source_files") or {}
    instruction_files = payload.get("instruction_files") or {}
    run_duration_ns = payload.get("run_duration_ns")
    files: dict[str, dict[int, int]] = {}
    dynamic_instructions: dict[str, dict[int, int]] = {}
    max_count = 1
    total_dynamic_instructions = 0
    for function in payload.get("functions") or []:
        max_count = max(max_count, int(function.get("exec_count") or 0))
        for block in function.get("blocks") or []:
            count = block.get("count")
            if isinstance(count, (int, float)) and not isinstance(count, bool):
                count = int(count)
                max_count = max(max_count, count)
            else:
                count = None
            insts = block.get("insts") or []
            executable = [
                inst for inst in insts
                if not inst.get("data")
                and not (inst.get("text") or "").lstrip().startswith("!CFI")
            ]
            if count is not None:
                total_dynamic_instructions += count * len(executable)
            for inst in executable:
                if count is None:
                    continue
                match = _DEBUG_LOCATION_RE.fullmatch(inst.get("debug") or "")
                if not match:
                    continue
                raw_file, line_text = match.groups()
                file = instruction_files.get(str(inst.get("addr")), raw_file)
                file = _canonical_source_file(file, source_files)
                counts = files.setdefault(file, {})
                line = int(line_text)
                previous = counts.get(line)
                if previous is None or count > previous:
                    counts[line] = count
                weights = dynamic_instructions.setdefault(file, {})
                weights[line] = weights.get(line, 0) + count

    metrics: dict[str, dict[int, dict]] = {}
    for file, lines in dynamic_instructions.items():
        file_metrics = metrics.setdefault(file, {})
        for line, weight in lines.items():
            share = weight / total_dynamic_instructions if total_dynamic_instructions else 0.0
            duration_ns = (
                round(run_duration_ns * share)
                if isinstance(run_duration_ns, (int, float)) and run_duration_ns > 0
                else None
            )
            file_metrics[line] = {
                "instructions": weight,
                "share": share,
                "duration_ns": duration_ns,
            }
    return {
        "files": files,
        "metrics": metrics,
        "max_count": max_count,
        "run_duration_ns": run_duration_ns,
    }


class AnalysisJob:
    def __init__(
        self,
        directory: Path,
        cwd: Path,
        commands: list[list[str]],
        mode: str,
        *,
        expect_report: bool = True,
    ):
        self.id = uuid4().hex
        self.directory = directory / self.id
        self.directory.mkdir()
        self.report = self.directory / "report.html" if expect_report else None
        self.log = self.directory / "output.log"
        self.cwd = cwd
        self.commands = commands
        self.mode = mode
        self.metadata: dict = {}
        self.extra_env: dict[str, str] = {}
        self.lock = Lock()
        self.process = None
        self.cancelled = False
        self.returncode = None
        self.updated_at = None
        self._source_heat = None
        self.worker = Thread(target=self.run, daemon=True)

    def run(self) -> None:
        env = {**os.environ, "PYTHONUNBUFFERED": "1", **self.extra_env}
        package_parent = str(Path(__file__).resolve().parents[2])
        env["PYTHONPATH"] = os.pathsep.join(filter(None, [package_parent, env.get("PYTHONPATH")]))
        code = 0
        with self.log.open("wb", buffering=0) as log:
            for command in self.commands:
                with self.lock:
                    if self.cancelled:
                        break
                    log.write(("$ " + shlex.join(command) + "\n").encode())
                    try:
                        self.process = subprocess.Popen(
                            command, cwd=self.cwd, env=env, stdout=log, stderr=log,
                            stdin=subprocess.DEVNULL, start_new_session=True,
                        )
                    except OSError as exc:
                        log.write((str(exc) + "\n").encode())
                        code = 1
                        break
                code = self.process.wait()
                if code:
                    break
            if (
                not self.cancelled
                and not code
                and self.report is not None
                and not self.report.is_file()
            ):
                log.write(b"Analysis did not produce a report.\n")
                code = 1
        with self.lock:
            if not code and not self.cancelled:
                self.updated_at = datetime.now(timezone.utc).isoformat()
            self.returncode = code
            self.process = None

    def cancel(self) -> None:
        with self.lock:
            if self.returncode is not None:
                return
            self.cancelled = True
            proc = self.process
        if proc is None:
            return
        try:
            os.killpg(proc.pid, signal.SIGTERM)
            proc.wait(timeout=1)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        except ProcessLookupError:
            pass

    def poll(self, offset: int) -> dict:
        with self.lock:
            code = self.returncode
            cancelled = self.cancelled
            updated_at = self.updated_at
        output = ""
        if self.log.exists():
            with self.log.open("rb") as log:
                log.seek(min(offset, os.fstat(log.fileno()).st_size))
                data = log.read(65536)
                output = data.decode("utf-8", errors="replace")
                offset = log.tell()
        result = {
            "offset": offset,
            "output": output,
            "state": "running" if code is None else "cancelled" if cancelled else "failed" if code else "complete",
            "mode": self.mode,
            "updated_at": updated_at,
        }
        if self.metadata:
            result["metadata"] = dict(self.metadata)
        return result

    def source_heat(self) -> dict:
        if self.mode != "profile" or self.returncode != 0 or self.cancelled:
            raise ValueError("Profile heat data is not ready")
        with self.lock:
            cached = self._source_heat
        if cached is not None:
            return cached
        heat = build_source_heat(self.report)
        with self.lock:
            if self._source_heat is None:
                self._source_heat = heat
            return self._source_heat


class Workspace:
    def __init__(self, root: Path, directory: Path):
        self.root = root.resolve(strict=True)
        if not self.root.is_dir():
            raise ValueError("Workspace root must be a directory")
        self.directory = directory
        self.jobs: dict[str, AnalysisJob] = {}
        self.lock = Lock()
        self.active_jobs: dict[str, AnalysisJob] = {}

    def path(self, value: str) -> Path:
        try:
            # An absolute value replaces self.root; relative values remain
            # anchored at the directory passed to ``visasm serve``.
            return (self.root / value).resolve(strict=True)
        except (OSError, RuntimeError) as exc:
            raise ValueError("Path does not exist or is not accessible") from exc

    def browse(self, value: str) -> dict:
        directory = self.path(value)
        if not directory.is_dir():
            raise ValueError("Select a directory")
        entries = []
        for path in directory.iterdir():
            if path.name.startswith("."):
                continue
            try:
                if path.is_dir():
                    kind = "directory"
                elif path.is_file():
                    kind = file_kind(path)
                else:
                    continue
            except OSError:
                continue
            entries.append({
                "name": path.name, "path": str(path),
                "directory": kind == "directory", "kind": kind,
            })
        entries.sort(key=lambda item: (not item["directory"], item["name"].casefold()))
        filesystem_root = Path(directory.anchor or "/")
        return {
            "root": str(filesystem_root),
            "path": str(directory),
            "parent": None if directory.parent == directory else str(directory.parent),
            "entries": entries,
        }

    def preview(self, value: str) -> dict:
        path = self.path(value)
        if not path.is_file():
            raise ValueError("Select a regular file")
        kind = file_kind(path)
        data = b""
        if kind != "elf":
            with path.open("rb") as stream:
                data = stream.read(_PREVIEW_BYTES + 1)
        return {
            "kind": kind,
            "text": None if b"\0" in data else data[:_PREVIEW_BYTES].decode("utf-8", errors="replace"),
            "truncated": len(data) > _PREVIEW_BYTES,
        }

    def start(self, options: dict) -> AnalysisJob:
        mode = text_option(options, "mode", "profile") or "profile"
        if mode != "profile":
            raise ValueError("Only Profile analysis is supported")
        inputs = options.get("inputs")
        if not isinstance(inputs, list) or not inputs or not all(isinstance(item, str) for item in inputs):
            raise ValueError("Select a source file or an ELF executable")
        files = [self.path(item) for item in inputs]
        if not all(path.is_file() for path in files):
            raise ValueError("Select regular files")
        kinds = [file_kind(path) for path in files]
        sources = [path for path, kind in zip(files, kinds) if kind == "source"]
        header_dirs = list(dict.fromkeys(path.parent for path, kind in zip(files, kinds) if kind == "header"))
        if kinds != ["elf"] and (not sources or any(kind not in ("source", "header") for kind in kinds)):
            raise ValueError("Select at least one source file or one ELF executable")

        primary = sources[0] if sources else files[0]
        cwd = primary.parent
        if not cwd.is_dir():
            raise ValueError("Working directory must be a directory")
        title = primary.stem if sources else primary.name
        args = shlex.split(text_option(options, "arguments"))
        cli = [
            sys.executable, "-m", "visasm.cli", "profile", "--title=" + title,
        ]

        compiler = flags = None
        if kinds != ["elf"]:
            default_compiler = "clang++" if any(path.suffix in _CXX_EXTENSIONS for path in sources) else "clang"
            compiler_command = text_option(options, "compiler_command").strip()
            if compiler_command:
                compiler, flags = split_compiler_command(compiler_command)
            else:
                compiler = shlex.split(text_option(options, "compiler").strip() or default_compiler)
                flags = shlex.split(
                    text_option(options, "flags", "-O2 -fno-jump-tables -g -Wl,-q -lm")
                )
            if not compiler:
                raise ValueError("Select a compiler")

        commands = []
        job = AnalysisJob(self.directory, cwd, commands, mode)
        binary = files[0]
        sensitivity_json = None
        if compiler is not None:
            binary = job.directory / "program"
            commands.append([
                *compiler, *(str(path) for path in sources), *flags,
                *("-I" + str(path) for path in header_dirs), "-o", str(binary),
            ])
            sensitivity_json = job.directory / "function-sensitivity.json"
            hotspots = [
                sys.executable, "-m", "visasm.cli", "hotspots",
                "--best-effort",
                "--output", str(sensitivity_json),
                "--work-dir", str(job.directory / "hotspots"),
                "--compiler-command", shlex.join(compiler),
                "--baseline", "long-double",
                "--runs", "2",
                "--warmups", "1",
                "--timeout", "300",
                "--run-cwd", str(cwd),
            ]
            for flag in flags:
                hotspots.append("--compile-flag=" + flag)
            for directory in header_dirs:
                hotspots.extend(["--include-dir", str(directory)])
            for argument in args:
                hotspots.append("--run-arg=" + argument)
            hotspots.extend(str(path) for path in sources)
            commands.append(hotspots)
        cli.extend(["--work-dir", str(job.directory / "profile")])
        if sensitivity_json is not None:
            cli.extend(["--function-sensitivity", str(sensitivity_json)])
        commands.append([*cli, "--output", str(job.report), str(binary), "--", *args])
        job.metadata = {
            "sources": [str(path) for path in sources],
            "headers": [
                str(path) for path, kind in zip(files, kinds) if kind == "header"
            ],
            "header_dirs": [str(path) for path in header_dirs],
            "compiler": list(compiler) if compiler else None,
            "flags": list(flags) if flags else [],
            "arguments": list(args),
            "cwd": str(cwd),
            "binary": str(binary),
            "title": title,
            "function_sensitivity": (
                str(sensitivity_json) if sensitivity_json is not None else None
            ),
        }

        with self.lock:
            active_job = self.active_jobs.get(mode)
            if active_job and active_job.returncode is None:
                job.directory.rmdir()
                raise ValueError(f"{mode.title()} is already running")
            self.jobs[job.id] = self.active_jobs[mode] = job
            job.worker.start()
        return job

    def close(self) -> None:
        for job in self.active_jobs.values():
            job.cancel()
        for job in self.active_jobs.values():
            job.worker.join()
