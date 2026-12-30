"""Chem Code desktop and research services."""

from pathlib import Path

MODULE_ROOT = Path(__file__).resolve().parent.parent
# A source checkout and a wheel expose the same module names to launchers and MCP.
if MODULE_ROOT.name == "src" and (MODULE_ROOT.parent / "pyproject.toml").is_file():
    __path__.append(str(MODULE_ROOT.parent / "apps" / "monitor"))

__version__ = "0.2.1"
