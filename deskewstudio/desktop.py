#!/usr/bin/env python3
"""
Native desktop window for DeskewStudio.

The UI is the same WebGL viewer the server has always served — this only changes
where it is hosted. In a browser tab the viewer competes with the browser for
keystrokes, and the collisions are destructive: Ctrl+W closes the tab mid-scan,
Ctrl+R throws away loaded clouds, F12 opens devtools instead of the Save-as
prompt the viewer binds it to. An OS window has no tab strip and no omnibox, so
those chords have nothing to act on.

Flask runs on a daemon thread bound to loopback; webview.start() takes the main
thread — a hard requirement of the Windows backend — and returns when the user
closes the window, at which point the daemon threads (server, job runner) go
down with the process.
"""

import socket
import sys
import threading
import time
from pathlib import Path

WINDOW_TITLE  = 'DeskewStudio'
WINDOW_SIZE   = (1600, 950)
WINDOW_MIN    = (1100, 700)

# WebView2 defaults to an in-memory profile. The viewer keeps its light/dark
# choice in localStorage, so point it at a real directory or the theme resets
# on every launch.
STORAGE_DIR   = Path.home() / '.deskewstudio' / 'webview'

_RUNTIME_HELP = """
  No webview backend available.

  On Windows this needs the Microsoft Edge WebView2 runtime, which ships with
  Windows 11 and current Edge, but can be installed standalone from:
      https://developer.microsoft.com/microsoft-edge/webview2/

  On Linux:   pip install pywebview[qt]   (or [gtk])
"""


# ── Port selection ──────────────────────────────────────────────────

def find_free_port(preferred=5173):
    """Return `preferred` if it is bindable, otherwise an OS-assigned port.

    Two DeskewStudio windows at once is a reasonable thing to want, and in a
    desktop window nothing depends on the port being a memorable number — the
    frontend only ever fetches relative URLs.
    """
    for candidate in (preferred, 0):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                s.bind(('127.0.0.1', candidate))
                return s.getsockname()[1]
            except OSError:
                continue
    raise RuntimeError('no free loopback port')


def _wait_until_serving(port, timeout=15.0):
    """Block until Flask accepts connections, so the window never loads early.

    Without this the webview races the server and lands on a connection-refused
    page, which looks like a crash and needs a manual reload to clear.
    """
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.settimeout(0.25)
            if s.connect_ex(('127.0.0.1', port)) == 0:
                return True
        time.sleep(0.05)
    return False


# ── Launch ──────────────────────────────────────────────────────────

def launch(port=5173, debug=False):
    """Open the viewer in a native window. Blocks until the window closes.

    Returns True once the window has run and closed, or False if no webview
    backend is available — the caller is expected to fall back to a browser
    rather than leave the user with nothing.
    """
    try:
        import webview
    except ImportError:
        print('  pywebview is not installed  (pip install pywebview)')
        return False

    from .server import serve

    port = find_free_port(port)
    threading.Thread(
        target=serve, args=(port,), name='deskewstudio-server', daemon=True
    ).start()

    if not _wait_until_serving(port):
        print(f'  Server did not come up on port {port}.')
        return False

    print(f'\n  {WINDOW_TITLE}  ->  native window  (serving on 127.0.0.1:{port})')
    print('  Close the window to quit\n')

    STORAGE_DIR.mkdir(parents=True, exist_ok=True)

    window = webview.create_window(
        WINDOW_TITLE,
        f'http://127.0.0.1:{port}',
        width=WINDOW_SIZE[0], height=WINDOW_SIZE[1],
        min_size=WINDOW_MIN,
        confirm_close=False,
        text_select=False,      # dragging in the 3D view should not select text
    )

    try:
        webview.start(
            debug=debug,
            private_mode=False,
            storage_path=str(STORAGE_DIR),
        )
    except Exception as e:
        print(f'  Could not open a native window: {e}')
        print(_RUNTIME_HELP)
        return False

    return True
