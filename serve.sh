#!/bin/sh
# Serve the editor on http://localhost:8404/ (Web MIDI needs localhost or https)
cd "$(dirname "$0")" && exec python3 -m http.server "${1:-8404}" --bind 127.0.0.1
