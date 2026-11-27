#!/usr/bin/env python3
"""
DeskewStudio entrypoint.

    python run.py                 # open the viewer in its own window
    python run.py scan.pcd        # start with a cloud pre-loaded
    python run.py a.pcd b.pcd     # compare mode

    python run.py --web           # serve to a browser tab instead
    python run.py --port 5200     # pin the loopback port
    python run.py --debug         # enable webview devtools
"""

import sys

from deskewstudio.server import main

if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
