#!/usr/bin/bash
# Installe Popspot, ou applique les changements du dépôt, sans rouvrir la session.
set -euo pipefail
src="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
uuid=popspot@local
data="${XDG_DATA_HOME:-$HOME/.local/share}"
ext="$data/gnome-shell/extensions/$uuid"
units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"

for cmd in glib-compile-schemas gnome-extensions systemctl curl tar; do
  command -v "$cmd" >/dev/null || { echo "Il manque la commande : $cmd" >&2; exit 1; }
done

first=
[[ -e "$ext/extension.js" ]] || first=1
mkdir -p "$ext/releases" "$units"

# Le chargeur ne change presque jamais ; GNOME ne le relit qu'à l'ouverture de session.
relogin=
if [[ -z "$first" ]] && ! cmp -s "$src/extension/extension.js" "$ext/extension.js"; then
  relogin=1
fi
cp "$src"/extension/{metadata.json,extension.js,prefs.js,stylesheet.css} "$ext/"
mkdir -p "$ext/schemas" "$ext/icons" "$ext/bin"
cp "$src"/extension/schemas/*.xml "$ext/schemas/"
cp "$src"/extension/icons/* "$ext/icons/"
install -m 755 "$src/extension/bin/popspot-update" "$ext/bin/popspot-update"
glib-compile-schemas --strict "$ext/schemas"

# GNOME garde le code en mémoire selon son adresse : chaque version a son dossier.
if ! diff -rq "$src/extension/app" "$ext/app/" >/dev/null 2>&1; then
  last="$(find "$ext/releases" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | grep -E '^[0-9]+$' | sort -n | tail -1 || true)"
  n=$(( ${last:-0} + 1 ))
  cp -r "$src/extension/app" "$ext/releases/$n"
  ln -sfn "releases/$n" "$ext/app"
  # Garder la version précédente pour pouvoir revenir en arrière.
  find "$ext/releases" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | grep -E '^[0-9]+$' | sort -n | head -n -2 |
    while read -r old; do rm -rf -- "${ext:?}/releases/$old"; done
  echo "Version $n en place."
else
  echo "Code déjà à jour."
fi

cp "$src"/systemd/popspot* "$units/"
systemctl --user daemon-reload
if [[ ! -x "$data/popspot/soloist" ]]; then
  echo "Téléchargement de Spotify Soloist…"
  "$ext/bin/popspot-update"
fi
systemctl --user enable --now popspot-update.timer

if [[ -n "$first" ]]; then
  cat <<'FIN'

Installé. Il reste à :
  1. fermer puis rouvrir la session (la première fois seulement) ;
  2. lancer : gnome-extensions enable popspot@local
  3. lancer : gnome-extensions prefs popspot@local   et suivre les deux étapes.
FIN
else
  gnome-extensions disable "$uuid"
  sleep 1
  gnome-extensions enable "$uuid"
  echo "Extension rechargée."
  [[ -z "$relogin" ]] || echo "Le chargeur a changé : il sera pris en compte à la prochaine ouverture de session."
fi
