'use strict';
// Câble virtuel Linux : null-sink PulseAudio/PipeWire via pactl.
// Équivalent de VB-CABLE : le sink 'soundfart_cable' reçoit la sortie
// Discord de SoundFart ; sa source '.monitor' est choisie comme micro
// dans Discord. Idempotent : un sink existant est réutilisé, jamais
// dupliqué. Le sink est CONSERVÉ entre les lancements — on ne touche
// jamais au module d'un autre processus, donc pas de déchargement.
//
// Bascule micro (équivalent Linux d'AudioEndpoint.exe) : le mélange
// voix+sons est fait par le SERVEUR audio, pas par le renderer —
// module-remap-source crée 'soundfart_micro' (miroir du monitor du
// câble) et module-loopback envoie le vrai micro dans le sink. La source
// par défaut passe sur soundfart_micro : Discord — qui suit la source
// par défaut — capte voix+sons sans aucun getUserMedia (donc sans
// risque de re-ciblage WirePlumber ni de boucle). Marqueur JSON + guard
// détaché (shell) pour restauration même après crash, comme audio-restore.
const fs = require('fs');
function createLinuxCable(deps) {
  const { log, execFileTracked, H } = deps;
  // platform injectable pour les tests (defaut : plateforme reelle).
  const IS_LINUX = (deps.platform || process.platform) === 'linux';
  const SINK_NAME = 'soundfart_cable';
  // Description SANS espace ni guillemets : les args module de pactl sont
  // tokenises sur les espaces et les quotes sont passees litteralement au
  // parseur de proprietes PA -> « Module initialization failed » (teste sous
  // PulseAudio 17 / WSLg). « SoundFart-Cable » matche toujours /soundfart/i.
  const SINK_DESC = 'SoundFart-Cable';

  const pactl = (args, timeout) =>
    execFileTracked('pactl', args, { timeout: timeout || 10000 });

  // ENOENT = pactl absent ; sinon on propage l'extrait stderr de pactl
  // (exit N : ...) pour ne pas déguiser un load-module en « serveur KO ».
  const pactlErr = (e) => {
    if (e && e.code === 'ENOENT') {
      return 'pactl introuvable — installez pulseaudio-utils ou pipewire-pulse';
    }
    const base = 'serveur audio injoignable (PulseAudio/PipeWire)';
    const detail = e && e.message
      ? String(e.message).replace(/^exit \d+ :\s*/, '').replace(/\s+/g, ' ').trim().slice(0, 160)
      : '';
    return detail ? base + ' — ' + detail : base;
  };

  // Noms de sinks/sources : 'pactl list short X' -> lignes "idx\tname\t…".
  async function names(kind) {
    const out = await pactl(['list', 'short', kind]);
    return new Set(
      ((out && out.stdout) || '').split(/\r?\n/)
        .map((l) => l.split('\t')[1])
        .filter(Boolean)
    );
  }

  async function status() {
    if (!IS_LINUX) return { linux: false, pactl: false, server: false, sink: false, monitor: false };
    const st = { linux: true, pactl: false, server: false, sink: false, monitor: false };
    try {
      await pactl(['info']);
      st.pactl = st.server = true;
    } catch (e) {
      st.error = pactlErr(e);
      st.pactl = !(e && e.code === 'ENOENT'); // pactl présent, serveur KO
      log('[linux-cable] status: ' + st.error);
      return st;
    }
    try {
      const [sinks, sources] = await Promise.all([names('sinks'), names('sources')]);
      st.sink = sinks.has(SINK_NAME);
      st.monitor = sources.has(SINK_NAME + '.monitor');
    } catch (e) {
      st.error = pactlErr(e);
    }
    log('[linux-cable] status: ' + JSON.stringify(st));
    return st;
  }

  // Single-flight : un seul ensure en cours, les appels suivants
  // partagent la même promesse (anti double-création).
  let flight = null;
  async function ensure() {
    if (!IS_LINUX) return { ok: false, error: 'réservé à Linux' };
    if (flight) return flight;
    flight = doEnsure().finally(() => { flight = null; });
    return flight;
  }

  async function doEnsure() {
    try {
      await pactl(['info']);
      const sinks = await names('sinks');
      if (sinks.has(SINK_NAME)) return { ok: true, created: false };
      await pactl([
        'load-module', 'module-null-sink',
        'sink_name=' + SINK_NAME,
        'sink_properties=device.description=' + SINK_DESC,
      ], 20000);
      log('[linux-cable] null-sink créé : ' + SINK_NAME);
      return { ok: true, created: true };
    } catch (e) {
      const error = pactlErr(e);
      log('[linux-cable] ensure KO : ' + error + ' (' + (e && e.message) + ')');
      return { ok: false, error };
    }
  }

  // ---------- bascule micro : source par défaut -> micro virtuel mixé ----------
  const MONITOR = () => SINK_NAME + '.monitor';
  // Micro virtuel (voix + sons) : c'est la source que Discord doit capter.
  const MIC_NAME = 'soundfart_micro';
  const MIC = () => MIC_NAME;
  const realMic = (n) => !!n && !/\.monitor$/.test(n) && !/soundfart/i.test(n);
  const markerFile = () => (deps.markerFile ? deps.markerFile() : null);
  const myPid = () => (deps.pid != null ? deps.pid : process.pid);

  function readMarker() {
    const f = markerFile();
    if (!f) return null;
    try { return JSON.parse(fs.readFileSync(f, 'utf-8')); } catch { return null; }
  }
  function writeMarker(obj) {
    const f = markerFile();
    if (!f) return;
    try {
      const t = f + '.tmp';
      fs.writeFileSync(t, JSON.stringify(obj));
      fs.renameSync(t, f);
    } catch (e) { log('[linux-cable] marqueur: ' + e.message, 'warn'); }
  }
  function clearMarker() {
    const f = markerFile();
    if (!f) return;
    try { fs.unlinkSync(f); } catch {}
  }

  // pipewire-pulse : 'pactl get-default-X' ne sait pas nommer le monitor
  // d'un null-sink — pour soundfart_cable.monitor il retombe sur la 1re
  // vraie source (ex. le G930) alors que le routage reel suit la metadata
  // WirePlumber 'default.audio.X' (qui porte le nom du NODE : soundfart_cable,
  // alsa_input...). On lit donc la metadata en priorite, pactl en repli
  // (PulseAudio pur n'a pas de pw-metadata).
  async function wpDefaultNode(kind) {
    try {
      const out = await execFileTracked('pw-metadata', ['-n', 'default'], { timeout: 5000 });
      const text = String((out && out.stdout) || '');
      const m = new RegExp("key:'default\\.audio\\." + kind + "'\\s+value:'([^']+)'").exec(text);
      if (!m) return null;
      const j = JSON.parse(m[1]);
      return (j && typeof j.name === 'string' && j.name) || null;
    } catch { return null; }
  }

  async function defaultSource() {
    const node = await wpDefaultNode('source');
    if (node) {
      const srcs = await names('sources');
      if (srcs.has(node)) return node;
      const mon = node + '.monitor';
      if (srcs.has(mon)) return mon;
    }
    const out = await pactl(['get-default-source']);
    return String((out && out.stdout) || '').trim() || null;
  }
  async function defaultSink() {
    const node = await wpDefaultNode('sink');
    if (node) return node;
    const out = await pactl(['get-default-sink']);
    return String((out && out.stdout) || '').trim() || null;
  }
  const setDefaultSource = (name) => pactl(['set-default-source', String(name)], 10000);

  // Décharge tous les modules micro SoundFart (reconnus par leurs
  // arguments, donc aussi ceux d'une session morte). Le null-sink est
  // conservé : il ne matche aucun motif.
  async function unloadMix() {
    const out = await pactl(['list', 'short', 'modules']);
    for (const line of String((out && out.stdout) || '').split(/\r?\n/)) {
      const [id, name, args] = line.split('\t');
      const ours = (name === 'module-loopback' && /sink=soundfart_cable\b/.test(args || ''))
        || (name === 'module-remap-source' && /source_name=soundfart_micro\b/.test(args || ''));
      if (ours) await pactl(['unload-module', id]);
    }
  }
  // Mélange fait par le serveur audio : vrai micro -> câble -> soundfart_micro.
  async function loadMix(mic) {
    await unloadMix();
    await pactl(['load-module', 'module-remap-source', 'master=' + MONITOR(),
      'source_name=' + MIC_NAME, 'source_properties=device.description=SoundFart-Micro']);
    await pactl(['load-module', 'module-loopback', 'source=' + mic, 'sink=' + SINK_NAME,
      'latency_msec=30', 'source_dont_move=true', 'sink_dont_move=true']);
  }

  // Micro débranché : PulseAudio/PipeWire décharge le loopback et ne le
  // recrée pas. On le recharge dès que le micro mémorisé réapparaît.
  let timer = null;
  let repairing = null;
  function repair() {
    if (repairing) return repairing;
    repairing = (async () => {
      const m = readMarker();
      if (!timer || !m || !realMic(m.source)) return false;
      const out = await pactl(['list', 'short', 'modules']);
      if (/module-loopback\t[^\n]*sink=soundfart_cable\b/.test(String((out && out.stdout) || ''))) return false;
      if (!(await names('sources')).has(m.source)) return false; // toujours débranché
      await loadMix(m.source);
      await setDefaultSource(MIC());
      log('[linux-cable] micro revenu, mélange rechargé : ' + m.source);
      return true;
    })().catch((e) => { log('[linux-cable] repair: ' + pactlErr(e), 'warn'); return false; })
      .finally(() => { repairing = null; });
    return repairing;
  }
  function startMonitor() {
    if (timer) return;
    timer = setInterval(repair, deps.repairMs || 3000);
    if (timer.unref) timer.unref();
  }
  function stopMonitor() {
    clearInterval(timer);
    timer = null;
  }

  // Garde externe : si l'app meurt sans restauration (kill, crash), le
  // guard détaché (sh) attend la mort du parent puis rend la source
  // d'origine — même rôle que 'AudioEndpoint guard' sous Windows.
  const guardPids = new Set();
  function spawnGuard(source) {
    if (!deps.spawn || !source) return;
    const script = 'while kill -0 "$1" 2>/dev/null; do sleep 2; done; pactl set-default-source "$2" 2>/dev/null; '
      + 'pactl list short modules | grep -E "sink=soundfart_cable|source_name=soundfart_micro" | cut -f1 | while read -r i; do pactl unload-module "$i"; done';
    try {
      const g = deps.spawn('sh', ['-c', script, 'sf-linux-mic-guard', String(myPid()), source],
        { detached: true, stdio: 'ignore' });
      if (g.pid) {
        guardPids.add(g.pid);
        g.on('exit', () => guardPids.delete(g.pid));
        g.on('error', () => guardPids.delete(g.pid));
      }
      g.on('error', (e) => log('[linux-cable] guard: ' + (e && e.message), 'warn'));
      g.unref();
    } catch (e) { log('[linux-cable] guard spawn: ' + e.message, 'warn'); }
  }
  function killGuards() {
    for (const pid of guardPids) { try { process.kill(pid); } catch {} }
    guardPids.clear();
  }

  // Restauration : remet la source mémorisée puis consomme le marqueur.
  // Retourne true si une restauration a été faite.
  async function restore() {
    const m = readMarker();
    if (!m) return false;
    stopMonitor();
    if (repairing) await repairing; // ne pas recharger après le déchargement
    killGuards();
    if (m.source) {
      try { await setDefaultSource(m.source); log('[linux-cable] source micro restaurée -> ' + m.source); }
      catch (e) { log('[linux-cable] restore: ' + pactlErr(e), 'warn'); }
    }
    try { await unloadMix(); } catch (e) { log('[linux-cable] unload: ' + pactlErr(e), 'warn'); }
    clearMarker();
    return true;
  }
  // Variante synchrone pour will-quit/uncaughtException (pas d'await possible).
  function restoreSync() {
    const m = readMarker();
    if (!m) return false;
    stopMonitor();
    killGuards();
    if (m.source && deps.execFileSync) {
      try { deps.execFileSync('pactl', ['set-default-source', String(m.source)], { timeout: 3000 }); }
      catch (e) { log('[linux-cable] restoreSync: ' + (e && e.message), 'warn'); }
    }
    if (deps.execFileSync) {
      try {
        const out = String(deps.execFileSync('pactl', ['list', 'short', 'modules'], { timeout: 3000 }) || '');
        for (const line of out.split(/\r?\n/)) {
          if (!/sink=soundfart_cable\b|source_name=soundfart_micro\b/.test(line)) continue;
          deps.execFileSync('pactl', ['unload-module', line.split('\t')[0]], { timeout: 3000 });
        }
      } catch (e) { log('[linux-cable] unloadSync: ' + (e && e.message), 'warn'); }
    }
    clearMarker();
    return true;
  }

  // Bascule : enabled=true -> source par défaut = monitor du câble ;
  // enabled=false -> restauration si marqueur présent.
  // Sémantique alignée sur autoSetupImpl Windows (changed/stuckCable).
  async function switchMic(enabled) {
    if (!IS_LINUX) return { ok: false, err: 'réservé à Linux' };
    try {
      await pactl(['info']);
      if (!enabled) {
        const did = await restore();
        return { ok: true, changed: did };
      }
      const st = await ensure();
      if (!st.ok) return { ok: false, err: st.error || 'câble Linux indisponible' };
      const srcs = await names('sources');
      if (!srcs.has(MONITOR())) return { ok: false, err: 'monitor du câble absent : ' + MONITOR() };
      const cur = await defaultSource();
      const ours = cur === MIC() || cur === MONITOR();
      const m = readMarker();
      // Coincé sur notre micro sans savoir d'où l'on vient : réparation manuelle.
      if (ours && !(m && realMic(m.source))) {
        return { ok: true, changed: false, device: cur, stuckCable: true };
      }
      const source = ours ? m.source : cur;
      if (!realMic(source)) return { ok: false, err: 'choisis ton vrai micro comme entrée par défaut de Linux' };
      if (!srcs.has(source)) return { ok: false, err: 'micro introuvable : ' + source };
      killGuards();
      writeMarker({ source, owner: myPid() });
      spawnGuard(source); // avant le chargement : un crash au milieu est rattrapé
      try {
        await loadMix(source);
        await setDefaultSource(MIC());
      } catch (e) {
        await restore(); // montage à moitié fait : tout annuler
        throw e;
      }
      startMonitor();
      log('[linux-cable] micro virtuel actif : ' + source + ' + sons -> ' + MIC());
      return { ok: true, changed: cur !== MIC(), device: MIC() };
    } catch (e) {
      return { ok: false, err: pactlErr(e) };
    }
  }

  // Force sans marqueur : la source par défaut est coincée sur le monitor
  // ou le micro virtuel (crash session précédente) — on la rebascule sur
  // la 1re source non câble/non-monitor. Réparation explicite demandée
  // par l'utilisateur, jamais automatique (règle chooseRestoreIds Windows).
  async function forceOffCable() {
    const cur = await defaultSource();
    if (cur !== MONITOR() && cur !== MIC()) return { ok: true, changed: false };
    const srcs = await names('sources');
    const fb = [...srcs].find(realMic);
    if (!fb) return { ok: false, err: 'aucune source micro non-câble trouvée' };
    await setDefaultSource(fb);
    await unloadMix();
    log('[linux-cable] force : source micro débloquée -> ' + fb);
    return { ok: true, changed: true, device: fb };
  }

  // Lecture seule : ce que le serveur audio ET Discord utilisent vraiment.
  // discord = false tant que Discord n'est pas en vocal (aucun flux visible).
  async function diagnose() {
    if (!IS_LINUX) return { ok: false, problems: [], discord: false };
    const problems = [];
    try {
      const list = async (kind) => JSON.parse((await execFileTracked('pactl', ['-f', 'json', 'list', kind],
        { timeout: 5000, env: { ...process.env, LC_ALL: 'C' } })).stdout || '[]');
      const sources = await list('sources');
      const sinks = await list('sinks');
      const modules = String((await pactl(['list', 'short', 'modules'])).stdout || '');
      if (!sinks.some((s) => s.name === SINK_NAME)) problems.push('Le câble SoundFart-Cable n’existe pas.');
      if (!sources.some((s) => s.name === MIC())) problems.push('Le micro virtuel SoundFart-Micro n’existe pas.');
      if (!/module-loopback\t[^\n]*sink=soundfart_cable\b/.test(modules)) problems.push('Ton micro n’est pas relié au câble (micro débranché ?).');
      if ((await defaultSource()) !== MIC()) problems.push('L’entrée par défaut de Linux n’est pas SoundFart-Micro.');

      const isDiscord = (x) => /discord|vesktop|webrtc voiceengine/i.test(
        [x.properties && x.properties['application.name'], x.properties && x.properties['application.process.binary']].join(' '));
      const rec = (await list('source-outputs')).filter(isDiscord);
      const play = (await list('sink-inputs')).filter(isDiscord);
      const nameOf = (all, index) => (all.find((s) => s.index === index) || {}).name;
      if (rec.some((r) => ![MIC(), MONITOR()].includes(nameOf(sources, r.source)))) {
        problems.push('Discord n’écoute pas SoundFart-Micro : mets son périphérique d’entrée sur « Défaut ».');
      }
      if (play.some((p) => nameOf(sinks, p.sink) === SINK_NAME)) {
        problems.push('La sortie de Discord est sur SoundFart-Cable : choisis ton casque.');
      }
      return { ok: true, problems, discord: rec.length > 0 };
    } catch (e) {
      return { ok: false, problems: [pactlErr(e)], discord: false };
    }
  }

  H('linux:diagnose', () => diagnose());
  H('linux:audioStatus', () => status());
  H('linux:ensureCable', () => ensure());
  return { status, ensure, switchMic, restore, restoreSync, forceOffCable, defaultSource, defaultSink, repair, diagnose, hasMarker: () => !!readMarker(), SINK_NAME, SINK_DESC, MONITOR, MIC };
}

module.exports = { createLinuxCable };
if (require.main === module) {
  // Test manuel : node main/linux-cable.js status|ensure
  const fakeExec = (bin, args) => new Promise((res, rej) => {
    require('child_process').execFile(bin, args, { timeout: 8000 },
      (err, stdout, stderr) => err ? rej(Object.assign(new Error((stderr || err.message).trim()), { code: err.code })) : res({ stdout, stderr }));
  });
  const fakeH = () => {};
  const c = createLinuxCable({ log: console.log, execFileTracked: fakeExec, H: fakeH });
  const cmd = process.argv[2] || 'status';
  c[cmd]().then((r) => console.log(JSON.stringify(r, null, 2))).catch((e) => { console.error(e); process.exit(1); });
}
