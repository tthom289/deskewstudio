"""DeskewStudio — deskew, merge and view rotating-platform lidar scans in one place."""

import sys

__version__ = '0.1.0'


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
