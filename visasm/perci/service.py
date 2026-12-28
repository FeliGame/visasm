"""Perci-Tuner job orchestration, isolated from the Profile workspace."""

from __future__ import annotations

import shutil
from pathlib import Path

from .runner import (
    find_perci_root,
    normalize_algorithm,
    normalize_search_options,
    prepare_perci_commands,
    select_function_names,
)


def start_perci_job(workspace, options: dict):
    """Create and start a Perci-Tuner job for a completed Profile report."""
    from ..web.workspace import AnalysisJob, _report_payload

    report_id = options.get("report_id")
    if not isinstance(report_id, str) or not report_id.strip():
        raise ValueError("Missing Profile report id")
    report_id = report_id.strip()

    functions = options.get("functions")
    if (
        not isinstance(functions, list)
        or not functions
        or not all(isinstance(item, str) and item for item in functions)
    ):
        raise ValueError("Select at least one Profile function")

    algorithm = normalize_algorithm(options.get("algorithm"))
    search_options = normalize_search_options(options.get("search_options"))

    with workspace.lock:
        profile_job = workspace.jobs.get(report_id)
        active = workspace.active_jobs.get("perci")
        if active is not None and active.returncode is None:
            raise ValueError("Perci-Tuner is already running")
    if profile_job is None or profile_job.mode != "profile":
        raise ValueError("Profile report not found")
    if (
        profile_job.cancelled
        or profile_job.returncode != 0
        or profile_job.report is None
        or not profile_job.report.is_file()
    ):
        raise ValueError("Profile report is not ready")

    sources = [
        Path(item) for item in (profile_job.metadata.get("sources") or [])
    ]
    if not sources:
        raise ValueError(
            "Perci-Tuner requires a Profile run started from C/C++ source files"
        )
    payload = _report_payload(profile_job.report)
    selected = select_function_names(payload, functions)
    perci_root = find_perci_root()

    job = AnalysisJob(
        workspace.directory,
        workspace.root,
        [],
        "perci",
        expect_report=False,
    )
    try:
        prepared = prepare_perci_commands(
            perci_root=perci_root,
            work_dir=job.directory,
            sources=sources,
            header_dirs=[
                Path(item)
                for item in (profile_job.metadata.get("header_dirs") or [])
            ],
            flags=profile_job.metadata.get("flags") or [],
            arguments=profile_job.metadata.get("arguments") or [],
            original_cwd=Path(profile_job.metadata.get("cwd") or workspace.root),
            compiler=profile_job.metadata.get("compiler"),
            functions=selected,
            algorithm=algorithm,
            search_options=search_options,
        )
    except Exception:
        shutil.rmtree(job.directory, ignore_errors=True)
        raise

    job.cwd = prepared.cwd
    job.commands.extend(prepared.commands)
    job.extra_env = prepared.extra_env
    job.metadata = {
        **prepared.metadata,
        "report_id": report_id,
        "profile_title": profile_job.metadata.get("title") or "Profile",
        "algorithm": algorithm,
        "selected_functions": selected,
    }

    with workspace.lock:
        active = workspace.active_jobs.get("perci")
        if active is not None and active.returncode is None:
            shutil.rmtree(job.directory, ignore_errors=True)
            raise ValueError("Perci-Tuner is already running")
        workspace.jobs[job.id] = workspace.active_jobs["perci"] = job
        job.worker.start()
    return job
