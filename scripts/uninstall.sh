#!/bin/bash
# Removes the CineHarbor app and service. Your movies, shows and settings are kept
# unless you pass --purge (which deletes settings, never media).
set -euo pipefail
LABEL="app.cineharbor.core"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
# The menu bar icon (Core put it in place, with its own launchd file).
launchctl bootout "gui/$(id -u)/app.cineharbor.menu" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/app.cineharbor.menu.plist"
rm -rf "$HOME/Applications/CineHarbor Menu.app"
rm -rf "$HOME/Library/Application Support/CineHarbor/app"
if [[ "${1:-}" == "--purge" ]]; then
  rm -rf "$HOME/Library/Application Support/CineHarbor" "$HOME/Library/Logs/CineHarbor"
fi
echo "CineHarbor removed."
