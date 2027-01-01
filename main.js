const { app, BrowserWindow, ipcMain, dialog, shell, session, Menu, globalShortcut, desktopCapturer, crashReporter, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, execFile, execFileSync } = require('child_process');
const crypto = require('crypto');
const { createMediaTools } = require('./main/media-tools');
const { createLinuxCable } = require('./main/linux-cable');
// Processus enfants long-terme (yt-dlp, ffmpeg) : Windows ne tue PAS les
// enfants a la sortie du parent — on les suit pour les tuer au will-quit,
// sinon un telechargement continue sans UI ni possibilite d'arret.
const childProcs = new Set();
// Plateforme : les outils natifs C# (AudioEndpoint bascule micro,
// AudioTap loopback WASAPI) et VB-CABLE sont Windows-only. Sur les
// autres OS tout le chemin audio-systeme est desactive proprement
// (handlers IPC repondent sans erreur fatale, jamais de spawn exe).
const IS_WIN = process.platform === 'win32';
const IS_LINUX = process.platform === 'linux';
const trackChild = (p) => {
  childProcs.add(p);
  p.on('close', () => childProcs.delete(p));
  // 'error' (spawn impossible) peut ne pas etre suivi de 'close' : sans ce
  // retrait, un PID mort resterait dans childProcs et taskkill pourrait
  // frapper un PID reutilise par un processus innocent au will-quit.
  p.on('error', () => childProcs.delete(p));
  // 'exit' precede 'close' : retirer des que le process est mort reduit la
  // fenetre ou killTree pourrait frapper un PID reutilise par un innocent.
  p.on('exit', () => childProcs.delete(p));
  return p;
};
// Windows : taskkill /T emporte l'arbre (yt-dlp -> ffmpeg petit-enfant).
// POSIX : les enfants sont spawnes detached=true (groupe de process
// propre, voir execFileTracked/runYt) -> kill(-pid) touche tout le
// groupe ; repli sur le pid seul si le groupe est deja mort.
const killTree = (pid) => {
  if (IS_WIN) {
    try { execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => {}); } catch (e) { try { log('[killTree] ' + e.message, 'warn'); } catch {} }
    return;
  }
  try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch {} }
};
// execFile avec handle suivi (promisify ne donne pas le ChildProcess).
function execFileTracked(file, args, opts = {}) {
  return new Promise((resolve, reject) => {
    // detached sur POSIX : nouveau groupe de process -> killTree(-pid)
    // peut tuer l'arbre yt-dlp/ffmpeg sans toucher au groupe de l'app.
    // Sans effet sur Windows (windowsHide y reste la norme).
    const p = trackChild(spawn(file, args, { ...opts, windowsHide: true, detached: !IS_WIN }));
    // opts.rec : objet externe recevant le ChildProcess des le spawn —
    // permet a yt:cancel de tuer un yt:info en vol comme un runYt.
    if (opts.rec) opts.rec.p = p;
    let out = '', err = '', done = false;
    const timer = opts.timeout ? setTimeout(() => { if (!done) { done = true; try { killTree(p.pid); } catch {} try { p.kill(); } catch {} reject(new Error('délai dépassé')); } }, opts.timeout) : null;
    // Caps « derniers N octets » (slice(-N)) : un cap frontal conservait le
    // DEBUT du flux — sur un long ffmpeg/csc, err.slice(-500) renvoyait des
    // lignes de progression anciennes au lieu de l'erreur finale.
    if (p.stdout) p.stdout.on('data', (d) => { const t = out + d; out = t.length > 4 * 1024 * 1024 ? t.slice(-4 * 1024 * 1024) : t; });
    if (p.stderr) p.stderr.on('data', (d) => { const t = err + d; err = t.length > 65536 ? t.slice(-65536) : t; });
    p.on('error', (e) => { if (!done) { done = true; if (timer) clearTimeout(timer); reject(e); } });
    p.on('close', (code) => {
      if (done) return;
      done = true; if (timer) clearTimeout(timer);
      code === 0 ? resolve({ stdout: out, stderr: err }) : reject(new Error('exit ' + code + ' : ' + err.slice(-400).trim()));
    });
  });
}
const { AUDIO_EXT, VIRTUAL_RE: VIRTUAL_RE_MAIN, parseEndpoints, parseGet, findCableCapture, chooseRestoreIds, expandPathsAsync, writeRecording, isUsablePath } = require('./lib/audio-utils');
// i18n partage main/renderer : cles = texte FR source, fallback francais.
const SFI18n = require('./lib/i18n');
// Collecte opt-in des rapports d'erreurs (erreurs/crashs uniquement,
// jamais de telemetrie comportementale). Voir lib/crash-report.js.
const { createCrashReporter, resolveEndpoint } = require('./lib/crash-report');
// Endpoint du service de collecte (worker Cloudflare, voir service/README.md
// pour le deploiement). Deploye et fonctionnel : un POST reussi a ete
// verifie le 17/11/2026 (reponse {"ok":true,"stored":1,...}).
// resolveEndpoint : SOUNDFART_REPORT_URL (dev/tests) prime, sinon le
// service de production — voir lib/crash-report.js.
const REPORT_ENDPOINT = resolveEndpoint(process.env);
let win = null;
// Declare tot : l'instance est creee juste apres le setPath('userData')
// du mode test, avant les handlers IPC (bloc « rapports d'erreurs » plus bas).
let errReporter = null;
let consentOverride; // 'yes' | 'no' | undefined (undefined = relire config.json)
const consentCache = { mtimeMs: -1, value: undefined, storageDir: '' };

// Langue de l'UI cote main (menus natifs, boites de dialogue) : la config
// vit dans le renderer — settings.lang est relu depuis config.json ici,
// rafraichi a chaque config:save et au demarrage. Les menus sont reconstruits
// au prochain menu:state/config:save apres un changement de langue.
let uiLang = 'fr';
function refreshUiLang() {
  try {
    const f = configFile();
    if (fs.statSync(f).size > 16 * 1024 * 1024) return;
    const c = JSON.parse(fs.readFileSync(f, 'utf-8'));
    const l = c && c.settings && c.settings.lang;
    uiLang = SFI18n.langs().includes(l) ? l : 'fr';
  } catch { uiLang = 'fr'; }
}
const mt = (k, v) => { SFI18n.setLang(uiLang); return SFI18n.t(k, v); };

// ---------- journal d'erreurs : SoundFart-data\soundfart.log ----------
// Niveaux : info (defaut) / warn / error. Identifiant de session unique par
// lancement pour correller les evenements. Borne de taille conservee (2 Mo).
const SESSION_ID = crypto.randomBytes(3).toString('hex');
const LOG_LEVELS = { info: 0, warn: 1, error: 2 };
let logLevel = LOG_LEVELS.info;
let lastSizeCheck = 0;
// Debit max pour les messages ISSUS du renderer (ui:log, console-message) :
// un renderer buggé spamant console.error ecrivait des Go/min sur disque et
// bloquait le main via appendFileSync synchrone (SF-REL-0651).
const UI_LOG_MAX_PER_SEC = 30;
const uiLogState = { ui: { start: 0, count: 0 }, page: { start: 0, count: 0 } };
let uiLogDropped = 0, uiLogDropLogAt = 0;
function uiLogAllowed(ch) {
  const now = Date.now();
  const st = uiLogState[ch] || (uiLogState[ch] = { start: 0, count: 0 });
  if (now - st.start >= 1000) { st.start = now; st.count = 0; }
  if (++st.count <= UI_LOG_MAX_PER_SEC) return true;
  uiLogDropped++;
  // Resume cadence : au plus 1 warn/seconde meme sous spam massif — sinon
  // le warn de resume lui-meme ecrivait ~50 lignes/s (taux proportionnel).
  if (uiLogDropped % 100 === 0 && now - uiLogDropLogAt > 1000) {
    uiLogDropLogAt = now;
    log('[log] ' + uiLogDropped + ' messages renderer ignores (spam)', 'warn');
  }
  return false;
}
function log(msg, lvl = 'info') {
  try {
    if ((LOG_LEVELS[lvl] || 0) < logLevel) return;
    if (typeof msg !== 'string') msg = String(msg);
    if (msg.length > 4000) msg = msg.slice(0, 4000) + '…';
    const f = path.join(app.getPath('userData'), 'soundfart.log');
    // Borne la taille : au-dela de 2 Mo on ne garde que les 500 derniers Ko.
    // Le stat n'est refait qu'une fois par minute : log() est synchrone et
    // ui:log peut etre spamme par le renderer (SF-REL-0607).
    const now = Date.now();
    if (now - lastSizeCheck > 60000) {
      lastSizeCheck = now;
      try {
        const size = fs.statSync(f).size;
        if (size > 2 * 1024 * 1024) {
          // Lire le fichier ENTIER (readFileSync) pouvait jeter (fichier
          // geant / RAM) -> trim en echec a chaque passage, log sans borne.
          // On ne lit que les 500 derniers Ko via un descripteur positionne.
          const keep = Math.min(500 * 1024, size);
          const fd = fs.openSync(f, 'r');
          try {
            const tail = Buffer.alloc(keep);
            // bytesRead : si le fichier a retreci entre statSync et readSync,
            // on ne reecrit PAS (sinon des zeros tronqueraient le log).
            const n = fs.readSync(fd, tail, 0, keep, size - keep);
            if (n === keep) fs.writeFileSync(f, tail);
          } finally { fs.closeSync(fd); }
        }
      } catch (e) {
        // ENOENT = log pas encore cree : rien a rogner, pas un warn.
        if (e && e.code !== 'ENOENT') log('[log] trim echoue: ' + (e && e.message), 'warn');
      }
    }
    fs.appendFileSync(f, new Date().toISOString() + ' [' + lvl + '] [s' + SESSION_ID + '] ' + msg + '\n');
  } catch {}
}

// Instance unique : la 2e instance sort immediatement via app.exit(0) — PAS app.quit(),
// qui declencherait will-quit et restaurerait le micro pendant que l'instance 1 tourne
// (couperait l'audio vers Discord). app.exit() n'emet ni before-quit ni will-quit.
const isPrimary = app.requestSingleInstanceLock();
if (!isPrimary) {
  app.exit(0);
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
}

// Donnees utilisateur : %APPDATA%\SoundFart (defaut Electron) — reglages et
// outils standard Windows, plus lies au dossier de l'exe portable.
// Migration unique depuis l'ancien SoundFart-data : config, marqueur micro,
// outils et fichiers crees sont copies une fois, les chemins de la config
// reecrits vers le nouveau dossier. SoundFart-data devient obsolete.
// Implementation dans lib/migration.js : reprenable, sans ecrasement,
// marqueur ecrit seulement si TOUTES les copies ont reussi.
const { runPortableMigration } = require('./lib/migration');
const portableDataDir = process.env.PORTABLE_EXECUTABLE_DIR && !process.argv.includes('--test-profile')
  ? path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'SoundFart-data') : null;
if (portableDataDir) {
  try {
    runPortableMigration({ portableDataDir, appData: app.getPath('userData'), log });
  } catch (e) { log('[migration] ' + (e && e.message), 'warn'); }
}

// Mode test : --test-profile isole config/outils/logs dans %TEMP%\SoundFart-test (config reelle intacte)
if (process.argv.includes('--test-profile')) {
  app.setPath('userData', path.join(os.tmpdir(), 'SoundFart-test'));
}

// Collecteur de rapports d'erreurs : instancie APRES le setPath userData
// ci-dessus pour que la file parte dans le bon profil. getConsent relit
// config.json (cache mtime) a chaque evenement — un changement de choix
// est effectif sans redemarrage.
errReporter = createCrashReporter({
  dir: path.join(app.getPath('userData'), 'reports'),
  endpoint: REPORT_ENDPOINT,
  getConsent: crashConsent,
  getMeta: () => {
    try {
      return {
        version: app.getVersion(),
        os: { platform: os.platform(), release: os.release(), version: os.version() },
      };
    } catch { return { version: '?', os: {} }; }
  },
  getSanitizeCtx: crashSanitizeCtx,
  log: (m, lvl) => log(m, lvl || 'warn'),
});

// Forensique crash renderer (-1/143, bug connu non resolu) : les minidumps
// Crashpad dans userData/Crashpad permettent une analyse post-mortem.
// DOIT etre apres les setPath('userData') : Crashpad fige le dossier de
// destination au start() — sinon les dumps partent dans %APPDATA% par defaut
// au lieu du profil test/portable.
try {
  if (isPrimary) crashReporter.start({
    productName: 'SoundFart',
    submitURL: '', // pas de telemetrie : collecte locale uniquement
    uploadToServer: false,
    compress: true,
  });
} catch (e) { log('[crash] crashReporter: ' + e.message, 'warn'); }

// Les minidumps Crashpad n'etaient jamais purges : croissance non bornee
// sur profil portable/USB (notamment le bug renderer -1/143 recurrent).
// On supprime les .dmp de plus de 30 jours au demarrage — les dumps recents
// (preuves SF-REL-0611) sont preserves.
try {
  const crashDir = path.join(app.getPath('userData'), 'Crashpad');
  for (const sub of ['reports', 'reversed']) {
    const d = path.join(crashDir, sub);
    if (!fs.existsSync(d)) continue;
    for (const f of fs.readdirSync(d)) {
      if (!f.endsWith('.dmp')) continue;
      try {
        const fp = path.join(d, f);
        if (Date.now() - fs.statSync(fp).mtimeMs > 30 * 86400000) fs.unlinkSync(fp);
      } catch {}
    }
  }
} catch (e) { log('[crash] purge dumps: ' + (e && e.message), 'warn'); }

const configFile = () => path.join(app.getPath('userData'), 'config.json');

// Garde IPC : seuls les evenements venant de la page de l'app (index.html,
// dans src/ ou a la racine — le fallback racine existe, voir loadFile) sont acceptes.
const fromApp = (e) => {
  try {
    const u = new URL(e.senderFrame.url);
    return u.protocol === 'file:' && /[\\/]index\.html$/.test(u.pathname);
  } catch { return false; }
};
const H = (channel, fn) => ipcMain.handle(channel, (e, ...args) => {
  if (!fromApp(e)) throw new Error('accès IPC refusé (sender non autorisé)');
  return fn(e, ...args);
});

// ---------- config ----------
function migrateOldConfig() {
  // Reprise des sons de l'ancienne version Python (chemins uniquement)
  try {
    const old = path.join(app.getPath('appData'), 'DiscordSoundboard', 'config.json');
    // Borne comme config.json/.bak (16 Mo) : un fichier legacy geant ou
    // bloque gelait le demarrage du main.
    if (fs.statSync(old).size > 16 * 1024 * 1024) return null;
    const j = JSON.parse(fs.readFileSync(old, 'utf-8'));
    if (!Array.isArray(j.sounds) || !j.sounds.length) return null;
    // Un element sans path string ferait planter basename() -> toute la
    // migration perdue ; on filtre avant le map.
    j.sounds = j.sounds.filter((x) => x && typeof x.path === 'string' && x.path).slice(0, 5000);
    const now = Date.now();
    return {
      version: 1,
      sounds: j.sounds.map((s, i) => ({
        id: 's' + now.toString(36) + i,
        name: s.name || path.basename(s.path, path.extname(s.path)),
        path: s.path,
        categoryId: null,
        volume: 100,
        addedAt: now + i,
        plays: 0,
      })),
    };
  } catch {
    return null;
  }
}

// ---------- menu application (F11) ----------
let menuState = {};
const sendMenu = (action) => () => { if (win && !win.isDestroyed()) { try { win.webContents.send('sf:menu', action); } catch {} } };

function buildMenu() {
  const st = menuState || {};
  const views = [[ 'all', mt('Tous les sons') ], [ 'fav', '★ ' + mt('Favoris') ], [ 'none', mt('Sans catégorie') ]]
    .concat((st.categories || []).map((c) => [c.id, c.name]));
  return Menu.buildFromTemplate([
    { label: mt('Fichier'), submenu: [
      { label: mt('Ajouter des sons…'), accelerator: 'CmdOrCtrl+O', click: sendMenu('add') },
      { label: mt('Importer depuis YouTube…'), click: sendMenu('youtube') },
      { label: mt('Enregistreur'), click: sendMenu('recorder') },
      { type: 'separator' },
      { label: mt('Exporter la configuration…'), click: sendMenu('export') },
      { label: mt('Importer une configuration…'), click: sendMenu('import') },
      { type: 'separator' },
      { label: mt('Quitter'), role: 'quit' },
    ]},
    { label: mt('Édition'), submenu: [
      { label: mt('Rechercher un son…'), accelerator: 'CmdOrCtrl+F', click: sendMenu('search') },
    ]},
    { label: mt('Audio'), submenu: [
      { label: mt('Stopper tous les sons'), click: sendMenu('stop') }, // pas d'accelerator : le globalShortcut gere le global, le menu doublait le declenchement
      { type: 'separator' },
      { label: mt('Paramètres…'), click: sendMenu('settings') },
    ]},
    { label: mt('Affichage'), submenu: [
      { label: mt('Vue'), submenu: views.map(([id, name]) => ({
        label: name, type: 'radio', checked: st.cat === id, click: sendMenu('view:' + id),
      })) },
      { type: 'separator' },
      { label: mt('Regrouper par catégorie'), type: 'checkbox', checked: !!st.groupByCat, click: sendMenu('group') },
    ]},
    { label: mt('Aide'), submenu: [
      { label: mt('Outils de développement'), accelerator: 'F12', click: () => { if (win && !win.isDestroyed()) win.webContents.toggleDevTools(); } },
      { type: 'separator' },
      { label: mt('À propos de SoundFart'), click: sendMenu('about') },
    ]},
  ]);
}

ipcMain.on('menu:state', (e, s) => {
  if (!fromApp(e)) return;
  // Validation bornee : un payload aberrant ne doit ni crasher buildMenu ni
  // construire un menu geant (categories/sons viennent du renderer).
  const clean = (s && typeof s === 'object') ? s : {};
  menuState = {
    cat: typeof clean.cat === 'string' ? clean.cat.slice(0, 80) : 'all',
    groupByCat: !!clean.groupByCat,
    stopShortcut: typeof clean.stopShortcut === 'string' ? clean.stopShortcut.slice(0, 64) : '',
    categories: Array.isArray(clean.categories) ? clean.categories.slice(0, 500)
      .filter((c) => c && typeof c.id === 'string' && typeof c.name === 'string')
      .map((c) => ({ id: c.id.slice(0, 80), name: c.name.slice(0, 80) })) : [],
  };
  try { Menu.setApplicationMenu(buildMenu()); } catch {}
});

ipcMain.on('ui:log', (e, m) => {
  // Strip les caracteres de controle : un message avec \r\n pourrait forger
  // des entrees de log au format timestamp/niveau.
  if (fromApp(e) && uiLogAllowed('ui')) log('[ui] ' + String(m).slice(0, 4000).replace(/[\r\n\x00-\x1f]/g, ' ').slice(0, 800));
});

H('desktop:source', async () => {
  try {
    const sources = await desktopCapturer.getSources({ types: ['screen'] });
    return sources.length ? sources[0].id : null;
  } catch { return null; }
});

H('app:version', () => app.getVersion());
H('app:dataDir', () => app.getPath('userData'));
// Plateforme pour le renderer : garde les fonctions Windows-only
// (bascule micro CABLE, AudioTap WASAPI, VB-CABLE) desactivees sous
// Linux au lieu de proposer des actions vouees a l'echec.
H('app:platform', () => process.platform);

// ---------- rapports d'erreurs opt-in (crashs/erreurs uniquement) ----------
// Consentement : settings.crashReport dans config.json ('yes'/'no'/absent).
// Le choix peut etre change a chaud par le renderer (report:consent) —
// l'override prime sur le fichier le temps que config:save rattrape.
// Regle d'or : consentement != 'yes' => AUCUN envoi, file purgee.
// (errReporter / consentOverride / consentCache declares pres de win.)

function crashConsent() {
  if (consentOverride) return consentOverride;
  try {
    const f = configFile();
    const st = fs.statSync(f);
    if (st.mtimeMs !== consentCache.mtimeMs) {
      // Borne comme config:load : un fichier geant ne doit pas geler un
      // uncaughtException en pleine collecte.
      if (st.size > 16 * 1024 * 1024) return consentCache.value === undefined ? null : consentCache.value;
      const cfg = JSON.parse(fs.readFileSync(f, 'utf-8'));
      const v = cfg && cfg.settings && cfg.settings.crashReport;
      const sd = cfg && cfg.settings && cfg.settings.storageDir;
      consentCache.mtimeMs = st.mtimeMs;
      consentCache.value = (v === 'yes' || v === 'no') ? v : null;
      consentCache.storageDir = (typeof sd === 'string' && sd) ? sd : '';
    }
    return consentCache.value === undefined ? null : consentCache.value;
  } catch {
    return consentCache.value === undefined ? null : consentCache.value;
  }
}

function crashSanitizeCtx() {
  const paths = [
    { path: app.getPath('userData'), placeholder: '<userData>' },
    { path: os.homedir(), placeholder: '<home>' },
    { path: __dirname, placeholder: '<app>' },
  ];
  if (consentCache.storageDir) paths.push({ path: consentCache.storageDir, placeholder: '<storageDir>' });
  let userName = '';
  try { userName = os.userInfo().username || ''; } catch {}
  return { paths, userName };
}

function crashReport(evt) {
  try { if (errReporter) errReporter.report(evt); } catch {}
}

// createCrashReporter est instancie juste apres le setPath('userData') du
// mode test (bloc --test-profile) pour couvrir aussi les crashs precoces.
// Ici on ne fait que declarer les handlers IPC.
ipcMain.on('report:error', (e, r) => {
  if (!fromApp(e) || !errReporter || !r || typeof r !== 'object' || Array.isArray(r)) return;
  // Debit : un renderer en boucle d'erreurs ne doit pas noyer la file.
  const now = Date.now();
  if (now - rendererErrWindow > 60000) { rendererErrWindow = now; rendererErrCount = 0; }
  if (++rendererErrCount > 30) return;
  errReporter.report({
    module: 'renderer',
    type: typeof r.type === 'string' ? r.type.slice(0, 60) : 'error',
    message: typeof r.message === 'string' ? r.message.slice(0, 2000) : String(r.message == null ? '' : r.message).slice(0, 2000),
    stack: typeof r.stack === 'string' ? r.stack.slice(0, 8000) : '',
  });
});
let rendererErrWindow = 0, rendererErrCount = 0;

ipcMain.on('report:consent', (e, v) => {
  if (!fromApp(e)) return;
  // 'yes' -> collecte active immediatement ; TOUTE autre valeur (no, '' =
  // « plus tard ») bloque la collecte pour la session et purge la file —
  // la config sauvegarde par le renderer tranchera au prochain demarrage.
  consentOverride = (v === 'yes') ? 'yes' : 'no';
  if (consentOverride !== 'yes') { if (errReporter) errReporter.purge(); }
  else if (errReporter) errReporter.flush().catch(() => {});
});

// Lit config.json.bak avec la meme borne que config.json — utilise aux
// deux endroits de repli (config absente et config corrompue).
function readBakConfig(f) {
  try {
    if (fs.statSync(f + '.bak').size > 16 * 1024 * 1024) return null;
    const b = JSON.parse(fs.readFileSync(f + '.bak', 'utf-8'));
    return b && typeof b === 'object' && !Array.isArray(b) ? b : null;
  } catch { return null; }
}

H('config:load', () => {
  const f = configFile();
  try {
    // Borne de taille : un config.json remplace par un fichier enorme gele le
    // demarrage (readFileSync + JSON.parse sur le thread main).
    const st = fs.statSync(f);
    if (st.size > 16 * 1024 * 1024) throw new Error('config.json trop volumineux');
    return JSON.parse(fs.readFileSync(f, 'utf-8'));
  } catch (e) {
    if (e.code === 'ENOENT') {
      // config.json absente (supprimee ou deja renommee .broken-* apres un
      // crash) : tenter le .bak AVANT migrateOldConfig — il contient la
      // derniere config validee, sinon la bibliotheque repart vide.
      return readBakConfig(f) || migrateOldConfig();
    }
    // Ne renommer en .broken-* que si le fichier est vraiment illisible comme
    // JSON : une erreur transitoire (EACCES, verrou AV/OneDrive) ne doit pas
    // deplacer une config validee ni la faire ecraser par le prochain save.
    const parseFail = e instanceof SyntaxError || /trop volumineux/.test(e.message);
    if (parseFail) {
      // horodate : plusieurs configs cassees successives ne s'ecrasent pas
      try { fs.renameSync(f, `${f}.broken-${new Date().toISOString().replace(/[:.]/g, '-')}`); } catch {}
    }
    // Dernier recours : la sauvegarde .bak (ecrite a chaque config:save) contient
    // la derniere config validee — mieux que de demarrer sur une bibliotheque vide.
    return readBakConfig(f);
  }
});

H('config:save', (_e, cfg) => {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error('configuration invalide');
  const f = configFile();
  const tmp = f + '.tmp';
  const body = JSON.stringify(cfg, null, 2);
  if (body.length > 5 * 1024 * 1024) throw new Error('configuration trop volumineuse');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  // sauvegarde .bak avant ecrasement : une ecriture cassee reste recuperable.
  // Copie via .tmp + rename : un copyFileSync interrompu (crash, disque
  // plein) laissait un .bak TRONQUE — le fallback relirait un JSON invalide.
  try {
    if (fs.existsSync(f)) {
      const bakTmp = f + '.bak.tmp';
      fs.copyFileSync(f, bakTmp);
      fs.renameSync(bakTmp, f + '.bak');
    }
  } catch (e) { log('[config] sauvegarde .bak : ' + (e && e.message), 'warn'); }
  fs.writeFileSync(tmp, body, 'utf-8');
  fs.renameSync(tmp, f);
  // La langue peut avoir change (settings.lang) : menus + dialogues natifs
  // sont reconstruits immediatement — pas besoin d'attendre le menu:state
  // du prochain rendu (qui de toute facon arrive juste apres).
  refreshUiLang();
  try { Menu.setApplicationMenu(buildMenu()); } catch {}
  // Consentement rapports d'erreurs : la config vient d'etre persistee,
  // elle fait foi — on leve l'override IPC et on purge la file locale si
  // le choix n'est plus 'yes' (revocation = aucun envoi possible).
  try {
    consentOverride = undefined;
    consentCache.mtimeMs = -1; // force la relecture du fichier
    const v = cfg.settings && cfg.settings.crashReport;
    if (errReporter && v !== 'yes') errReporter.purge();
  } catch {}
  return true;
});

// ---------- fichiers ----------
const toolsDir = () => path.join(app.getPath('userData'), 'tools');
// Dossier de stockage choisi par l'utilisateur (imports/, recordings/, cuts/) ; defaut = userData.
// Un dir relatif ou non-chainable est ignore (protection contre une config importee malveillante).
function storageRoot(dir) {
  const d = dir && String(dir).trim();
  if (!d || !path.isAbsolute(d)) return app.getPath('userData');
  // Durcissement commun a tous les handlers (imports, rec:save, imports:list,
  // media:cut, yt:download) : un dir absolu avec caracteres de controle
  // etait accepte tel quel — isUsablePath rejette comme files:import.
  if (!isUsablePath(d)) throw new Error('dossier de stockage invalide');
  return d;
}
// expandPaths/expandPathsAsync viennent de lib/audio-utils.js — testables via node:test.

H('files:expand', async (_e, paths) => {
  if (!Array.isArray(paths) || paths.length > 2000 || paths.some((p) => typeof p !== 'string')) throw new Error('chemins invalides');
  // Async : un dossier reseau injoignable ne doit pas geler le process main.
  return expandPathsAsync(paths);
});

H('files:pick', async () => {
  // win detruit entre le dispatch IPC et l'ouverture : showOpenDialog
  // jetterait — undefined = dialogue sans parent, toujours fonctionnel.
  const r = await dialog.showOpenDialog(win && !win.isDestroyed() ? win : undefined, {
    title: mt('Ajouter des sons'),
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Audio', extensions: AUDIO_EXT.map((e) => e.slice(1)) }],
  });
  return r.canceled ? [] : r.filePaths;
});

H('files:pickDir', async () => {
  const r = await dialog.showOpenDialog(win && !win.isDestroyed() ? win : undefined, {
    title: mt('Choisir le dossier de stockage'),
    properties: ['openDirectory', 'createDirectory'],
  });
  return r.canceled ? null : r.filePaths[0];
});

// Import avec copie : les sons ajoutes sont COPIES dans <storageRoot>/sons/
// (dossier choisi par l'utilisateur) — la bibliotheque devient autonome et ne
// depend plus des emplacements d'origine. Dedoublonnage nom+taille+
// echantillons+SHA-256 : un fichier deja present est reutilise, jamais
// recopie ni substitue. Copie .part+rename, serialisee par dossier.
// Implementation dans lib/import.js (testable via node:test).
const { importAudioFiles, enqueueImport, sweepStaleTemps } = require('./lib/import');

H('files:import', (_e, paths, dir) => {
  // Chemins absolus exiges (comme file:read) : un relatif serait resolu
  // contre le CWD du process main — import involontaire hors dossier voulu.
  if (!Array.isArray(paths) || !paths.length || paths.length > 2000 || paths.some((p) => typeof p !== 'string' || !path.isAbsolute(p))) throw new Error('chemins invalides');
  const root = storageRoot(dir);
  if (!isUsablePath(root)) throw new Error('dossier de stockage invalide');
  return enqueueImport(root, () => importAudioFiles(paths, root, log));
});

H('file:read', async (_e, p) => {
  if (typeof p !== 'string' || !path.isAbsolute(p)) throw new Error('chemin invalide');
  if (!AUDIO_EXT.includes(path.extname(p).toLowerCase())) throw new Error('Format non autorise');
  const st = await fs.promises.stat(p);
  if (!st.isFile()) throw new Error('chemin invalide : ce n\'est pas un fichier');
  if (st.size > 512 * 1024 * 1024) throw new Error('fichier audio trop volumineux (> 512 Mo)');
  return fs.promises.readFile(p);
});

// Liste les fichiers audio de <storageRoot(dir)>/imports non encore
// references : les downloads YouTube dont la modale de resultat a ete
// fermee sans « Ajouter » devenaient introuvables (retour terrain).
H('imports:list', async (_e, dir) => {
  const d = path.join(storageRoot(dir), 'imports');
  let names;
  try { names = await fs.promises.readdir(d); }
  catch (e) {
    // ENOENT = dossier jamais cree : normal. Autres erreurs (EACCES,
    // reseau) meritaient d'etre visibles — sinon liste vide silencieuse.
    if (e && e.code !== 'ENOENT') log('[imports:list] readdir ' + d + ' : ' + (e && e.message), 'warn');
    return [];
  }
  const out = [];
  for (const f of names) {
    if (!AUDIO_EXT.includes(path.extname(f).toLowerCase())) continue;
    const fp = path.join(d, f);
    try {
      const st = await fs.promises.stat(fp);
      if (st.isFile()) out.push({ path: fp, name: f, size: st.size, mtime: st.mtimeMs });
    } catch {}
  }
  return out.sort((a, b) => b.mtime - a.mtime).slice(0, 500);
});

H('file:check', async (_e, paths) => {
  if (!Array.isArray(paths) || paths.length > 5000) throw new Error('chemins invalides');
  // Async + par lots : jusqu'a 5000 existsSync synchrones sur le thread main
  // pouvaient geler l'app plusieurs secondes sur un volume reseau.
  const missing = [];
  // sigs : 'size:mtimeMs' par chemin present — le renderer en deduit les
  // fichiers REECRITS a chemin constant (re-export, remplacement manuel)
  // pour invalider le buffer decode en cache (sinon vieille version jouee
  // silencieusement jusqu'a eviction LRU).
  const sigs = {};
  const BATCH = 200;
  for (let i = 0; i < paths.length; i += BATCH) {
    const chunk = paths.slice(i, i + BATCH);
    const ok = await Promise.all(chunk.map(async (p) => {
      if (typeof p !== 'string') return null;
      try { const st = await fs.promises.stat(p); return st.size + ':' + st.mtimeMs; } catch { return null; }
    }));
    // Les non-chaines sont normalisees en String : le retour doit etre un
    // tableau de chaines (le renderer fait des tests d'appartenance).
    chunk.forEach((p, j) => { if (typeof p !== 'string' || !ok[j]) missing.push(String(p)); else sigs[String(p)] = ok[j]; });
  }
  return { missing, sigs };
});
H('file:reveal', async (_e, p) => {
  if (typeof p !== 'string' || !path.isAbsolute(p)) throw new Error('chemin invalide');
  try { await fs.promises.stat(p); } catch { throw new Error('fichier introuvable'); }
  shell.showItemInFolder(p);
});

// ---------- raccourcis clavier globaux ----------
H('shortcuts:apply', (_e, entries) => {
  // Valider TOUT avant unregisterAll : une entree malformee ne doit pas
  // effacer les raccourcis existants.
  const list = Array.isArray(entries) ? entries.slice(0, 5000) : [];
  const valid = [], failed = [];
  const seen = new Set();
  for (const it of list) {
    if (!it || typeof it !== 'object') continue; // entree null/primitive : ne doit pas jeter avant unregisterAll
    const { key, accel } = it;
    if (typeof key !== 'string' || key.length > 128 || typeof accel !== 'string' || accel.length > 64 || !key) continue;
    if (seen.has(accel)) { failed.push(accel); continue; } // doublon : un seul peut etre enregistre
    seen.add(accel);
    valid.push({ key, accel });
  }
  if (list.length > 200 || valid.length > 200) failed.push('…'); // troncature : seules les 200 premieres sont enregistrees
  globalShortcut.unregisterAll();
  for (const { key, accel } of valid.slice(0, 200)) {
    try {
      const ok = globalShortcut.register(accel, () => {
        if (win && !win.isDestroyed()) { try { win.webContents.send('sf:shortcut', key); } catch {} }
      });
      if (!ok) failed.push(accel);
    } catch {
      failed.push(accel);
    }
  }
  // Forensique : un raccourci « cree mais jamais declenche » est
  // indiscernable sans savoir si Windows l'a enregistre et si la
  // touche arrive au renderer — on trace les deux cotes.
  log('[shortcuts] ' + (valid.length - failed.length) + '/' + valid.length + ' enregistres' +
    (failed.length ? ' — refuses: ' + failed.join(', ') : ''));
  return failed;
});

// ---------- enregistreur : sauvegarde d'un fichier audio ----------

H('rec:save', async (_e, opts) => {
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) throw new Error('options invalides');
  const { data, name, ext, dir } = opts;
  if (data == null) throw new Error('données audio manquantes');
  const rdir = path.join(storageRoot(dir), 'recordings');
  await fs.promises.mkdir(rdir, { recursive: true }); // async : UNC ne gele pas le main (SF-REL-0602)
  // Menage des .part orphelins (>1 h) : un kill entre writeFile(tmp) et
  // link laissait un partiel definitif — le sweep de lib/import.js ne
  // couvrait que sons/.
  await sweepStaleTemps(rdir, log);
  // string : data.length = unites UTF-16, Buffer.from encode en UTF-8
  // (jusqu'a ~3x pour le CJK) — un texte de ~200 M caracteres passait le
  // cap 512 Mo puis allouait ~600 Mo. byteLength mesure le vrai cout.
  const len = data instanceof ArrayBuffer ? data.byteLength
    : (data.byteLength != null ? data.byteLength
    : (typeof data === 'string' ? Buffer.byteLength(data, 'utf8') : (data.length || 0)));
  if (len > 512 * 1024 * 1024) throw new Error('enregistrement trop volumineux (> 512 Mo)');
  const buf = data instanceof ArrayBuffer ? Buffer.from(new Uint8Array(data)) : Buffer.from(data);
  // Nom+ecriture atomique delegues a lib/audio-utils.writeRecording —
  // testable via node:test (SF-REL-0058 : la boucle etait dans le handler,
  // invisible aux tests, et referencait une variable inexistante).
  return writeRecording(rdir, name, ext, buf);
});

// ---------- media : ffmpeg + yt-dlp (main/media-tools.js) ----------
// Enregistre les handlers IPC media:cut / yt:* (ffmpeg + yt-dlp).
createMediaTools({
  log, execFileTracked, trackChild, killTree, H, toolSane, discardCorruptTool,
  toolsDir, storageRoot, getWin: () => win,
});

// Câble virtuel Linux (null-sink PulseAudio/PipeWire) : status/ensure
// idempotent, jamais de déchargement. No-op hors Linux.
const linuxCable = createLinuxCable({
  log, execFileTracked, H, spawn, execFileSync,
  pid: process.pid,
  markerFile: () => path.join(app.getPath('userData'), 'linux-mic-restore.json'),
});

// ---------- bascule automatique de l'entree micro (CABLE Output) ----------
// Au lancement : si active, le peripherique d'enregistrement par defaut passe sur le cable virtuel.
// A la fermeture (ou au prochain lancement si crash) : le peripherique d'origine est restaure.
// Discord doit utiliser « Defaut / OS default » comme peripherique d'entree pour suivre ce changement.
const restoreFile = () => path.join(app.getPath('userData'), 'audio-restore.json');
// Marqueur de bascule micro : ecriture atomique (.tmp + rename) — un crash
// pendant writeFileSync laissait un JSON tronque que restoreMicNow ne
// pouvait plus parser (et qui bloquait la recreation du marqueur).
function readRestoreMarker() {
  try { return JSON.parse(fs.readFileSync(restoreFile(), 'utf-8')); } catch { return null; }
}
function writeRestoreMarker(obj) {
  const f = restoreFile();
  const t = f + '.tmp';
  fs.writeFileSync(t, JSON.stringify(obj));
  fs.renameSync(t, f);
}
// Garde externe : si ce process meurt sans will-quit (kill, crash, BSOD),
// le guard detache restaure le micro a la mort du parent.
// Un SEUL guard est utile : tous surveillent le meme pid parent et se
// reveilleraient ensemble a sa mort (N 'set capture' COM concurrents sur
// le meme marqueur). A chaque nouvelle bascule on tue les precedents.
const micGuardPids = new Set();
function spawnMicGuard(tool) {
  try {
    for (const pid of micGuardPids) { try { process.kill(pid); } catch {} }
    micGuardPids.clear();
    const g = spawn(tool, ['guard', String(process.pid), restoreFile()], { detached: true, stdio: 'ignore', windowsHide: true });
    if (g.pid) {
      micGuardPids.add(g.pid);
      // Purge a la mort : sans ca, le pid d'un guard sorti restait dans le
      // Set et le prochain spawnMicGuard faisait process.kill() sur un PID
      // potentiellement REUTILISE par un processus innocent.
      g.on('exit', () => micGuardPids.delete(g.pid));
      g.on('error', () => micGuardPids.delete(g.pid));
    }
    // 'error' async (exe disparu entre ensureAudioTool et le spawn) sans
    // listener = uncaughtException -> crash de l'app.
    g.on('error', (e) => log('[mic-guard] ' + (e && e.message), 'warn'));
    g.unref();
  } catch (e) { log('[mic-guard] spawn: ' + e.message, 'warn'); }
}
const CSC_CANDIDATES = [
  'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
  'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
];

const audioToolPath = () => path.join(toolsDir(), 'AudioEndpoint-' + toolHash(path.join(__dirname, 'AudioEndpoint.cs')) + '.exe');
const audioTapPath = () => path.join(toolsDir(), 'AudioTap-' + toolHash(path.join(__dirname, 'AudioTap.cs')) + '.exe');
const toolHash = (csPath) => {
  try { return crypto.createHash('sha256').update(fs.readFileSync(csPath)).digest('hex').slice(0, 8); } catch { return 'src'; }
};

let csQueue = Promise.resolve(); // une seule compilation C# a la fois, toutes sources confondues
let lastToolErr = ''; // dernier echec de compilation d'outil natif (remonte a l'UI)

// Sonde d'integrite minimale : un binaire tronque/corrompu (download
// interrompu, AV, disque plein) restait « present » via existsSync et
// faisait echouer tous les usages en chaine. Seuil bas : detecte les
// fichiers vides/tronques, jamais les binaires legitimes (le nom C#
// contient deja le hash source ; yt-dlp/ffmpeg sont verifies SHA-256).
function toolSane(p, minBytes) {
  try { return fs.statSync(p).size >= minBytes; } catch { return false; }
}
function discardCorruptTool(p, label) {
  try { fs.unlinkSync(p); } catch {}
  log('[tools] ' + label + ' absent ou tronque — reinstallation/compilation prevue', 'warn');
}

function compileCs(csName, exeBase) {
  const run = csQueue.then(() => doCompileCs(csName, exeBase));
  csQueue = run.catch(() => {});
  return run;
}

async function doCompileCs(csName, exeBase) {
  // Garde plateforme : csc.exe et les .cs (AudioEndpoint/AudioTap) sont
  // des technologies .NET Framework / WASAPI — Windows uniquement.
  // Sur Linux/macOS on refuse AVANT toute recherche de csc.exe.
  if (!IS_WIN) throw new Error('outils audio natifs : Windows uniquement');
  const csInAsar = path.join(__dirname, csName + '.cs');
  const csc = CSC_CANDIDATES.find((p) => fs.existsSync(p));
  if (!csc) throw new Error('compilateur C# introuvable (csc.exe absent — installe .NET Framework 4.x)');
  if (!fs.existsSync(csInAsar)) throw new Error(csName + '.cs absent du bundle');
  const h = toolHash(csInAsar);
  fs.mkdirSync(toolsDir(), { recursive: true });
  const cs = path.join(toolsDir(), csName + '.cs');
  fs.writeFileSync(cs, fs.readFileSync(csInAsar));
  const target = path.join(toolsDir(), exeBase + '-' + h + '.exe');
  const tmpOut = target + '.tmp';
  try { fs.unlinkSync(tmpOut); } catch {}
  // compilation vers un nom temporaire puis renommage : un echec ne laisse jamais
  // un exe partiel qui aurait l'air valide
  await execFileTracked(csc, ['/nologo', '/target:exe', '/platform:anycpu', '/out:' + tmpOut, cs], { timeout: 60000 });
  if (!fs.existsSync(tmpOut)) throw new Error('compilation ' + csName + ' sans exe produit');
  try { fs.renameSync(tmpOut, target); } catch { fs.copyFileSync(tmpOut, target); }
  try { fs.unlinkSync(tmpOut); } catch {}
  // purge des anciennes versions hachees et de l'exe historique sans hash
  for (const f of fs.readdirSync(toolsDir())) {
    if ((f === exeBase + '.exe' || (f.startsWith(exeBase + '-') && f.endsWith('.exe'))) && f !== path.basename(target)) {
      try { fs.unlinkSync(path.join(toolsDir(), f)); } catch {}
    }
  }
  return target;
}

// Backoff compile C# : sans lui, un csc.exe absent/inoperant relancait une
// compilation (timeout 60 s) + une erreur a chaque tick de 30 s du watchdog
// (~1400 lignes d'erreur/jour). 10 min entre deux tentatives ; un succes
// (binaire produit) reinitialise immediatement.
let audioToolFailAt = 0;
async function ensureAudioTool() {
  if (!IS_WIN) return null; // pas de compilation C# hors Windows
  const p = audioToolPath();
  if (toolSane(p, 4096)) { audioToolFailAt = 0; return p; }
  if (Date.now() - audioToolFailAt < 10 * 60 * 1000) return null;
  if (fs.existsSync(p)) discardCorruptTool(p, 'AudioEndpoint');
  try { const t = await compileCs('AudioEndpoint', 'AudioEndpoint'); audioToolFailAt = 0; return t; }
  catch (e) { audioToolFailAt = Date.now(); lastToolErr = e.message; log('[audio] compilation AudioEndpoint: ' + e.message, 'error'); return null; }
}

// execFileSync : reserve aux chemins de sortie (will-quit/uncaughtException) ou
// le process va mourir de toute facon. Tout chemin IPC utilise audioExecP.
function audioExecSync(tool, args, timeoutMs) {
  return execFileSync(tool, args, { encoding: 'utf8', timeout: timeoutMs || 15000, windowsHide: true });
}

// parseEndpoints/parseGet/findCableCapture viennent de lib/audio-utils.js.

// Logique de restauration mutualisee (async et sync) : la duplication
// complete derivait — un correctif dans l'une pouvait rater l'autre.
// Priorite : peripherique par defaut Windows non virtuel (role multi), puis
// les ids d'origine par role, puis le 1er peripherique non virtuel.
// Retourne les args du 'set capture' ou null si rien a restaurer.
function micRestoreArgs(eps, cur, prev) {
  const r = chooseRestoreIds(eps, prev, cur);
  const cId = r.consoleId, mId = r.commId;
  if (!cId && !mId) return null; // garde restoreFile pour reessayer plus tard
  return ['set', 'capture', cId || mId, mId || cId, r.multiId || cId || mId];
}

function restoreMarker() {
  if (!fs.existsSync(restoreFile())) return null;
  return readRestoreMarker();
}

async function restoreMicNowP(tool) {
  try {
    if (!tool) return false;
    const prev = restoreMarker();
    if (!prev) return false;
    const eps = parseEndpoints(await audioExecP(tool, ['list']));
    let cur = { console: '', comm: '', multi: '' };
    try { cur = parseGet(await audioExecP(tool, ['get', 'capture'])); } catch {}
    const args = micRestoreArgs(eps, cur, prev);
    if (!args) return false;
    await audioExecP(tool, args);
    try { fs.unlinkSync(restoreFile()); } catch {}
    log('[mic] restauration micro OK (async)');
    return true;
  } catch (e) { log('[mic] restauration async: ' + (e && e.message), 'warn'); return false; }
}

// Variante synchrone : uniquement pour will-quit / uncaughtException ou le
// process se termine — un execFile async ne pourrait pas finir a temps.
function restoreMicNow(tool) {
  // Budget global : will-quit/uncaughtException ne doivent jamais geler la
  // fermeture. 3 appels x 15 s = ~45 s de blocage possible si AudioEndpoint
  // se fige (COM). On borne a 8 s au total ; en cas de dépassement le
  // marqueur audio-restore.json est conserve et la restauration sera
  // retentee au prochain lancement (restoreMicNowP / garde externe).
  const deadline = Date.now() + 8000;
  const syncT = (args) => {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error('budget temps de restauration epuise');
    return audioExecSync(tool, args, Math.min(5000, Math.ceil(left)));
  };
  try {
    if (!tool) return false;
    const prev = restoreMarker();
    if (!prev) return false;
    const eps = parseEndpoints(syncT(['list']));
    let cur = { console: '', comm: '', multi: '' };
    try { cur = parseGet(syncT(['get', 'capture'])); } catch {}
    const args = micRestoreArgs(eps, cur, prev);
    if (!args) return false;
    syncT(args);
    try { fs.unlinkSync(restoreFile()); } catch {}
    log('[mic] restauration micro OK (will-quit)');
    return true;
  } catch (e) { log('[mic] restauration will-quit: ' + (e && e.message), 'warn'); return false; }
}

// ---------- sons par defaut (base de bibliotheque, bundled dans l'exe) ----------
const DEFAULT_SOUND_NAMES = {
  'dry-fart.mp3': 'Pet Sec',
  'Discord Notification.mp3': 'Discord Notification',
  'Ultra Kill.mp3': 'Ultra Kill',
  'ta-gueule_6iavH8Q.mp3': 'Homer Ta gueule',
  'sarkozy-_-quelle-indignite.mp3': 'Quelle Indignité',
};

H('sounds:seed', () => {
  try {
    const src = path.join(__dirname, 'assets', 'sounds');
    const dst = path.join(app.getPath('userData'), 'default-sounds');
    fs.mkdirSync(dst, { recursive: true });
    return fs.readdirSync(src).filter((f) => DEFAULT_SOUND_NAMES[f]).map((f) => {
      const out = path.join(dst, f);
      const srcF = path.join(src, f);
      // Un fichier pre-existant tronque (ancien bug, AV) passait
      // existsSync : on compare la taille a la source et on recopie si
      // differente — un .part interrompu n'est plus protege pour toujours.
      let needCopy = true;
      if (fs.existsSync(out)) {
        try { needCopy = fs.statSync(out).size !== fs.statSync(srcF).size; } catch { needCopy = true; }
      }
      if (needCopy) {
        // Copie verbifiee : un copyFileSync interrompu (crash, AV) laissait un
        // fichier partiel que existsSync protegeait ensuite pour toujours.
        const tmp = out + '.part';
        try {
          fs.copyFileSync(srcF, tmp);
          const a = fs.statSync(srcF).size, b = fs.statSync(tmp).size;
          if (!a || a !== b) throw new Error('copie incomplete');
          fs.renameSync(tmp, out);
        } catch (ce) {
          try { fs.unlinkSync(tmp); } catch {}
          try { fs.unlinkSync(out); } catch {}
          log('[seed] copie ' + f + ' : ' + ce.message, 'warn');
          return null;
        }
      }
      return { name: DEFAULT_SOUND_NAMES[f], path: out };
    }).filter(Boolean);
  } catch { return []; }
});

let quitting = false; // will-quit : interdit tout NOUVEAU set capture/guard apres le debut de la sortie
let tapEpoch = 0; // incremente par tapStop : un tapStart en vol ne doit pas spawner apres un stop
let autoSetupChain = Promise.resolve(); // serialise les bascules micro : 2 appels concurrents spawnaient des guards AudioEndpoint dupliques
H('audio:autoSetup', (e, opts) => {
  const run = autoSetupChain.then(() => autoSetupImpl({
    enabled: !!(opts && opts.enabled),
    cableLabel: opts && typeof opts.cableLabel === 'string' ? opts.cableLabel : '',
  }));
  autoSetupChain = run.catch(() => {});
  return run;
});
async function autoSetupImpl({ enabled, cableLabel }) {
  // Bascule micro : Windows = AudioEndpoint (CABLE Output), Linux =
  // pactl set-default-source sur le monitor du null-sink (Discord suit la
  // source par défaut PulseAudio). ok:true sans objet = rien a faire.
  if (IS_LINUX) {
    if (quitting) return { ok: false, err: 'quitte' };
    micSwitching = true;
    try { return await linuxCable.switchMic(!!enabled); }
    catch (e) { return { ok: false, err: e.message }; }
    finally { micSwitching = false; }
  }
  if (!IS_WIN) return { ok: true, changed: false, unsupported: true };
  if (quitting) return { ok: false, err: 'quitte' }; // ne pas spawner AudioEndpoint pendant la sortie
  micSwitching = true;
  try {
    const tool = await ensureAudioTool();
    if (quitting) return { ok: false, err: 'quitte' };
    if (!tool) return { ok: false, err: 'composant audio natif indisponible : ' + (lastToolErr || 'compilation impossible') };
    if (!enabled) {
      // Rien a restaurer si aucun marqueur : ok. Marqueur present mais
      // restauration echouee -> on le dit au lieu de pretendre le succes.
      if (!fs.existsSync(restoreFile())) return { ok: true, changed: false };
      const restored = await restoreMicNowP(tool);
      return restored ? { ok: true, changed: true } : { ok: false, err: 'restauration du micro impossible (cible introuvable ou peripherique indisponible)' };
    }
    let eps = parseEndpoints(await audioExecP(tool, ['list']));
    let target = findCableCapture(eps, cableLabel);
    if (!target) {
      // Sans endpoint cable (VB-CABLE absent) : pas de bascule, on restaure
      // un eventuel etat precedent et on explique.
      await restoreMicNowP(tool);
      return { ok: false, err: 'périphérique « CABLE Output » introuvable — installe VB-CABLE (vb-audio.com/Cable)' };
    }
    let cur = parseGet(await audioExecP(tool, ['get', 'capture']));
    if (cur.console === target.id && cur.comm === target.id && cur.multi === target.id) {
      // Deja bascule : on ne touche a rien (restoreFile reste = marqueur de bascule active).
      // Sauf marqueur absent (suppression externe) -> etat incoherent, on signale
      // sans recreer de marqueur (un faux « precedent » restaurerait mal).
      const m = readRestoreMarker();
      if (!m) {
        log('[mic] entrees deja sur le cable mais audio-restore.json absent — restauration finale non garantie', 'warn');
        // Etat coincide (crash/pre-version sans marqueur) : on le signale au
        // renderer qui propose une reparation — sans ca, Discord restait sur
        // CABLE Output sans micro ni issue cote app.
        return { ok: true, changed: false, device: target.name, stuckCable: true };
      } else if (m.owner !== process.pid) {
        // Marqueur d'une session MORTE (crash precedent, guard perdu) : sans
        // adoption, will-quit restaurerait quand meme (restoreMicNow ignore
        // owner) mais un kill suivant laisserait le micro coince — le guard
        // ne surveillait que l'ancien pid. On adopte le marqueur (ids
        // d'origine preserves) et on respawn un guard pour ce pid.
        try {
          writeRestoreMarker({ ...m, owner: process.pid });
          spawnMicGuard(tool);
          log('[mic] marqueur audio-restore adopte (owner precedent mort)');
        } catch (e) { log('[mic] adoption marqueur: ' + e.message, 'warn'); }
      }
      return { ok: true, changed: false, device: target.name };
    }
    // Pas encore sur le cable : recuperer un eventuel etat incoherent puis memoriser le vrai peripherique
    {
      if (fs.existsSync(restoreFile())) {
        await restoreMicNowP(tool);
        cur = parseGet(await audioExecP(tool, ['get', 'capture']));
      }
      if (!fs.existsSync(restoreFile())) {
        writeRestoreMarker({ console: cur.console, comm: cur.comm, multi: cur.multi, owner: process.pid });
      }
      if (quitting) return { ok: false, err: 'quitte' };
      await audioExecP(tool, ['set', 'capture', target.id, target.id, target.id]);
      // Si will-quit est passe pendant l'exec, la restauration synchrone a
      // pu preceder ce set : on retente pour ne pas laisser le micro coince.
      if (quitting) { try { await restoreMicNowP(tool); } catch {} }
      if (!quitting) spawnMicGuard(tool);
      log('[mic] bascule capture -> ' + target.name);
      return { ok: true, changed: true, device: target.name };
    }
  } catch (e) {
    return { ok: false, err: e.message };
  } finally { micSwitching = false; }
}

// Restauration manuelle du micro (bouton reglages + beforeunload). Si
// audio-restore.json existe -> restoreMicNow (meme priorite qu'a la fermeture).
// Sinon, si une entree est coincee sur un peripherique virtuel (cable perdu,
// guard mort), on la rebascule sur le defaut Windows non virtuel ou le 1er
// peripherique non virtuel — filet de secours pour l'utilisateur.
ipcMain.on('audio:restore', (e, force) => {
  if (!fromApp(e)) return;
  // Serialise avec audio:autoSetup : deux 'set capture' AudioEndpoint ne
  // doivent jamais courir en parallele (watchdog/a4e403a pattern).
  const run = autoSetupChain.then(() => audioRestoreImpl(force === true));
  autoSetupChain = run.catch(() => {});
});
async function audioRestoreImpl(force) {
  if (IS_LINUX) {
    // Restauration demandée explicitement : le marqueur Linux est la
    // seule source de vérité — sans lui on ne touche pas à la source
    // par défaut (même règle que Windows : jamais d'écrasement d'un
    // choix manuel).
    try {
      const didRestore = await linuxCable.restore();
      if (!didRestore && force) await linuxCable.forceOffCable();
    } catch (e) { log('[mic-restore linux] ' + (e && e.message), 'warn'); }
    return;
  }
  if (!IS_WIN) return; // restauration micro = specificite Windows
  if (quitting) return; // ne pas compiler/lancer AudioEndpoint pendant la sortie
  micSwitching = true;
  try {
    const tool = await ensureAudioTool();
    if (quitting) return;
    if (!tool) { log('[mic-restore] outil audio indisponible : ' + (lastToolErr || 'inconnu'), 'warn'); return; }
    const hasMarker = fs.existsSync(restoreFile());
    // Securite : sans audio-restore.json, SoundFart n'a jamais bascule le micro
    // -> on ne touche a RIEN, sauf demande explicite (force = bouton reglages
    // ou proposition apres detection d'un etat coincide sur le cable).
    if (!hasMarker && !force) return;
    if (quitting) return; // will-quit gere deja la restauration synchrone
    if (hasMarker && await restoreMicNowP(tool)) return;
    if (quitting) return; // will-quit a deja restaure : ne pas re-spawner
    // restoreFile present = bascule faite par SoundFart mais restauration
    // incomplete (cible introuvable, JSON corrompu...) ; ou force sans
    // marqueur : dernier recours borne, on sort les roles coinces sur un
    // virtuel vers le defaut Windows non virtuel ou le 1er non virtuel.
    if (quitting) return; // will-quit gere deja la restauration
    const eps = parseEndpoints(await audioExecP(tool, ['list']));
    // flow='capture' comme chooseRestoreIds : un id render/capture
    // homonyme ne doit pas faire passer un virtuel pour du concret.
    const nameOf = (id) => { const e = eps.find((x) => x.id === id && x.flow === 'capture'); return e ? e.name : ''; };
    const cur = parseGet(await audioExecP(tool, ['get', 'capture']));
    const stuck = [cur.console, cur.comm, cur.multi].some((id) => id && VIRTUAL_RE_MAIN.test(nameOf(id)));
    if (!stuck || quitting) return;
    if (!hasMarker) {
      // Force sans marqueur (action utilisateur explicite) : memes priorites
      // que chooseRestoreIds — defaut Windows non virtuel, puis 1er non virtuel.
      const args = micRestoreArgs(eps, cur, {});
      if (!args) return;
      await audioExecP(tool, args);
      log('[mic-restore] force : entrees rebasculees hors peripherique virtuel', 'warn');
      return;
    }
    // Exiger un nom : un endpoint sans DeviceName passait VIRTUAL_RE.test('')
    // et etait traite comme « non virtuel » (memes regles que chooseRestoreIds).
    const fb = eps.find((e) => e.flow === 'capture' && e.name && !VIRTUAL_RE_MAIN.test(e.name));
    if (fb) {
      await audioExecP(tool, ['set', 'capture', fb.id, fb.id, fb.id]);
      // Etat force = nouvelle base : on consomme le marqueur pour ne pas
      // re-deranger l'utilisateur a la prochaine restauration.
      try { fs.unlinkSync(restoreFile()); } catch {}
      log('[mic-restore] micro force hors peripherique virtuel -> ' + fb.name);
    }
  } catch (err) { log('[mic-restore] ' + (err && err.message), 'warn'); }
  finally { micSwitching = false; }
}

H('shell:openDir', async (_e, d) => {
  const p = d && path.isAbsolute(String(d)) ? String(d) : app.getPath('userData');
  // stat async : un chemin UNC peut bloquer le thread principal (SF-REL-0604).
  const st = await fs.promises.stat(p).catch(() => null);
  if (!st || !st.isDirectory()) return 'not found';
  return shell.openPath(p);
});

// VB-CABLE : ouvre la page officielle de telechargement. L'URL est FIXE ici,
// jamais fournie par le renderer — pas d'openExternal generique.
H('cable:openPage', () => {
  // URL fixe officielle ; promesse catchée pour ne pas remonter en unhandledRejection.
  Promise.resolve(shell.openExternal('https://vb-audio.com/Cable/')).catch((e) => log('[cable] openExternal: ' + e.message, 'warn'));
});

// ---------- AudioTap : loopback systeme -> CABLE Input (enregistreur « audio du PC ») ----------
// Contourne l'impossibilite de capturer la sortie systeme via Chromium (getDisplayMedia/loopback
// renvoient « Could not start audio source » ou du silence sur certaines configs).
// tapProcs : source ('system' = monitor du sink par défaut = tout
// l'audio émis, 'cable' = monitor du null-sink SoundFart — Linux seulement)
// -> { proc, rem, killing, failed }. Un canal IPC par source.
const tapProcs = new Map();
const TAP_SOURCES = { SYSTEM: 'system', CABLE: 'cable' };
const TAP_CHANNEL = { system: 'sf:tapPcm', cable: 'sf:tapPcmCable' };

// Meme backoff que ensureAudioTool : sans lui, un csc.exe en panne
// relancait une compilation de 60 s a chaque tentative d'enregistrement.
let audioTapFailAt = 0;
async function ensureAudioTap() {
  if (!IS_WIN) return null; // AudioTap = loopback WASAPI : Windows uniquement
  const p = audioTapPath();
  if (toolSane(p, 4096)) { audioTapFailAt = 0; return p; }
  if (Date.now() - audioTapFailAt < 10 * 60 * 1000) return null;
  if (fs.existsSync(p)) discardCorruptTool(p, 'AudioTap');
  try { const t = await compileCs('AudioTap', 'AudioTap'); audioTapFailAt = 0; return t; }
  catch (e) { audioTapFailAt = Date.now(); lastToolErr = e.message; log('[audiotap] compilation: ' + e.message, 'error'); return null; }
}

// Mutex : deux tapStart concurrents (double-clic, retry renderer) passaient
// tous deux la boucle d'attente de sortie puis spawnaient chacun un
// processus -> double injection + processus orphelin.
let tapStartBusy = false;

// ---------- specification du processus de capture « audio » ----------
// Une spec par source ('system' = sortie par defaut,
// 'cable' = monitor SoundFart) :
// Windows : AudioTap.exe (loopback WASAPI de la sortie par defaut).
// Linux   : parec (pulseaudio-utils) sur le monitor .monitor du sink
//           correspondant — Chromium n'expose PAS les sources .monitor a
//           getUserMedia (verifie sous PulseAudio/WSLg). Format identique
//           dans les deux cas : float32 stereo 48 kHz = 8 octets/frame,
//           relaie au worklet via sf:tapPcm / sf:tapPcmCable.
let parecOk = null; // sonde --version une fois (null = pas encore teste)
async function parecSpec(device) {
  if (parecOk === null) {
    try { await execFileTracked('parec', ['--version'], { timeout: 10000 }); parecOk = true; }
    catch (e) {
      parecOk = false;
      const missing = e && (e.code === 'ENOENT' || /ENOENT/.test(String(e.message)));
      return { err: missing
        ? 'parec introuvable — installez pulseaudio-utils (ou pipewire-pulse)'
        : 'parec en échec : ' + (e && e.message) };
    }
  }
  if (!parecOk) return { err: 'parec introuvable — installez pulseaudio-utils (ou pipewire-pulse)' };
  // float32 stereo 48 kHz = 8 octets/frame — identique au mode pcm Windows.
  return {
    file: 'parec',
    args: ['--device=' + device, '--format=float32le', '--rate=48000', '--channels=2', '--latency-msec=50'],
  };
}
// 'system' = monitor du SINK PAR DEFAUT : equivalent exact du loopback
// WASAPI d'AudioTap (tout ce que l'utilisateur entend — voix Discord,
// musique, sons soundboard via l'ecoute locale). 'cable' = monitor du
// null-sink SoundFart (le flux destine a Discord : sons + micro mixe).
async function linuxTapSpec(src) {
  if (src === TAP_SOURCES.CABLE) {
    const st = await linuxCable.ensure();
    if (!st.ok) return { err: st.error || 'câble Linux indisponible' };
    return parecSpec(linuxCable.MONITOR());
  }
  const sink = await linuxCable.defaultSink();
  if (!sink) return { err: 'aucune sortie audio par défaut (pactl get-default-sink vide)' };
  return parecSpec(sink + '.monitor');
}
async function tapSpecFor(src) {
  if (IS_LINUX) return linuxTapSpec(src === TAP_SOURCES.CABLE ? TAP_SOURCES.CABLE : TAP_SOURCES.SYSTEM);
  const tool = await ensureAudioTap();
  if (!tool) return { err: 'composant audio natif indisponible : ' + (lastToolErr || 'compilation impossible') };
  // args[1] = pid du parent : AudioTap s'auto-termine si ce process meurt (anti-orphelin).
  return { file: tool, args: ['CABLE Input', String(process.pid), '0', '', 'pcm'] };
}

// Cablage commun aux deux plateformes : relais PCM frame-aligne vers le
// renderer + detection de mort (sf:tapDead) pour l'enregistreur.
function attachTapProc(proc, src) {
  const entry = { proc, rem: Buffer.alloc(0), killing: false, failed: false };
  tapProcs.set(src, entry);
  const channel = TAP_CHANNEL[src] || 'sf:tapPcm';
  proc.stdout.on('data', (chunk) => {
    // Un ancien processus encore en train de mourir ne doit pas injecter
    // son PCM dans le flux (mixage/echo).
    const e = tapProcs.get(src);
    if (!e || e.proc !== proc || !win || win.isDestroyed()) return;
    // N'envoyer au renderer que des frames completes : float32 stereo = 8 octets/frame.
    e.rem = Buffer.concat([e.rem, chunk]);
    const aligned = e.rem.length - (e.rem.length % 8);
    if (aligned <= 0) return;
    try { win.webContents.send(channel, e.rem.buffer.slice(e.rem.byteOffset, e.rem.byteOffset + aligned)); } catch {}
    e.rem = e.rem.slice(aligned);
  });
  proc.stderr.on('data', (d) => {
    // Tout le stderr est journalise : les lignes d'init revelent ou le tap
    // en est (init loopback, hr, srcBuf — ou erreurs parec) — indispensable
    // pour diagnostiquer un enregistrement « audio du PC » silencieux.
    for (const line of String(d).split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      log('[audiotap] ' + t.slice(0, 300), /ERREUR|echoue|introuvable|error|failed/i.test(t) ? 'error' : 'info');
    }
  });
  proc.on('exit', () => {
    const e = tapProcs.get(src);
    if (!e || e.proc !== proc) return;
    // Marqueur PAR PROCESS : la mort volontaire (tapStop) ne doit pas
    // envoyer tapDead ; une mort externe stoppe l'enregistrement.
    const wasKilled = proc._sfKilled === true || e.killing;
    e.killing = false;
    tapProcs.delete(src);
    if (!wasKilled && win && !win.isDestroyed()) { try { win.webContents.send('sf:tapDead', true); } catch (er) { log('[tap] send tapDead: ' + (er && er.message), 'warn'); } }
  });
  proc.on('error', () => {
    const e = tapProcs.get(src);
    if (!e || e.proc !== proc) return;
    e.killing = false; e.failed = true; e.rem = Buffer.alloc(0);
    // 'exit' n'est pas garanti apres 'error' : sans ce reset, la source
    // resterait referencee et les tapStart suivants mentiraient ok:true.
    tapProcs.delete(src);
  });
}

// sources : 'system' (audio du PC = monitor du sink par défaut) et/ou
// 'cable' (monitor SoundFart — Linux seulement ; Windows passe par
// getUserMedia). Retourne { ok, started, shared, missed } : 'shared' =
// source couverte par le même monitor qu'une autre (sink par défaut ==
// câble), 'missed' = erreurs par source.
H('audio:tapStart', async (_e, sources) => {
  if (!IS_WIN && !IS_LINUX) return { ok: false, err: 'capture système indisponible sur cette plateforme' };
  let srcs = Array.isArray(sources) ? sources.filter((x) => x === TAP_SOURCES.SYSTEM || x === TAP_SOURCES.CABLE) : [];
  if (!srcs.length) srcs = [TAP_SOURCES.SYSTEM];
  if (!IS_LINUX) srcs = [TAP_SOURCES.SYSTEM]; // Windows : le câble passe par getUserMedia
  srcs = [...new Set(srcs)];
  if (tapStartBusy) return { ok: false, err: 'démarrage capture audio déjà en cours' };
  const ep = tapEpoch;
  tapStartBusy = true;
  try {
    const specs = {};
    const started = [], shared = [], missed = [];
    for (const src of srcs) {
      const e = tapProcs.get(src);
      if (e && e.proc && e.proc.exitCode === null && !e.failed) { started.push(src); continue; }
      const spec = await tapSpecFor(src);
      if (ep !== tapEpoch) return { ok: false, err: 'arrêt demandé pendant le démarrage' };
      if (spec.err) { missed.push(src + ' : ' + spec.err); continue; }
      specs[src] = spec;
    }
    // Même moniteur pour deux sources (sink par défaut == câble) : un
    // seul processus — l'autre source est 'shared', son flux est déjà
    // dans le canal de la source primaire.
    const devOf = (sp) => {
      const i = sp.args.findIndex((a) => a.startsWith('--device='));
      return i >= 0 ? sp.args[i] : sp.args.join(' ');
    };
    const byDev = new Map();
    for (const src of Object.keys(specs)) {
      const d = devOf(specs[src]);
      if (byDev.has(d)) { shared.push(src); continue; }
      byDev.set(d, src);
    }
    for (const src of byDev.values()) {
      const spec = specs[src];
      const e0 = tapProcs.get(src);
      if (e0 && e0.killing) {
        // tapStop vient de tuer l'ancien processus sans que 'exit' soit
        // encore arrive : on attend sa sortie avant d'en respawn un.
        const t0 = Date.now();
        while (e0.killing && tapProcs.get(src) === e0 && Date.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 200));
        if (tapProcs.get(src) === e0 && e0.killing) { missed.push(src + ' : arrêt de l\'ancien processus de capture en cours'); continue; }
      }
      if (ep !== tapEpoch) return { ok: false, err: 'arrêt demandé pendant le démarrage' };
      const proc = spawn(spec.file, spec.args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: !IS_WIN });
      attachTapProc(proc, src);
      await new Promise((r) => setTimeout(r, 700));
      const e = tapProcs.get(src);
      if (!e || e.proc !== proc || e.proc.exitCode !== null || e.failed) {
        missed.push(src + ' : le processus de capture audio s\'est arrêté au démarrage');
        continue;
      }
      started.push(src);
    }
    if (!started.length) return { ok: false, err: missed.join(' · ') || 'aucune source de capture' };
    return { ok: true, started, shared, missed };
  } catch (e) { return { ok: false, err: e.message }; }
  finally { tapStartBusy = false; }
});

H('audio:tapStop', () => {
  tapEpoch++; // invalide tout tapStart en vol (compile/spawn a venir)
  for (const e of tapProcs.values()) {
    e.killing = true;
    try { e.proc._sfKilled = true; e.proc.kill(); } catch { e.killing = false; }
  }
  // Les entrees restantes sont retirees par le handler 'exit' ; on purge
  // aussi ici : un 'exit' tardif ne doit pas renvoyer de tapDead.
  tapProcs.clear();
  return { ok: true };
});

// ---------- VB-CABLE : detection des endpoints uniquement ----------
// VB-CABLE n'est NI embarque NI installe par SoundFart (licence VB-Audio).
// L'utilisateur l'installe depuis https://vb-audio.com/Cable/ ; le renderer
// detecte les peripheriques « CABLE Input/Output » via enumerateDevices et
// devicechange. Ici on ne garde que la bascule micro (cableLabel -> endpoint).

// Watchdog : re-verifie periodiquement que l'entree par defaut est toujours sur le cable.
// Si l'entree a ete modifiee hors SoundFart (utilisateur ou app tierce), la
// surveillance est suspendue pour la session — jamais de re-bascule forcee.
// Executions serialisees (watchdogBusy), jamais de execFileSync (ne bloque pas les
// raccourcis globaux). Si l'entree est modifiee hors SoundFart, on considere que
// c'est un choix de l'utilisateur : la surveillance est suspendue pour la session
// (reglage « surveillance micro » pour la reactiver au prochain lancement).
const audioExecP = (tool, args) => execFileTracked(tool, args, { encoding: 'utf8', timeout: 15000 }).then((r) => r.stdout);
let watchdogBusy = false;
let micWatchSuspended = false;
let micSwitching = false; // autoSetup/restore en cours : le watchdog ne doit pas voir la transition comme un choix externe

async function watchdogMic() {
  // quitting : un tick dans la fenetre will-quit -> process.exit pouvait
  // lancer ensureAudioTool (compile csc 60 s) et spawn des enfants APRES
  // la boucle de kill du will-quit -> csc.exe/AudioEndpoint orphelins.
  // !IS_WIN && !IS_LINUX : le watchdog interroge AudioEndpoint (COM) sous
  // Windows, pactl sous Linux — inutile ailleurs.
  if ((!IS_WIN && !IS_LINUX) || quitting || watchdogBusy || micWatchSuspended || micSwitching) return;
  if (IS_LINUX) { await watchdogMicLinux(); return; }
  watchdogBusy = true;
  try {
    if (!fs.existsSync(restoreFile()) || !fs.existsSync(configFile())) return;
    // Borne de lecture : config:load limite a 16 Mo, le watchdog doit
    // appliquer la meme regle (un fichier bloque/geant gele le main).
    try { if (fs.statSync(configFile()).size > 16 * 1024 * 1024) return; } catch { return; }
    const cfg = JSON.parse(fs.readFileSync(configFile(), 'utf-8'));
    // settings absent = defauts du renderer (autoSwitchMic/watchdogMic
    // actifs) : les traiter comme {} pour ne pas desarmer le watchdog
    // alors que l'UI l'affiche arme (config editee main / ancienne).
    const rawSt = cfg && cfg.settings;
    const st = (rawSt && typeof rawSt === 'object' && !Array.isArray(rawSt)) ? rawSt : {};
    // Aligne sur normalizeCfg (app.js) : absent = defaut actif, present
    // doit etre strictement true — 'false' string ou autre desactive.
    if (st.autoSwitchMic !== undefined && st.autoSwitchMic !== true) return;
    if (st.watchdogMic !== undefined && st.watchdogMic !== true) return;
    // ensureAudioTool APRES les gardes config : sinon un watchdog/desarme
    // ou une config corrompue declenchait une compilation C# toutes les
    // 30 s pour rien (SF-REL-0653 revue).
    const tool = await ensureAudioTool();
    if (!tool) return;
    const eps = parseEndpoints(await audioExecP(tool, ['list']));
    const target = findCableCapture(eps, st.cableLabel);
    if (!target) return;
    const cur = parseGet(await audioExecP(tool, ['get', 'capture']));
    if ((cur.console !== target.id || cur.comm !== target.id || cur.multi !== target.id) && !micSwitching) {
      micWatchSuspended = true;
      log('[mic-watchdog] entree modifiee hors SoundFart -> surveillance suspendue pour la session', 'warn');
      if (win && !win.isDestroyed()) { try { win.webContents.send('sf:micWatchOff', target.name); } catch (e) { log('[mic-watchdog] send micWatchOff: ' + (e && e.message), 'warn'); } }
    }
  } catch (e) { log('[mic-watchdog] ' + e.message, 'warn'); }
  finally { watchdogBusy = false; }
}

// Watchdog Linux : même règle que Windows — si la source par défaut n'est
// plus le micro virtuel soundfart_micro (voix+sons mélangés côté serveur)
// alors qu'une bascule est active (marqueur), c'est un choix externe ->
// surveillance suspendue pour la session, jamais de re-bascule forcée.
async function watchdogMicLinux() {
  if (watchdogBusy) return;
  watchdogBusy = true;
  try {
    if (!linuxCable.hasMarker() || !fs.existsSync(configFile())) return;
    try { if (fs.statSync(configFile()).size > 16 * 1024 * 1024) return; } catch { return; }
    const cfg = JSON.parse(fs.readFileSync(configFile(), 'utf-8'));
    const st = (cfg && cfg.settings && typeof cfg.settings === 'object' && !Array.isArray(cfg.settings)) ? cfg.settings : {};
    if (st.autoSwitchMic !== undefined && st.autoSwitchMic !== true) return;
    if (st.watchdogMic !== undefined && st.watchdogMic !== true) return;
    const cur = await linuxCable.defaultSource();
    const mic = linuxCable.MIC();
    if (cur && cur !== mic && !micSwitching) {
      micWatchSuspended = true;
      log('[mic-watchdog linux] source modifiee hors SoundFart -> surveillance suspendue pour la session', 'warn');
      if (win && !win.isDestroyed()) { try { win.webContents.send('sf:micWatchOff', mic); } catch (e) { log('[mic-watchdog linux] send micWatchOff: ' + (e && e.message), 'warn'); } }
    }
  } catch (e) { log('[mic-watchdog linux] ' + (e && e.message), 'warn'); }
  finally { watchdogBusy = false; }
}

// ---------- fenetre ----------
function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#0e0d18',
    title: 'SoundFart',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      autoplayPolicy: 'no-user-gesture-required',
      backgroundThrottling: false,
    },
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  // Diagnostic : F12 ou Ctrl+Maj+I ouvre les outils de developpement
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'F11') {
      win.setMenuBarVisibility(!win.isMenuBarVisible());
      e.preventDefault();
      return;
    }
    if (input.type === 'keyDown' && (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i'))) {
      win.webContents.toggleDevTools();
      e.preventDefault();
    }
  });
  win.webContents.on('console-message', (event, level, message, line, sourceId) => {
    const d = (event && typeof event === 'object' && 'message' in event)
      ? { level: event.level, message: event.message, line: event.lineNumber, sourceId: event.sourceId }
      : { level, message, line, sourceId };
    // Meme sanitization que ui:log : un console.error avec \n pourrait
    // forger des lignes de log au format timestamp/niveau.
    if ((d.level === 3 || d.level === 'error') && uiLogAllowed('page')) log(`[page] ${String(d.message).replace(/[\r\n\x00-\x1f]/g, ' ').slice(0, 800)} (${d.sourceId}:${d.line})`, 'error');
  });
  // Anti-boucle : 1 reload par fenetre de 5 min (avant : 1 reload par
  // SESSION — un crash des mois apres le premier declenchait app.quit()
  // au lieu d'un simple reload). Second crash dans la fenetre = zombie.
  let lastRendererReload = 0;
  const RELOAD_WINDOW_MS = 5 * 60 * 1000;
  win.webContents.on('render-process-gone', (_e, details) => {
    log('[crash] ' + JSON.stringify(details), 'error');
    crashReport({
      module: 'renderer', type: 'render-process-gone',
      message: 'reason=' + (details && details.reason),
      exitCode: details && Number.isFinite(details.exitCode) ? details.exitCode : null,
      extra: { reason: details && details.reason },
    });
    // Un renderer mort = fenetre morte : on tente UNE recharge (config/audio
    // repartent proprement) plutot que de laisser une app inutilisable.
    if (Date.now() - lastRendererReload > RELOAD_WINDOW_MS && win && !win.isDestroyed()) {
      lastRendererReload = Date.now();
      setTimeout(() => { if (win && !win.isDestroyed()) win.webContents.reload(); }, 500);
    } else if (win && !win.isDestroyed()) {
      // Second crash : la fenetre est morte sans diagnostic — on le dit
      // puis on QUITTE : une app sans renderer est un zombie, et le
      // will-quit restaure le micro proprement (SF-REL-0054).
      dialog.showErrorBox('SoundFart', mt('Le moteur audio a planté une seconde fois.\n\nRedémarre l\'application — si le problème revient, envoie soundfart.log au support.'));
      app.quit();
    }
  });
  // Renderer gele (boucle infinie JS, decodeAudioData lourd, WASM…) : sans
  // ce handler l'app reste figee sans aucun diagnostic. Log seul — pas de
  // kill automatique (un reload sur un simple long calcul serait pire).
  win.webContents.on('unresponsive', () => {
    log('[renderer] unresponsive (interface gelee)', 'warn');
    crashReport({ module: 'renderer', type: 'unresponsive', message: 'interface gelee' });
  });
  win.webContents.on('responsive', () => log('[renderer] responsive a nouveau', 'info'));
  win.webContents.on('did-fail-load', (_e, code, desc, url) => {
    log(`[load] ${code} ${desc} ${url}`, 'error');
    crashReport({ module: 'renderer', type: 'did-fail-load', message: code + ' ' + desc, extra: { url } });
    dialog.showErrorBox('SoundFart', mt('Impossible de charger l\'interface ({desc}).\n\nVerifie que le dossier « src » (index.html, style.css, app.js) est bien a cote de main.js.', { desc }));
  });

  // index.html est normalement dans « src » ; on accepte aussi le meme dossier que main.js
  const indexPath = [path.join(__dirname, 'src', 'index.html'), path.join(__dirname, 'index.html')].find((p) => fs.existsSync(p));
  if (!indexPath) {
    log('[load] index.html introuvable dans ' + __dirname, 'error');
    dialog.showErrorBox('SoundFart', mt('Fichiers de l\'interface introuvables.\n\nLe dossier « src » (contenant index.html, style.css et app.js) doit se trouver a cote de main.js.\n\nDossier actuel : {dir}', { dir: __dirname }));
    app.quit();
    return;
  }
  win.loadFile(indexPath);
}

app.whenReady().then(() => {
  refreshUiLang();
  Menu.setApplicationMenu(buildMenu());
  // Permissions audio : 'microphone' (Chromium recent separe micro de 'media'
  // — refuser 'microphone' vide enumerateDevices et refuse getUserMedia),
  // 'media' accorde seulement si audio seul, 'display-capture' pour le
  // repli loopback. Chaque decision est journalisee (permission, origine,
  // mediaTypes, raison) — un refus audio est toujours explicable.
  const { decideMediaPermission } = require('./lib/media-permission');
  const permOriginOk = (wc) => {
    try { return /[\\/]index\.html$/.test(new URL(wc.getURL()).pathname); } catch { return false; }
  };
  const logPerm = (permission, origin, mediaTypes, d) =>
    log('[perm] ' + permission + ' origin=' + String(origin).slice(0, 120)
      + ' mediaTypes=' + JSON.stringify(mediaTypes || null)
      + ' -> ' + (d.allow ? 'ALLOW' : 'DENY') + ' (' + d.reason + ')', d.allow ? 'info' : 'warn');
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb, details) => {
    const origin = wc && wc.getURL ? wc.getURL() : '?';
    const mediaTypes = details && details.mediaTypes;
    if (!permOriginOk(wc)) {
      logPerm(permission, origin, mediaTypes, { allow: false, reason: 'origine non autorisee' });
      return cb(false);
    }
    const d = decideMediaPermission(permission, details);
    logPerm(permission, origin, mediaTypes, d);
    cb(d.allow);
  });
  session.defaultSession.setPermissionCheckHandler((wc, permission, _origin, details) => {
    if (!permOriginOk(wc)) return false;
    return decideMediaPermission(permission, details).allow;
  });
  // Enregistreur : autorise getDisplayMedia pour capturer l'audio systeme (boucle locale Windows)
  // Origine : seule la page SoundFart peut demander une capture — comme
  // permOriginOk pour les permissions (un frame etranger ne passe pas).
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    // Origine : seule la page SoundFart peut demander une capture — comme
    // permOriginOk pour les permissions (un frame etranger ne passe pas).
    let originOk = false;
    try {
      const u = request.securityOrigin || (request.frame && request.frame.url) || '';
      originOk = /[\\/]index\.html$/.test(new URL(u).pathname);
    } catch {}
    if (!originOk) {
      log('[displaymedia] refuse: origine ' + String((request && request.securityOrigin) || '?').slice(0, 120), 'warn');
      return callback({});
    }
    log(`[displaymedia] requete audio=${request.audioRequested} video=${request.videoRequested}`);
    desktopCapturer.getSources({ types: ['screen'] }).then((sources) => {
      log(`[displaymedia] ${sources.length} source(s) ecran`);
      const opts = {};
      // getDisplayMedia exige une source video quand le renderer la demande
      // (video:true) — sans elle la requete echoue et le repli enregistreur
      // etait mort. Le renderer garde la piste video vivante sans jamais la
      // lire (loopback audio seulement) : sources[0] = ecran primaire.
      if (request.videoRequested && sources.length) opts.video = sources[0];
      if (request.audioRequested) opts.audio = 'loopback';
      callback(Object.keys(opts).length ? opts : {});
    }).catch((e) => { log('[displaymedia] getSources: ' + e.message, 'warn'); callback({}); });
  });
  createWindow();
  // Rapports d'erreurs : envoi differe des rapports en attente (file
  // userData/reports/) + balayage periodique. Jamais bloquant, jamais
  // sans consentement 'yes' (le collecteur purge sinon).
  try { errReporter && errReporter.flush(); } catch {}
  setInterval(() => { try { errReporter && errReporter.flush(); } catch {} }, 15 * 60 * 1000).unref();
  // Sleep/wake : les peripheriques audio peuvent etre re-enumeres
  // differemment au reveil sans devicechange fiable ; on journalise et on
  // demande au renderer de re-resoudre ses peripheriques. Limite connue :
  // un enregistrement MediaRecorder en cours peut contenir un trou
  // silencieux pendant la veille (non detectable sans horloge audio).
  powerMonitor.on('suspend', () => log('[power] veille systeme', 'warn'));
  powerMonitor.on('resume', () => {
    log('[power] reveil systeme');
    if (win && !win.isDestroyed()) { try { win.webContents.send('sf:powerResume'); } catch (e) { log('[power] send powerResume: ' + (e && e.message), 'warn'); } }
  });
  setInterval(watchdogMic, 30000); // 30 s suffisent : 2 spawn AudioEndpoint toutes les 10 s coutaient ~2 % CPU en continu
}).catch((e) => {
  // Sans catch : une exception synchrone dans l'init deviendrait un
  // unhandledRejection — processus zombie sans fenetre ni window-all-closed.
  log('[fatal] init whenReady: ' + (e && e.stack || e), 'error');
  try { dialog.showErrorBox('SoundFart', mt('Erreur fatale au démarrage : {err}', { err: (e && e.message) })); } catch {}
  app.quit();
});

// Forensique crash renderer (-1/143) : le service audio WebAudio tourne dans
// un processus utilitaire Chromium — ses crashes (audio device error) ne
// passent ni par render-process-gone ni forcement par Crashpad. On journalise
// chaque mort de processus enfant avec raison/exitCode/serviceName.
app.on('child-process-gone', (_e, details) => {
  try {
    const d = details || {};
    log('[child-gone] ' + JSON.stringify({
      type: d.type, name: d.name, reason: d.reason, exitCode: d.exitCode,
      serviceName: d.serviceName, serviceFilePath: d.serviceFilePath,
    }), 'warn');
    // serviceFilePath exclu : chemin local d'un binaire systeme, sans
    // valeur de diagnostic et potentiellement identifiant.
    crashReport({
      module: 'child', type: 'child-process-gone',
      message: 'type=' + d.type + ' name=' + d.name + ' reason=' + d.reason,
      exitCode: Number.isFinite(d.exitCode) ? d.exitCode : null,
      extra: { type: d.type, name: d.name, reason: d.reason, serviceName: d.serviceName },
    });
  } catch {}
});

app.on('window-all-closed', () => app.quit());
// Filet de securite : une exception fatale ne doit pas laisser le micro coince sur le cable.
process.on('uncaughtException', (e) => {
  log('[fatal] uncaughtException: ' + (e && e.stack || e), 'error');
  crashReport({ module: 'main', type: 'uncaughtException', message: e && e.message, stack: e && e.stack });
  try {
    if (IS_WIN) {
      const t = audioToolPath();
      if (fs.existsSync(t) && fs.existsSync(restoreFile())) restoreMicNow(t);
    } else if (IS_LINUX) {
      try { linuxCable.restoreSync(); } catch {}
    }
  } catch {}
  // Continuer dans un etat potentiellement corrompu est plus risque que de
  // sortir : on restaure le micro (will-quit le refera, idempotent) puis on
  // quitte proprement au lieu de laisser tourner un main blesse.
  setTimeout(() => { try { app.quit(); } catch {} }, 500);
});
process.on('unhandledRejection', (e) => {
  log('[fatal] unhandledRejection: ' + (e && e.stack || e), 'error');
  crashReport({ module: 'main', type: 'unhandledRejection', message: e && e.message, stack: e && e.stack });
});
app.on('will-quit', () => {
  quitting = true; // barriere : ni autoSetup ni audio:restore ne doivent plus toucher aux peripheriques
  if (!isPrimary) return; // ne jamais restaurer le micro depuis une 2e instance
  // Derniere chance d'envoyer les rapports en attente — fire-and-forget :
  // le process peut mourir avant la reponse, la file reste de toute facon.
  try { errReporter && errReporter.flush(); } catch {}
  globalShortcut.unregisterAll();
  // Tue les enfants encore vivants (yt-dlp/ffmpeg) : taskkill /T emporte
  // l'arbre entier — p.kill() seul laisserait le ffmpeg petit-enfant tourner.
  // execFileSync borne (2 s/PID) : killTree async n'aurait pas le temps de
  // finir avant la mort du process — ffmpeg restait orphelin et continuait
  // d'ecrire un MP3 partiel apres la fermeture.
  // Budget global 6 s : N enfants x 2 s de taskkill pouvaient geler la
  // fermeture plusieurs dizaines de secondes. Au-dela on se contente de
  // p.kill() (non bloquant) — un orphelin court est prefere a un gel.
  const killDeadline = Date.now() + 6000;
  for (const p of [...childProcs]) {
    if (p.exitCode !== null) continue; // deja sorti : taskkill frapperait un PID reutilise
    const left = killDeadline - Date.now();
    if (left <= 0) { try { p.kill(); } catch {} break; }
    if (IS_WIN) {
      try { execFileSync('taskkill', ['/pid', String(p.pid), '/T', '/F'], { timeout: Math.min(2000, left), windowsHide: true }); } catch {}
    } else {
      // POSIX : kill du groupe (enfants spawnes detached) puis du pid.
      try { process.kill(-p.pid, 'SIGKILL'); } catch { try { p.kill('SIGKILL'); } catch {} }
    }
    try { p.kill(); } catch {}
  }
  childProcs.clear();
  for (const e of tapProcs.values()) { try { e.proc._sfKilled = true; e.proc.kill(); } catch {} }
  tapProcs.clear();
  try {
    // audio-restore.json ne peut exister que si une bascule Windows a eu
    // lieu ; sous Linux le marqueur est linux-mic-restore.json (pactl).
    if (IS_WIN) {
      const tool = audioToolPath();
      if (fs.existsSync(restoreFile())) {
        log('[mic] will-quit : marqueur present, restauration lancee');
        if (!fs.existsSync(tool)) log('[mic] restauration impossible : AudioEndpoint.exe absent', 'warn');
        else if (!restoreMicNow(tool)) log('[mic] restauration a la fermeture echouee — micro peut rester sur le peripherique virtuel', 'warn');
      } else {
        log('[mic] will-quit : pas de marqueur audio-restore (bascule jamais faite ou deja restauree)');
      }
    } else if (IS_LINUX) {
      try {
        if (linuxCable.restoreSync()) log('[mic] will-quit : source micro Linux restauree');
      } catch (e) { log('[mic] restauration will-quit linux: ' + (e && e.message), 'warn'); }
    }
  } catch (e) { log('[mic] restauration will-quit: ' + (e && e.message), 'warn'); }
});
