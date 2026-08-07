#!/usr/bin/env python3
"""
DeskewStudio entrypoint.

    python run.py                 # start the server, open the browser
    python run.py scan.pcd        # start with a cloud pre-loaded
    python run.py a.pcd b.pcd     # compare mode
"""

import sys

from deskewstudio.server import main

if __name__ == '__main__':
    main(sys.argv[1:])
