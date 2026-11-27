"""DeskewStudio — deskew, merge and view rotating-platform lidar scans in one place."""

import sys
from pathlib import Path

__version__ = '0.1.0'

PROJECT_ROOT = Path(__file__).resolve().parent.parent
PCD_DIR      = PROJECT_ROOT / 'data' / 'pcds'


def pcd_output_path(name):
    """Resolve a PCD output name to data/pcds/, creating the folder on demand.

    A bare filename ('scan.pcd') lands in data/pcds/ so runs never litter the
    project root. Anything carrying a directory — 'sub/scan.pcd', or an absolute
    path — is honoured as written, which keeps `-o` an escape hatch.
    """
    p = Path(name)
    if not p.is_absolute() and len(p.parts) == 1:
        p = PCD_DIR / p
    p.parent.mkdir(parents=True, exist_ok=True)
    return p


def enable_utf8_console():
    """Stop non-ASCII progress output from crashing narrow console codepages.

    Windows consoles often default to cp1252 (or cp437), where printing a
    degree sign or an arrow raises UnicodeEncodeError and takes the whole
    server down. Re-encode as UTF-8 and degrade unprintable characters instead.
    """
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding='utf-8', errors='replace')
        except (AttributeError, ValueError, OSError):
            pass    # not a real console (piped, captured, embedded) — nothing to do
