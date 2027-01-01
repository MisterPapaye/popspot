#!/usr/bin/bash
# Retire Popspot. Avec --purge : efface aussi le lecteur, sa clé et le cache.
set -euo pipefail
uuid=popspot@local
data="${XDG_DATA_HOME:-$HOME/.local/share}"
units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"

gnome-extensions disable "$uuid" 2>/dev/null || true
systemctl --user disable --now popspot.service popspot-update.timer 2>/dev/null || true
rm -f -- "$units"/popspot.service "$units"/popspot-update.service "$units"/popspot-update.timer
systemctl --user daemon-reload
rm -rf -- "$data/gnome-shell/extensions/$uuid"
if [[ "${1:-}" == --purge ]]; then
  rm -rf -- "$data/popspot" "${XDG_CACHE_HOME:-$HOME/.cache}/popspot"
  dconf reset -f /org/gnome/shell/extensions/popspot/ 2>/dev/null || true
  secret-tool clear kind refresh-token xdg:schema org.gnome.shell.extensions.popspot 2>/dev/null || true
  echo "Popspot, sa clé et ses données sont supprimés."
else
  echo "Popspot est retiré. Le lecteur et la clé sont conservés (--purge pour tout effacer)."
fi
