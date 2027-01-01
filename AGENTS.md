# AGENTS.md — SoundFart (règles permanentes)

`AGENTS.md` est la seule source de règles agents — ne pas créer de `CLAUDE.md`, `.devin/rules/` ni fichier concurrent. Le code réel fait foi : si la doc diverge, corriger la doc après vérification.

## Never

- Ne jamais modifier les originaux audio (bibliothèque, fichiers importés, enregistrements) ni les données utilisateur (`SoundFart-data`, config, `tools\`).
- Les fichiers sources du projet (code, docs, scripts) se modifient normalement ; « hors SoundFart-data » ne concerne que les données utilisateur.
- Ne jamais contourner `contextIsolation`, `nodeIntegration: false` ou `sandbox: true`.
- Ne jamais embarquer ni installer VB-CABLE (licence) — `cable:openPage` ouvre uniquement `https://vb-audio.com/Cable/` après clic.
- Ne jamais committer de secrets ni données personnelles.
- Ne jamais prétendre qu'une feature est testée sans l'avoir réellement testée (voir « Vérification »).
- Jamais de `catch {}` silencieux qui masque le diagnostic.
- `ELECTRON_RUN_AS_NODE` ne doit pas rester actif pour tester l'exe (sinon sortie silencieuse).

## Always / Ask first

- **Always** : `node --check` sur chaque JS modifié ; `npm test` ; `npm run dist` après changement fonctionnel ; `git push` après chaque commit ; statuts honnêtes dans `suivi.tsv`.
- **Ask first** : nouvelle dépendance, refonte d'un module, changement de comportement audio, push sur `main` sans autorisation, force-push ou réécriture d'historique.

## Multiplateforme (Windows + Linux)

- `main.js` expose `IS_WIN` / `IS_LINUX` ; `src/*.js` lisent `window.sf.platform` (exposé par `preload.js`). Toujours garder une branche `process.platform === 'win32'` explicite pour tout appel Windows-only — jamais d'exécution aveugle de `.exe`, `csc.exe`, `taskkill`, `powershell` ou des `.cs` (AudioEndpoint/AudioTap, WASAPI).
- Windows-only assumé (désactivé proprement sous Linux, sans bloquer le démarrage) : AudioEndpoint CABLE, VB-CABLE (pilote + écran d'invitation), restauration micro Windows. Sous Linux, `main/linux-cable.js` fournit l'équivalent PipeWire : null-sink `soundfart_cable` via `pactl` (sink « SoundFart-Cable » pour Discord) + **micro virtuel `soundfart_micro`** créé par `module-remap-source` (miroir du `.monitor`) et `module-loopback` (vrai micro → sink, 30 ms) — le mélange voix+sons est fait par le serveur audio, la **source par défaut** passe sur `soundfart_micro` et le renderer ne capture JAMAIS le micro sous Linux (`micMixOn`/`needMic` forcés faux dans `app.js`, réglages micro masqués dans `settings.js`). `pactl get-default-source` ne sait pas nommer un monitor de null-sink, la lecture passe par la metadata WirePlumber `default.audio.source` (nom du nœud) avec repli pactl. AudioTap « audio du PC » = `parec` sur le monitor du sink par défaut. Voir SPECIFICATION.md §10.
- `main/media-tools.js` : binaires par plateforme — Windows = `ffmpeg.exe` (gyan.dev) + `yt-dlp.exe` ; Linux = `ffmpeg`/`yt-dlp` (asset `yt-dlp_linux`, build statique BtbN tag épinglé). Tout téléchargement reste vérifié SHA-256 ; `chmod 0o755` après install sous Linux. Ne jamais télécharger de binaire Windows sous Linux.
- Processus enfants : `killTree` = `taskkill /T` sous Windows, `kill(-pid)` (groupe, `detached` au spawn) ailleurs ; `will-quit` tue l'arbre avant de restaurer le micro.
- Builds : `npm run dist` (Windows portable, préserve l'existant) et `npm run dist:linux` (AppImage x64 — **nécessite Linux** ; sous Windows passer par le workflow `.github/workflows/build-linux.yml`).
- Les fonctionnalités portables (bibliothèque, lecture/édition, favoris, enregistreur micro, import YouTube, i18n, crash reporting opt-in) ne doivent jamais être conditionnées par la plateforme.

## Architecture (contraignante)

```
main.js          # process main : IPC, fenêtre, config, audio natif, raccourcis, watchdog micro
main/media-tools.js # ffmpeg (coupe MP3) + yt-dlp : createMediaTools(deps) injectees
preload.js       # contextBridge : surface API exposée au renderer
src/app.js       # renderer core : état/config, moteur Web Audio, rendu, init
src/normalize.js # normalisation LUFS (chargé avant app.js)
src/edit-sound.js# éditeur de son (trim, fade, volume, norm)
src/settings.js  # panneau réglages + export/import config
src/recorder.js  # enregistreur multi-sources
src/youtube.js   # import YouTube (yt-dlp)
src/index.html   # page unique (CSP stricte)   ·   src/style.css : thème
src/tap-processor.js  # AudioWorklet : PCM AudioTap -> graphe audio
src/voice-gate.js     # AudioWorklet : traitement vocal (filtre + noise gate)
lib/audio-utils.js    # fonctions pures partagées main/renderer (window.SFUtils)
lib/media-permission.js # décision permissions média (getUserMedia/displayMedia)
test/            # node:test (npm test) + drivers CDP manuels cdp-*.js (VALIDATION.md)
AudioEndpoint.cs # bascule micro Windows (compilé csc.exe à la volée)
AudioTap.cs      # loopback WASAPI -> PCM stdout
assets/          # icône exe + sons par défaut
*.bat/*.ps1      # run-dev, build, test-env, regen-suivi
suivi.tsv/html   # journal de suivi (régénérer le html après tsv)
```

Contraintes à ne pas casser :

- Chemins : réglages/outils/logs dans `%APPDATA%\SoundFart` (userData Electron) ; les fichiers créés par l'app (sons copiés `sons/`, `imports/`, `recordings/`, `cuts/`) dans le **dossier de sons choisi** (`settings.storageDir`, obligatoire dès le 1er ajout — plus de défaut implicite). `--test-profile` → `%TEMP%\SoundFart-test`. Migration unique `SoundFart-data` → AppData au 1er lancement (marqueur `.migrated-from-portable`). Jamais de `%APPDATA%` codé en dur : `app.getPath('userData')` / `storageRoot()`.
- PCM AudioTap : float32 **stéréo** 48 kHz = **8 octets/frame** — tout découpage aligné (`main.js` tapPcmRem) ; worklet : `outputChannelCount:[2]`, `numberOfInputs:0`, `'flush'` avant `rec.start`.
- Restauration micro : **automatique** uniquement si `audio-restore.json` existe (preuve d'une bascule SoundFart) — jamais écraser un choix manuel (watchdog suspend la surveillance si l'entrée change hors app). **Exception explicite** : l'action utilisateur « Restaurer mon micro » / proposition « coincé sur câble » (`audio:restore` force=true) peut rebasculer des rôles virtuels→non-virtuels même sans marqueur — c'est une réparation demandée, pas une restauration automatique.
- Crash renderer `AudioContext` (exitCode -1/143) : bug connu non résolu — le signaler s'il réapparaît, ne pas le masquer.
- `yt-dlp`/`ffmpeg` : versions épinglées + SHA-256 (yt-dlp auto-mis à jour ~hebdo vérifiée par hash, `--ignore-config` appliqué) ; `runYt` timeout 2 min ; `yt:download` template unique par requête.
- `config.json` : écriture atomique + `.bak` ; corrompu → `.broken-<ts>` + fallback `.bak` ; `normalizeCfg` valide/déduplique à l'import.

## Commandes

Node.js ≥ 18 requis (`node:test`) ; Electron 45.

```
npm test          # tests unitaires (node:test)
npm run dist      # build portable -> dist\SoundFart.exe
npm start         # dev
node --check <f>  # syntaxe JS
# Lancement test : ./test-env.bat, ou sous bash : env -u ELECTRON_RUN_AS_NODE ./dist/SoundFart.exe [--test-profile]
```

## Pièges d'environnement

- Git Bash mange les flags `/x` de `csc.exe` → utiliser `-nologo -target:exe …` (ou cmd).
- `npm run dist` échoue si `dist\SoundFart.exe` tourne (verrou fichier) — faire fermer l'app d'abord.
- `.bat` neutralisent déjà `ELECTRON_RUN_AS_NODE` ; en bash, préfixer `env -u`.

## Git

- `C:\Program Files\Git\cmd\git.exe`. Remote : `git@github.com:sidburn99-ux/SoundFart.git` — **SSH uniquement** (`~/.ssh/id_ed25519`).
- Commits locaux sur la branche de travail, `git push` après chaque commit — jamais de push direct sur `main` sans autorisation (PR via `gh pr create` pour docs et changements multi-fichiers).
- **Toujours une branche** (`feat/…`, `fix/…`, `docs/…`) même pour un petit fix — jamais de commit direct sur `main` ; le merge n'intervient que sur ordre explicite de l'utilisateur.
- Un commit par changement cohérent, message en français axé « pourquoi » + trailer Devin. Vérifier le diff avant ; jamais de secrets, temporaires ou changements étrangers.

## Travail

- Subagents (`run_subagent`) : audits, exploration parallèle, bugs complexes — quand pertinent, pas systématiquement.
- Ne pas s'arrêter avant la fin ; enchaîner les corrections indépendantes. Question seulement si blocage réel.
- Pas de refonte ni de feature non demandée. Préserver ce qui fonctionne ; en cas de doute, ne pas modifier.

## Vérification — honnêteté obligatoire

- Distinguer : écrit / compilé / testé auto / testé réel / validé terrain ; sinon statut « NON testé ».
- UI : lancement + `soundfart.log` vérifié. Audio : niveau non nul mesuré, pas juste « fichier créé ».

## Documentation

- Livraison/release : invoquer le skill `release` (`.devin/skills/release/SKILL.md`) — il exécute la Definition of Done.
- `suivi.tsv` + `suivi.html` (régénérer via `regen-suivi.ps1`) : à jour à chaque changement significatif ; le TSV est la source, le HTML jamais édité à la main.
- Tout changement de comportement → mettre à jour les docs impactées (`SPECIFICATION.md` pour le technique, `GUIDE.md` pour l'utilisateur, `README.md` si visible) ; jamais de comportement documenté qui n'existe pas.
- `reliability/FINDINGS.md` : registre canonique des anomalies de la campagne de fiabilisation (terminée le 15/11/2026) — archivé, ne pas le faire grossir sans nouvelle campagne ; le reste de `reliability/` a été condensé dans `JOURNAL.md`.

## Pour faire X, lis Y

| Besoin | Document |
|---|---|
| Présentation du projet | `README.md` |
| Architecture et flux | `SPECIFICATION.md` |
| Utiliser l'application | `GUIDE.md` |
| État d'avancement et tests | `suivi.tsv` |
| Historique, campagnes, validations | `JOURNAL.md` |
| Registre des anomalies (campagne close) | `reliability/FINDINGS.md` |
| Tester sur VM Windows propre | `TESTS_VM.md` |
| Valider l'audio sur matériel réel | `VALIDATION.md` |
| Mentions légales | `THIRD-PARTY-NOTICES` |

## Ne pas lire par défaut

`JOURNAL.md`, `suivi.html` (généré), `reliability/` (campagne close), `dist/` (sauf pour vérifier le build).

## Definition of Done

- [ ] `node --check` OK sur chaque JS modifié, `npm test` vert
- [ ] `npm run dist` OK si changement fonctionnel
- [ ] Tests réels effectués ou explicitement marqués « NON testé »
- [ ] `suivi.tsv` + `suivi.html` à jour, docs impactées corrigées
- [ ] Commit + `git push` de la branche de travail (SSH) effectués
- [ ] Rapport : fichiers, tests, restes, commits
