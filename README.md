# Popspot

Spotify dans la barre du haut de GNOME, sans garder l'application Spotify ouverte.

![Accueil, titres likés et menu du clic droit](docs/popspot.png)

- **Lecteur** : pochette, lecture, aléatoire, répétition, volume, titres likés.
- **Accueil** : éléments épinglés, playlists en cours, écoutes récentes, suggestions.
- **Bibliothèque** : playlists, albums, titres likés (derniers ajouts d'abord), récents, file d'attente, recherche.
- **Clic droit** : file d'attente, ajout à une playlist, like, artiste, album, partage.
- **Bouton de la barre** : clic du milieu pour lire ou mettre en pause, molette pour le volume.
- Touches multimédia prises en charge (MPRIS).

Le son est joué par [Spotify Soloist](https://developer.spotify.com/dashboard/soloist), le lecteur officiel sans fenêtre. Il est téléchargé chez Spotify à l'installation et n'est pas inclus dans ce dépôt.

## Prérequis

- GNOME Shell 50 (développé sur Fedora 44)
- un compte Spotify Premium
- `curl`, `tar`, `glib-compile-schemas`

## Installation

```bash
git clone https://github.com/MisterPapaye/popspot.git
cd popspot
./install.sh
```

La première fois, ferme puis rouvre la session, et lance :

```bash
gnome-extensions enable popspot@local
gnome-extensions prefs popspot@local
```

Dans les préférences :

1. **Lecteur** : crée une clé Soloist, colle-la, puis choisis « Popspot » dans la liste des appareils de l'application Spotify (une seule fois, sur le même réseau).
2. **Bibliothèque** : crée une application Spotify (« Web API »), ajoute l'adresse de retour `http://127.0.0.1:43822/callback`, colle le Client ID et connecte-toi.

## Modifier le code

Modifie les fichiers du dépôt, puis relance `./install.sh` : l'extension est rechargée sans fermer la session. Seul un changement de `extension/extension.js` demande de la rouvrir.

GNOME garde en mémoire le code déjà chargé. L'installateur copie donc `extension/app/` dans un nouveau dossier `releases/<n>/` et fait pointer le lien `app` dessus. La version précédente est conservée.

| Chemin | Rôle |
| --- | --- |
| `extension/extension.js` | chargeur |
| `extension/app/main.js` | bouton de la barre, démarrage |
| `extension/app/lib/popup.js` | interface |
| `extension/app/lib/menu.js` | menu du clic droit |
| `extension/app/lib/library.js` | bibliothèque, cache, tri, suggestions |
| `extension/app/lib/api.js` | API web Spotify et connexion |
| `extension/app/lib/soloist.js` | dialogue avec le lecteur |
| `extension/app/lib/queue.js` | file d'attente modifiable |
| `extension/app/lib/mpris.js` | touches multimédia |
| `extension/app/lib/covers.js` | pochettes |
| `extension/prefs.js` | préférences |
| `extension/bin/popspot-update` | mise à jour de Soloist |
| `systemd/` | services du lecteur et de sa mise à jour |

Soloist expire 90 jours après sa publication : un minuteur systemd le met à jour chaque semaine.

## Données personnelles

Rien de personnel n'est stocké dans le dépôt :

- jeton Spotify : trousseau GNOME ;
- clé Soloist et session du lecteur : `~/.local/share/popspot/player/` ;
- cache : `~/.cache/popspot/`.

## Dépannage

```bash
systemctl --user status popspot.service
journalctl --user -b -g popspot
```

## Désinstallation

```bash
./uninstall.sh           # garde le lecteur et sa clé
./uninstall.sh --purge   # efface tout
```

Projet personnel, sans lien avec Spotify AB.
