"""Function-level precision sensitivity analysis for VISASM profiles."""

from .engine import (
    FunctionHotspotError,
    HotspotOptions,
    analyze_function_hotspots,
)

__all__ = [
    "FunctionHotspotError",
    "HotspotOptions",
    "analyze_function_hotspots",
]
