"""Trusted packaged entry: ignore user Python configuration; load only the locked site directory."""
from pathlib import Path
import runpy
import sys

if len(sys.argv) < 3:
    raise SystemExit("missing locked site directory or entry script")
site_dir = Path(sys.argv[1]).resolve(strict=True)
entry = Path(sys.argv[2]).resolve(strict=True)
if not site_dir.is_dir() or not entry.is_file():
    raise SystemExit("invalid packaged Python resources")
# Do not execute .pth files or consult PYTHONPATH / user site directories.
sys.path[:0] = [str(site_dir), str(entry.parent)]
sys.argv = [str(entry), *sys.argv[3:]]
runpy.run_path(str(entry), run_name="__main__")
