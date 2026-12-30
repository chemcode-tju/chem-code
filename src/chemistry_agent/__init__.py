"""Chem Code desktop and research services."""

from pathlib import Path

MODULE_ROOT = Path(__file__).resolve().parent.parent
WEB_DIRECTORY = MODULE_ROOT / "chemistry_agent" / "frontend"
# A source checkout and a wheel expose the same module names to launchers and MCP.
if MODULE_ROOT.name == "src" and (MODULE_ROOT.parent / "pyproject.toml").is_file():
    WEB_DIRECTORY = MODULE_ROOT.parent / "frontend"
    __path__.append(str(MODULE_ROOT.parent / "backend"))
    __path__.append(str(MODULE_ROOT.parent / "apps" / "monitor"))

__version__ = "0.2.1"
