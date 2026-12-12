from pathlib import Path

# services/parser/src/cashlit_parser/paths.py -> repo root is four levels up.
REPO_ROOT = Path(__file__).resolve().parents[4]


def config_path(name: str) -> Path:
    """Absolute path of a file in the repo-level config/ folder."""
    return REPO_ROOT / "config" / name
