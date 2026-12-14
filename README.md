# .md Companion

Lecteur et éditeur de documents Markdown pour le bureau, sous Windows 11 et Linux. On ouvre un fichier `.md` d'un double-clic, on le lit mis en forme, puis on le modifie en mode visuel ou directement dans la source, sans que le fichier soit jamais réécrit ni déformé sans raison.

## Fonctionnalités

- **Lecture** : rendu GitHub Flavored Markdown (tableaux, listes de tâches, alertes, notes de bas de page, emojis, HTML intégré), plan du document, recherche, zoom, thème clair ou sombre, impression et export PDF ou HTML.
- **Édition** : mode visuel ou source Markdown, enregistrement en conservant l'encodage et les fins de ligne du fichier, brouillons de récupération, détection des modifications faites par un autre programme.
- **Bureau** : onglets, fichiers récents, restauration de la session, instance unique, association des fichiers `.md`, raccourcis clavier, utilisation complète au clavier.
- Les scripts éventuellement présents dans un document ne sont jamais exécutés.

## Installation

Les fichiers d'installation sont joints à chaque [release](../../releases) :

| Système | Fichier | Installation |
|---|---|---|
| Windows 11 | `mdCompanion-Setup-<version>.exe` | Lancer l'installeur (pour soi seul, sans droits administrateur, ou pour tous les utilisateurs). |
| Fedora, RHEL | `mdCompanion-<version>-1.x86_64.rpm` | `sudo dnf install ./mdCompanion-<version>-1.x86_64.rpm` |
| Debian, Ubuntu | `mdCompanion_<version>_amd64.deb` | `sudo apt install ./mdCompanion_<version>_amd64.deb` |

Sous Linux, WebKitGTK 4.1 est requis (Fedora 38+, Debian 12+, Ubuntu 22.04+). L'installeur Windows n'est pas signé : Windows peut afficher un avertissement à la première installation.

### Vérifier les fichiers

Chaque release contient `SHA256SUMS` (empreintes des fichiers) et `SHA256SUMS.asc` (signature de ces empreintes par la clé du projet).

Clé de signature : [`meme-pas-dev.asc`](meme-pas-dev.asc), « Meme-Pas-Dev (signature des versions) », empreinte :

```
CB07 04C4 201C 6E84 48D0  CA0C 60BA E6CC 8C60 BEFC
```

Dans le dossier où se trouvent les fichiers téléchargés :

```sh
gpg --import meme-pas-dev.asc
gpg --verify SHA256SUMS.asc SHA256SUMS
sha256sum -c --ignore-missing SHA256SUMS
```

La signature doit être déclarée valide (« Good signature ») avec l'empreinte ci-dessus, et chaque fichier téléchargé marqué `OK`. Sous Windows, l'empreinte d'un fichier s'obtient avec `Get-FileHash mdCompanion-Setup-<version>.exe` dans PowerShell, à comparer à la ligne correspondante de `SHA256SUMS`.

## Compiler

Prérequis : Rust stable et la CLI Tauri 2 (`cargo install tauri-cli --version "^2" --locked`) ; sous Linux, les dépendances WebKitGTK 4.1 (voir les prérequis de Tauri) ; sous Windows, Visual Studio Build Tools avec le développement C++.

```sh
cd tauri/src-tauri
cargo run            # version de développement
cargo tauri build    # version optimisée et paquets d'installation
```

## Sécurité

Signaler une vulnérabilité : voir [SECURITY.md](SECURITY.md).

## Licence

MIT, © Meme-Pas-Dev. Composants tiers : Toast UI Editor (MIT, `tauri/ui/vendor/toastui/LICENSE`), polices Source Sans 3, Source Serif 4 et JetBrains Mono (SIL Open Font License 1.1, `tauri/ui/fonts/`).
