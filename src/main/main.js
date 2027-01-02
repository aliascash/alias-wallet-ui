// Electron main process — launches aliaswalletd, exposes JSON-RPC bridge
// to the renderer, owns the BrowserWindow.

const { app, BrowserWindow, Menu, ipcMain, dialog, shell, Tray, Notification, nativeImage, screen } = require('electron');
const path = require('path');
const util = require('util');
const fs = require('fs');
const { spawn } = require('child_process');
const axios = require('axios');
const crypto = require('crypto');
const net = require('net');
const os = require('os');
const Store = require('electron-store');
const { repairSeedAccount } = require('./account-repair');

const isDev      = process.argv.includes('--dev');
const forceSetup = process.argv.includes('--first-run');  // dev: force-show wizard
const skipSetup  = process.argv.includes('--skip-wizard'); // dev: skip wizard even if first launch

// ---------- where our own state lives ----------
//
// Electron's userData (window size, zoom, Options, Chromium caches, the
// single-instance lock) goes in the platform's place for app state, apart from
// the wallet data:
//   Windows  %LOCALAPPDATA%\ALIAS             (wallet: %APPDATA%\ALIAS)
//   macOS    Application Support/cash.alias.wallet  (wallet: .../ALIAS)
//   Linux    ~/.config/ALIAS                  (wallet: ~/.alias)
// It used to sit inside the wallet folder as `ui/`, which meant that folder
// existed, with files held open, before the 4.4.x data could be migrated into
// it -- Windows then refused the move. Left to itself Electron would name the
// folder after package.json `name` (alias-wallet-desktop), since it never
// reads the electron-builder productName. On macOS the bundle ID names it,
// because ALIAS there is already the wallet folder.
//
// This has to run before requestSingleInstanceLock() below: the lock writes
// SingletonCookie/Lock/Socket into whatever userData points at when it is
// taken.
let cachedDataDir = null;
function uiStateDir() {
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'ALIAS');
  }
  if (process.platform === 'darwin') return path.join(app.getPath('appData'), 'cash.alias.wallet');
  return path.join(app.getPath('appData'), 'ALIAS');
}
const UI_STATE_DIR = uiStateDir();
// Everything Electron, electron-store and our log write under userData, so we
// can tell an abandoned state folder from one holding something we did not
// create.
const KNOWN_STATE_FILES = new Set([
  'config.json', 'Cache', 'Code Cache', 'Crashpad', 'DawnGraphiteCache',
  'DawnWebGPUCache', 'Dictionaries', 'GPUCache', 'Local Storage',
  'Network Persistent State', 'Session Storage', 'Shared Dictionary',
  'SharedStorage', 'blob_storage', 'Preferences', 'Local State',
  'SingletonCookie', 'SingletonLock', 'SingletonSocket',
  'Trust Tokens', 'Trust Tokens-journal', 'main.log', 'main.log.1',
]);
try {
  fs.mkdirSync(UI_STATE_DIR, { recursive: true });
  app.setPath('userData', UI_STATE_DIR);
} catch (e) {
  console.warn('[startup] could not relocate userData:', e.message);
}
// Where earlier builds kept it: `ui/` inside the wallet folder, and before
// that alias-wallet-desktop. Built by hand, because app.getPath('userData')
// creates the directory as a side effect. Carry the settings over once, so
// window size, zoom and Options survive the upgrade, then clear the old
// folder -- but only when everything in it is ours.
for (const oldDir of [path.join(getDataDir(), 'ui'),
                      path.join(app.getPath('appData'), app.getName())]) {
  try {
    if (!fs.existsSync(oldDir) || oldDir === UI_STATE_DIR) continue;
    const oldConf = path.join(oldDir, 'config.json');
    const newConf = path.join(UI_STATE_DIR, 'config.json');
    if (fs.existsSync(oldConf) && !fs.existsSync(newConf)) fs.copyFileSync(oldConf, newConf);
    if (fs.readdirSync(oldDir).every((f) => KNOWN_STATE_FILES.has(f))) {
      fs.rmSync(oldDir, { recursive: true, force: true });
    }
  } catch (e) {
    // An old 5.1.0 still running holds its files open; the next launch retries.
    console.warn('[startup] could not clear old state folder', oldDir, e.message);
  }
}

// ---------- log file ----------
//
// A packaged build has no console, so a startup that fails before the first
// window leaves nothing to read -- a report of "tray icon, no window" could
// not be diagnosed at all. Mirror console output to <datadir>/ui/main.log.
// Safe to persist: nothing here prints credentials, and ALIAS.conf and the
// daemon's arguments are never logged.
try {
  const logPath = path.join(UI_STATE_DIR, 'main.log');
  // One rotation, so a long-lived install cannot grow it without bound.
  try {
    if (fs.statSync(logPath).size > 2 * 1024 * 1024) fs.renameSync(logPath, logPath + '.1');
  } catch (_) { /* no log yet */ }
  const logStream = fs.createWriteStream(logPath, { flags: 'a' });
  logStream.write(`\n=== ${new Date().toISOString()} ALIAS ${app.getVersion()} starting ===\n`);
  const format = (a) => (a instanceof Error ? (a.stack || a.message)
                       : typeof a === 'string' ? a
                       : util.inspect(a, { depth: 2 }));
  for (const level of ['log', 'warn', 'error']) {
    const passThrough = console[level].bind(console);
    console[level] = (...args) => {
      passThrough(...args);
      // Logging must never be the thing that breaks a launch.
      try {
        logStream.write(`${new Date().toISOString()} [${level}] ${args.map(format).join(' ')}\n`);
      } catch (_) {}
    };
  }
} catch (e) {
  // Best effort only: a read-only data dir must not stop the app.
}

// ---------- single-instance lock ----------
//
// Two wallet processes on the same datadir corrupt wallet.dat. requestSingleInstanceLock
// returns false when another instance already holds the lock; in that case quit
// immediately. When a second copy is launched, the first receives 'second-instance'
// and focuses its main window.
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}
// Global error guards — prevent the app from silently dying on an
// unhandled rejection or uncaught exception. Most often these come from
// renderer RPC calls that fail when the wallet is locked.
process.on('uncaughtException', (e) => {
  console.error('[main] uncaughtException:', e && e.stack || e);
});
process.on('unhandledRejection', (reason) => {
  console.error('[main] unhandledRejection:', reason && reason.stack || reason);
});

app.on('second-instance', (_e, argv) => {
  const win = mainWindow || wizardWindow;
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
  // On Win/Linux, the alias: URI arrives as a CLI arg on the second instance.
  const uri = (argv || []).find((a) => typeof a === 'string' && a.startsWith('alias:'));
  if (uri && typeof dispatchUriToRenderer === 'function') dispatchUriToRenderer(uri);
});

// First-instance launch may also carry the URI in process.argv.
const initialUriArg = process.argv.find((a) => typeof a === 'string' && a.startsWith('alias:'));

// ---------- persistent settings ----------
//
// Saved at <userData>/config.json. Tracks window bounds so the app reopens at
// the user's last size/position. The zoom lives in the Options as Zoom.
const settings = new Store({
  name: 'config',
  defaults: { mainBounds: { width: 1024, height: 472 } },
});

// The daemon's traditional port, but only a preference. Anything on the
// machine can take it first -- VS Code was observed holding it -- and the app
// would then send RPC to that process and get an unexplained 401 while the
// daemon's own log stayed empty. chooseRpcPort() falls back to a free port.
let RPC_PORT = 36657;
const RPC_HOST = '127.0.0.1';
const RPC_USER = 'aliaswallet';
// Regenerated per launch, but adopted from an existing ALIAS.conf when one is
// present -- see writeAliasConf(). A daemon left running from an earlier
// session keeps serving with the password it was started with, so minting a
// fresh one each launch made every RPC call fail with 401 against that
// survivor. The file is written 0600 either way.
let RPC_PASS = crypto.randomBytes(24).toString('hex');

let daemonProc = null;
// No RPC reports when the daemon came up, but we are the ones who start it.
let daemonStartedAt = null;
let mainWindow = null;
let wizardWindow = null;
let splashWindow = null;

// App icon — resolved against the project root in dev, the app.asar in prod.
const APP_ICON = path.join(__dirname, '..', '..', 'build', 'icon.png');

function getDaemonPath() {
  if (isDev) {
    const repoRoot = path.resolve(__dirname, '..', '..', '..');
    const platform = process.platform === 'win32' ? 'windows-x86_64' : 'linux-x86_64';
    const exe = process.platform === 'win32' ? 'aliaswalletd.exe' : 'aliaswalletd';
    return path.join(repoRoot, 'alias-modernized', 'dist', platform, exe);
  }
  const exe = process.platform === 'win32' ? 'ALIASwalletd.exe' : 'ALIASwalletd';
  return path.join(process.resourcesPath, 'daemon', exe);
}

// The installer writes UTF-16 with a BOM. Installers up to 5.1.0 wrote the
// ANSI code page, which decodes to U+FFFD wherever the path has a non-ASCII
// letter; that path does not exist, so ignore it and use the default.
function readDataDirMarker(file) {
  const buf = fs.readFileSync(file);
  const text = (buf[0] === 0xFF && buf[1] === 0xFE)
    ? buf.subarray(2).toString('utf16le')
    : buf.toString('utf8');
  const dir = text.trim();
  return dir.includes('\uFFFD') ? '' : dir;
}

// MUST match the daemon's GetDefaultDataDir() in util.cpp:1051-1081 exactly.
// If these diverge, the daemon syncs into a different folder than the one
// the original v4.4.0 wallet (and any pre-extracted blockchain bootstrap)
// uses, forcing a full Initial Block Download from genesis over Tor — which
// takes days instead of minutes.
// The installer writes the directory it chose into datadir.txt next to the
// executable, because the location depends on whether the user installed for
// all users (shared, %ProgramData%\ALIAS) or only themselves (%APPDATA%\ALIAS).
// Without that file -- dev runs, or a build started by hand -- fall back to
// the per-user default. The daemon is always launched with an explicit
// -datadir, so this is the single source of truth.
function getDataDir() {
  if (cachedDataDir) return cachedDataDir;
  if (!isDev) {
    try {
      const recorded = readDataDirMarker(path.join(path.dirname(process.execPath), 'datadir.txt'));
      if (recorded) {
        cachedDataDir = recorded;
        return cachedDataDir;
      }
    } catch (e) { /* no marker file; use the per-user default below */ }
  }
  if (process.platform === 'win32') cachedDataDir = path.join(os.homedir(), 'AppData', 'Roaming', 'ALIAS');
  else if (process.platform === 'darwin') cachedDataDir = path.join(os.homedir(), 'Library', 'Application Support', 'ALIAS');
  else cachedDataDir = path.join(os.homedir(), '.alias');
  return cachedDataDir;
}

// 4.4.x and earlier 5.1.0 builds named it alias.conf. Writing ALIAS.conf over
// it would keep the old name on Windows and macOS, which ignore case, so
// rename it; a rename that changes only the case works on every OS.
function aliasConfPath(dataDir) {
  const conf = path.join(dataDir, 'ALIAS.conf');
  try {
    const names = fs.readdirSync(dataDir);
    if (names.includes('alias.conf') && !names.includes('ALIAS.conf')) {
      fs.renameSync(path.join(dataDir, 'alias.conf'), conf);
    }
  } catch (e) { /* no data dir yet */ }
  return conf;
}

function writeAliasConf() {
  const dataDir = getDataDir();
  fs.mkdirSync(dataDir, { recursive: true });
  const confPath = aliasConfPath(dataDir);
  // These five are ours and are rewritten every launch. Everything else in
  // the file belongs to the user -- addnode=, staking=, proxy= and so on --
  // and used to be destroyed on every start, so there was no way to pin a
  // peer or change any daemon setting that stuck.
  const MANAGED = ['rpcuser', 'rpcpassword', 'rpcport', 'rpcallowip', 'server'];
  const preserved = [];
  try {
    const existing = fs.readFileSync(confPath, 'utf8');
    // Keep the password a still-running daemon is already authenticating with.
    const m = existing.match(/^rpcpassword=(.+)$/m);
    if (m && m[1].trim()) RPC_PASS = m[1].trim();
    for (const line of existing.split(/\r?\n/)) {
      const key = line.split('=')[0].trim();
      if (!line.trim() || MANAGED.includes(key)) continue;
      preserved.push(line);
    }
  } catch (e) { /* no existing conf; keep the freshly generated password */ }
  const lines = [
    `rpcuser=${RPC_USER}`,
    `rpcpassword=${RPC_PASS}`,
    `rpcport=${RPC_PORT}`,
    `rpcallowip=127.0.0.1`,
    `server=1`,
    ...preserved,
  ].join('\n') + '\n';
  fs.writeFileSync(confPath, lines, { mode: 0o600 });
  return dataDir;
}

// Tor 0.4.7 removed v2 onion services and REFUSES TO START when its
// HiddenServiceDir holds one. An ALIAS install from the 4.4.x era created a
// v2 service, and it survives an upgrade untouched -- so Tor exits at once,
// the daemon restarts it, and the wallet sits with no peers because every
// connection is over onion. Retire the old directory so Tor builds a fresh
// v3 service. Only our inbound address changes; nothing references it.
function retireV2OnionService(dataDir) {
  const onionDir = path.join(dataDir, 'tor', 'onion');
  if (!fs.existsSync(onionDir)) return;
  // A v3 service always has this key; a v2 one never does.
  if (fs.existsSync(path.join(onionDir, 'hs_ed25519_secret_key'))) return;
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const retired = onionDir + '.v2-' + stamp;
    fs.renameSync(onionDir, retired);
    console.warn('[tor] retired a v2 onion service that modern Tor rejects:', retired);
  } catch (e) {
    console.error('[tor] could not retire the v2 onion service:', e.message);
  }
}

function seedTorFiles(daemonPath, dataDir) {
  const torSrcDir = path.join(path.dirname(daemonPath), 'Tor');
  const torDstDir = path.join(dataDir, 'tor');
  fs.mkdirSync(torDstDir, { recursive: true });
  retireV2OnionService(dataDir);
  for (const name of ['geoip', 'geoip6']) {
    const src = path.join(torSrcDir, name);
    const dst = path.join(torDstDir, name);
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      fs.copyFileSync(src, dst);
    }
  }
}

// One-time migration: earlier builds stored everything in `Aliaswallet`
// (and before that, `Alias`). The data directory is now `ALIAS`, chosen to
// match the installed application name. Any wallet that synced under the old
// path lives in the wrong folder. On startup, if the legacy folder exists with the
// real wallet and the canonical folder either doesn't exist or holds only
// stale data, move the legacy folder into place. Older canonical data, if
// any, is renamed to a timestamped backup — nothing is deleted.
function migrateLegacyDataDir() {
  const canonical = getDataDir();
  let legacy;
  if (process.platform === 'win32')      legacy = path.join(os.homedir(), 'AppData', 'Roaming', 'Aliaswallet');
  else if (process.platform === 'darwin')legacy = path.join(os.homedir(), 'Library', 'Application Support', 'Aliaswallet');
  else                                   legacy = path.join(os.homedir(), '.aliaswallet');
  // Windows and default macOS are case-insensitive, so the older "Alias"
  // folder IS the new "ALIAS" one -- only "Aliaswallet" is a distinct
  // directory that needs moving.
  const sameDir = process.platform === 'linux'
    ? legacy === canonical
    : legacy.toLowerCase() === canonical.toLowerCase();
  if (sameDir) return;
  const legacyWallet    = path.join(legacy, 'wallet.dat');
  const canonicalWallet = path.join(canonical, 'wallet.dat');
  if (!fs.existsSync(legacyWallet)) return;  // nothing to migrate
  const legacyMtime    = fs.statSync(legacyWallet).mtimeMs;
  const canonicalMtime = fs.existsSync(canonicalWallet) ? fs.statSync(canonicalWallet).mtimeMs : 0;
  if (canonicalMtime >= legacyMtime) return;  // canonical is already newer; user already migrated
  // Move the CONTENTS across, one entry at a time, instead of renaming the
  // directory. The destination may already exist -- a 5.1.0 that ran before,
  // or an old build that kept its `ui/` state there and still has files open
  // in it, which made Windows refuse a directory rename with EPERM and killed
  // startup. Per-entry moves leave whatever is already there in place.
  fs.mkdirSync(canonical, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  for (const entry of fs.readdirSync(legacy)) {
    const from = path.join(legacy, entry);
    const to   = path.join(canonical, entry);
    // Something already there under the same name is older data, since the
    // wallet.dat check above proved the legacy copy is the newer one. Keep
    // it beside the new one rather than overwriting.
    if (fs.existsSync(to)) fs.renameSync(to, `${to}.bak-${stamp}`);
    fs.renameSync(from, to);
  }
  // Only succeeds once the directory is empty, which is what we want: if
  // anything was left behind, it stays visible rather than being deleted.
  try { fs.rmdirSync(legacy); } catch (_) {}
  console.log('[migrate] moved wallet data', legacy, '->', canonical);
}

function startDaemon() {
  const daemonPath = getDaemonPath();
  if (!fs.existsSync(daemonPath)) {
    console.error(`Daemon binary not found at: ${daemonPath}`);
    return;
  }
  migrateLegacyDataDir();
  const dataDir = writeAliasConf();
  seedTorFiles(daemonPath, dataDir);
  // cwd must be the daemon's dir — net.cpp CreateProcessA("Tor/tor.exe", ...)
  // resolves the Tor binary relative to the *current* working directory.
  //
  // windowsHide:true suppresses the Windows console window that would
  // otherwise pop up when a GUI process spawns a console subprocess
  // (aliaswalletd is a console app, electron.exe is a GUI app).
  //
  // stdio 'inherit' in dev so the developer sees daemon output in the
  // terminal where they ran `npm start`. In packaged builds Electron
  // has no console, so we 'ignore' the pipes to avoid the OS opening
  // one for buffering.
  // Opt-in faster IBD: set ALIAS_DISABLEWALLET=1 (env var) to launch the
  // daemon with -disablewallet. Wallet still loads (RPC works) but per-block
  // scan is skipped. Next normal launch without the var will rescan forward.
  // -rpcthreads: the default 4 can all be waiting on the daemon's main lock
  // during a sync, and the sync icon's calls then queue behind them.
  // -conf names the file outright: daemons before Build80 look only for
  // alias.conf, which on Linux is not ALIAS.conf.
  const daemonArgs = [`-datadir=${dataDir}`, `-conf=${aliasConfPath(dataDir)}`, '-server', '-rpcthreads=8',
    ...optionDaemonArgs(dataDir)];
  if (process.env.ALIAS_DISABLEWALLET === '1') {
    daemonArgs.push('-disablewallet');
    console.log('ALIAS_DISABLEWALLET=1 — launching daemon with -disablewallet');
  }
  daemonStartedAt = Date.now();
  daemonProc = spawn(daemonPath, daemonArgs, {
    cwd: path.dirname(daemonPath),
    stdio: isDev ? 'inherit' : 'ignore',
    windowsHide: true,
  });
  daemonProc.on('exit', (code, signal) => {
    console.log(`aliaswalletd exited code=${code} signal=${signal}`);
    daemonProc = null;
    // Auto-respawn watchdog: if the daemon dies UNEXPECTEDLY (not
    // because we're shutting down the app, not because gracefulStop is
    // in progress), spawn it again after a short backoff. We've seen
    // the daemon die mid-sync without any shutdown log or Windows
    // crash event (possibly Tor child dying, possibly OOM, possibly an
    // unhandled C++ exception). Whatever the cause, the user shouldn't
    // have to manually relaunch to keep sync going.
    if (!app.isQuiting && !shuttingDown) {
      const backoffMs = 3000;
      console.log(`[watchdog] daemon died unexpectedly — respawning in ${backoffMs} ms`);
      // Kill any lingering Tor child (the daemon spawned it via
      // CreateProcessA so it's not parented to us; if the daemon dies
      // Tor stays orphaned and keeps port 9089 bound, which would
      // prevent a fresh daemon from launching its own Tor).
      try {
        spawn('taskkill', ['/F', '/IM', 'tor.exe'], { windowsHide: true, stdio: 'ignore' });
      } catch (_) {}
      setTimeout(() => {
        if (!app.isQuiting && !shuttingDown && !daemonProc) {
          startDaemon();
        }
      }, backoffMs);
    }
  });
  // NB: log tailer is NOT started here. Callers that want the splash
  // to mirror "Loading block index... / Loading wallet... / Core
  // started!" must call tailDaemonLogToSplash() THEMSELVES *after*
  // createSplashWindow() — otherwise the tailer's setInterval body
  // sees splashWindow=null and immediately clears itself.
}

// One-shot poller: every 400 ms read whatever has been appended to
// debug.log since last tick, scan for the InitMessage-equivalent lines,
// forward each to the splash. Stops when the splash window closes.
let logTailTimer = null;
function tailDaemonLogToSplash(logPath) {
  if (logTailTimer) { clearInterval(logTailTimer); logTailTimer = null; }
  let lastSize = 0;
  // If a previous run left a large log behind, start at the current end
  // so we only surface messages from THIS launch.
  try { lastSize = fs.statSync(logPath).size; } catch (_) { lastSize = 0; }
  logTailTimer = setInterval(() => {
    if (!splashWindow || splashWindow.isDestroyed()) {
      clearInterval(logTailTimer); logTailTimer = null; return;
    }
    let curSize;
    try { curSize = fs.statSync(logPath).size; } catch (_) { return; }
    if (curSize <= lastSize) return;
    let chunk = '';
    try {
      const fd = fs.openSync(logPath, 'r');
      const buf = Buffer.alloc(curSize - lastSize);
      fs.readSync(fd, buf, 0, buf.length, lastSize);
      fs.closeSync(fd);
      chunk = buf.toString('utf8');
    } catch (_) { return; }
    lastSize = curSize;
    // Original Qt splash shows the daemon's uiInterface.InitMessage(...)
    // strings via an in-process signal. The daemon runs out-of-process for
    // us, so we tail debug.log. Only the messages with a matching LogPrintf
    // appear here; the InitMessage-only ones (per-block progress, etc.)
    // cannot be surfaced without a daemon patch.
    //
    // Each rewrite below uses the ORIGINAL ALIAS string verbatim — no
    // fabricated text. Sources cited inline.
    const interesting = [
      [/Verifying database integrity/i,  'Verifying database integrity...'],   // init.cpp:668
      // Emitted by the daemon's LoadBlockIndex progress callback (init.cpp).
      // mode 0 = reading the index, 1 = chain trust, 2 = validating. The
      // daemon does not know the total while it is still reading, so this
      // shows the running count rather than done/total.
      [/Init progress: mode=(\d+) count=(\d+)/i, (m) => {
        const n = Number(m[2]).toLocaleString();
        if (m[1] === '0') return `Loading block index... (${n})`;
        if (m[1] === '1') return `Calculating chain trust... (${n})`;
        return `Validating last ${n} blocks...`;
      }],
      [/Loading block index/i,           'Loading block index...'],            // init.cpp:830 LogPrintf
      [/Verifying last (\d+) blocks at level/i, m => 'Validating last ' + m[1] + ' block...'],  // main.cpp Verify + matches init.cpp:847 wording
      [/Loading wallet/i,                'Loading wallet...'],                 // init.cpp:905
      [/Rescanning last (\d+) blocks \(from block (\d+)\)/i, m => 'Rescanning last ' + m[1] + ' blocks (from block ' + m[2] + ')...'],   // daemon's own wording
      // Emitted every 10,000 blocks by the rescan callback (init.cpp). Keep
      // this after the line above: that one fires once, this one replaces it
      // as soon as the scan starts moving, so the splash stops looking stuck.
      [/Rescan progress: (\d+) \/ (\d+) \((\d+) txns\)/i, (m) => {
        const done = Number(m[1]), total = Number(m[2]);
        const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
        return `Rescanning... ${done.toLocaleString()} / ${total.toLocaleString()} (${pct}%, ${Number(m[3]).toLocaleString()} txns)`;
      }],
      [/Done loading/i,                  'Core started!'],                     // init.cpp:1075 InitMessage; debug.log has "Done loading"
    ];
    for (const line of chunk.split(/\r?\n/)) {
      if (!line) continue;
      for (const [re, out] of interesting) {
        const m = line.match(re);
        if (m) { splashStatus(typeof out === 'function' ? out(m) : out); break; }
      }
    }
  }, 400);
}

// Methods the renderer polls speculatively that the daemon rejects for
// known reasons (listanonoutputs is missing from daemons before it was
// added for the Chain Data page; getaccount on stealth
// addresses returns 500). The renderer's qwebchannel shim already
// tolerates a null/empty result. Returning null here keeps Electron's
// ipcMain from logging "Error occurred in handler" on every poll.
const SILENT_RPC_METHODS = new Set(['listanonoutputs', 'getaccount']);

// Pick the RPC port before the daemon is launched. Tries the usual one and
// otherwise lets the OS hand us a free one; the number is written into
// ALIAS.conf, so the daemon and the app always agree.
function chooseRpcPort(preferred) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => {
      const any = net.createServer();
      any.once('error', () => resolve(preferred));
      any.listen(0, RPC_HOST, () => {
        const port = any.address().port;
        any.close(() => resolve(port));
      });
    });
    probe.listen(preferred, RPC_HOST, () => probe.close(() => resolve(preferred)));
  });
}

// A daemon from an earlier session can outlive the app -- the app being
// killed, a crash, or the wizard being closed before the quit path runs. It
// keeps the data directory locked, so the daemon we spawn next exits
// immediately and the UI waits forever on a port nobody serves. Ask the
// survivor to stop, using the credentials and port from the conf IT was
// started with, before we overwrite that conf.
async function stopOrphanedDaemon(dataDir) {
  let port, user, pass;
  try {
    const conf = fs.readFileSync(aliasConfPath(dataDir), 'utf8');
    const mPort = conf.match(/^rpcport=(\d+)$/m);
    const mUser = conf.match(/^rpcuser=(.+)$/m);
    const mPass = conf.match(/^rpcpassword=(.+)$/m);
    if (!mPort || !mPass) return;
    port = Number(mPort[1]);
    user = mUser ? mUser[1].trim() : RPC_USER;
    pass = mPass[1].trim();
  } catch (e) { return; }   // no previous conf: nothing could be running

  const call = (method) => axios.post(`http://${RPC_HOST}:${port}/`,
    { jsonrpc: '1.0', id: Date.now(), method, params: [] },
    { auth: { username: user, password: pass }, proxy: false, timeout: 4000 });

  try { await call('getinfo'); } catch (e) { return; }  // nothing alive there

  console.warn(`[startup] a daemon from a previous session is still running on port ${port}; stopping it`);
  try { await call('stop'); } catch (e) { /* it may drop the connection as it exits */ }

  for (let i = 0; i < 60; i++) {
    await new Promise(r => setTimeout(r, 500));
    try { await call('getinfo'); } catch (e) { 
      console.log('[startup] previous daemon has exited');
      return;
    }
  }
  console.error('[startup] previous daemon did not exit; the new one may fail to start');
}

// Unlocking a large wallet can take minutes: the daemon decrypts every
// stealth and anon key while holding the wallet lock. The usual 30 s cut it
// short, the login loop took that for a wrong passphrase and asked again,
// and every later try failed with "already unlocked" -- an endless loop.
//
// The address and transaction lists wait for the same lock, which a first sync
// can hold. Giving up after 30 s left the list empty, and the abandoned call
// kept one of the daemon's 4 RPC threads.
const SLOW_TIMEOUT_MS = 30 * 60 * 1000;
const SLOW_METHODS = ['walletpassphrase', 'addressbook', 'listtransactionrecords'];

let walletStakingOnly = false;  // see rpc()

async function rpc(method, params = []) {
  const res = await axios.post(`http://${RPC_HOST}:${RPC_PORT}/`, {
    jsonrpc: '1.0',
    id: Date.now(),
    method,
    params,
  }, {
    auth: { username: RPC_USER, password: RPC_PASS },
    // Never route loopback RPC through a proxy. Axios honours HTTP_PROXY and
    // friends by default, and a proxy that drops the Authorization header
    // turns every call into a 401 that never reaches the daemon -- so the
    // daemon logs nothing and the failure looks like a wrong password.
    proxy: false,
    timeout: SLOW_METHODS.includes(method) ? SLOW_TIMEOUT_MS : 30000,
  }).catch((e) => {
    // The daemon answers an error with HTTP 500 and the reason in the body;
    // axios's own message only says "status code 500", which hid every
    // reason from the user, e.g. why a send failed.
    const err = e && e.response && e.response.data && e.response.data.error;
    throw err && err.message ? new Error(err.message) : e;
  });
  if (res.data.error) throw new Error(res.data.error.message);
  // getinfo does not say whether the wallet is unlocked for staking only, so
  // remember it from the last unlock; each walletpassphrase replaces it.
  if (method === 'walletpassphrase') walletStakingOnly = params[2] === true;
  else if (method === 'walletlock') walletStakingOnly = false;
  return res.data.result;
}

ipcMain.handle('alias:rpc', async (_event, method, params) => {
  try {
    return await rpc(method, params);
  } catch (e) {
    // The wizard opens before the daemon is RPC-ready, so an early call can
    // land while it is still starting. Wait briefly and retry once.
    //
    // The wait is deliberately short. It was 5 minutes, which turned a fast
    // error into a silent hang: the user pressed Next in the wizard and
    // nothing happened at all, with no way to tell whether it was working.
    // Better to come back quickly and say what is wrong.
    if (/ECONNREFUSED|ECONNRESET|socket hang up/i.test(String(e && e.message || e))) {
      // Poll in short slices so the wizard's title bar can report that the
      // daemon is still coming up. Loading a bootstrap-sized index takes
      // ~90 s, so the ceiling has to be generous -- but it must never wait
      // in silence, which is what made Next look dead.
      const deadline = Date.now() + 3 * 60 * 1000;
      let ready = false;
      while (!ready && Date.now() < deadline) {
        ready = await waitForRpcReady(5000);
        if (!ready && wizardWindow && !wizardWindow.isDestroyed()) {
          const left = Math.ceil((deadline - Date.now()) / 1000);
          wizardWindow.setTitle(`ALIAS Wallet Setup - starting wallet daemon (${left}s)`);
        }
      }
      if (wizardWindow && !wizardWindow.isDestroyed()) {
        wizardWindow.setTitle('ALIAS Wallet Setup');
      }
      if (ready) {
        try {
          return await rpc(method, params);
        } catch (e2) {
          if (SILENT_RPC_METHODS.has(method)) return null;
          throw e2;
        }
      }
      if (SILENT_RPC_METHODS.has(method)) return null;
      throw new Error(
        'The wallet daemon did not start. Check that no other program is ' +
        'using its port, then restart ALIAS.');
    }
    if (SILENT_RPC_METHODS.has(method)) return null;
    throw e;
  }
});
ipcMain.handle('alias:daemon-status', () => ({
  running: daemonProc !== null,
  pid: daemonProc ? daemonProc.pid : null,
}));
ipcMain.handle('alias:open-external', (_event, url) => shell.openExternal(url));

// ---------- wizard IPC ----------

ipcMain.handle('alias:pick-wallet-dat', async () => {
  const r = await dialog.showOpenDialog(wizardWindow || mainWindow, {
    title: 'Choose wallet.dat to import',
    filters: [{ name: 'Wallet', extensions: ['dat'] }],
    properties: ['openFile'],
  });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('alias:import-wallet-dat', async (_event, srcPath) => {
  if (!srcPath || !fs.existsSync(srcPath)) return false;
  const dst = path.join(getDataDir(), 'wallet.dat');
  // Stop daemon so it releases the BDB lock on wallet.dat.
  if (daemonProc) { daemonProc.kill(); await new Promise(r => setTimeout(r, 1500)); }
  fs.copyFileSync(srcPath, dst);
  startDaemon();
  // Give daemon a few seconds to reopen RPC.
  await waitForRpcReady(15000);
  return true;
});

ipcMain.handle('alias:wizard-complete', async (_event, passphrase) => {
  // Persist a flag so isFirstLaunch knows the wizard has been completed,
  // independent of whether the daemon auto-created wallet.dat.
  settings.set('wizardCompleted', true);
  if (wizardWindow) { wizardWindow.close(); wizardWindow = null; }

  // The wizard's last action was `encryptwallet`, which causes the
  // daemon to write the new wallet.dat then call StartShutdown and EXIT
  // (not restart — original ALIAS's encrypt-and-restart was an in-
  // process Qt action; here the daemon is a separate process). Our
  // child-process exit handler nulled daemonProc. We must re-spawn it
  // explicitly so the wallet UI has something to talk to.
  createSplashWindow();
  // tail BEFORE the daemon starts writing so we don't miss early
  // "Loading block index..." lines.
  tailDaemonLogToSplash(path.join(getDataDir(), 'debug.log'));
  splashStatus('Loading wallet...');

  // CRITICAL RACE: when this IPC arrives, the daemon received
  // encryptwallet and is mid-shutdown (Finalise / Flush / StopNode
  // running) but the process hasn't exited yet — daemonProc is still
  // non-null. A simple `if (!daemonProc) startDaemon()` would skip
  // spawning a fresh daemon, then waitForRpcReady would poll an
  // RPC port that's about to close. Wait for the current process
  // to actually exit (with a 15 s cap in case shutdown hangs) before
  // spawning a fresh one.
  if (daemonProc) {
    splashStatus('Restarting wallet daemon...');
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 15000);
      daemonProc.once('exit', () => { clearTimeout(t); resolve(); });
    });
    // OS needs a beat to release the bound ports (36657, 37347) and
    // wallet.dat file handles before a fresh daemon can bind them.
    await new Promise(r => setTimeout(r, 1500));
  }
  startDaemon();
  // Wait up to 5 min — daemon needs to LoadBlockIndex (~90 s for the
  // bootstrap chain), Verify last 2500 blocks, and load the encrypted
  // wallet before binding RPC.
  await waitForRpcReady(5 * 60 * 1000);

  // Unlock the freshly-encrypted wallet BEFORE opening the main window.
  // Without this, the wallet boots locked and the renderer's first
  // poll catches a half-initialised daemon — sync icon sticks on its
  // HTML default "Checking wallet state with network" and only 4 icons
  // render (encryption padlock stays hidden until poll fires
  // successfully). The user only sees correct state after a manual
  // close + relaunch (which goes through routeStartup's unlock path).
  if (passphrase) {
    try {
      await rpc('walletpassphrase', [passphrase, SESSION_UNLOCK_SECS]);
      await repairWallet();
      // Then locked, as 4.4.1 starts a new wallet after its login dialog.
      await rpc('walletlock', []);
    } catch (e) {
      // Non-fatal — main window can still open. Most likely cause:
      // wallet ended up unencrypted somehow; user can lock/unlock
      // manually from the UI.
      console.warn('[wizard-complete] walletpassphrase failed:', e.message);
    }
  }

  splashStatus('...Start UI...');
  createMainWindow();
  // mainWindow.once('ready-to-show') closes the splash + shows main.
  mainWindow.webContents.once('did-finish-load', () => { startupComplete = true; });
});
ipcMain.handle('alias:wizard-cancel', () => {
  // Match original ALIAS behavior: cancelling the wizard exits the app
  // (spectre.cpp:254 `if (!wizard.exec()) return 0;`). Because we don't
  // mark wizardCompleted, the next launch will re-fire the wizard.
  settings.set('wizardCompleted', false);
  if (wizardWindow) wizardWindow.close();
  app.isQuiting = true;
  app.quit();
});

// ---------- passphrase dialog ----------
//
// `alias:open-passphrase` opens a small modal child of mainWindow. Resolves
// with the user-entered payload, or null on cancel/close. Mirrors the
// original Qt AskPassphraseDialog modes.

let passphrasePending = null;
function openPassphraseDialog(mode) {
  return new Promise((resolve) => {
    if (passphrasePending) { resolve(null); return; }
    passphrasePending = resolve;
    const parent = mainWindow || wizardWindow;
    const passSize = fitSize(620, 280);
    const win = new BrowserWindow({
      // Original askpassphrasedialog.ui geometry was 598×209; bumped to
      // 280 so the new padded layout shows the OK/Cancel buttons fully.
      width: passSize.width, height: passSize.height, useContentSize: true,
      minWidth: Math.min(550, passSize.width), minHeight: Math.min(240, passSize.height),
      // Modal requires a parent on Linux; if none yet (startup unlock), the
      // dialog is a standalone always-on-top window.
      parent: parent || undefined,
      modal: !!parent,
      alwaysOnTop: !parent,
      resizable: false, minimizable: false, maximizable: false,
      title: 'ALIAS',
      icon: APP_ICON,
      autoHideMenuBar: true,
      webPreferences: {
        ...ownSession('alias-passphrase'),
        preload: path.join(__dirname, '..', 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    const url = `file://${path.join(__dirname, '..', 'renderer', 'passphrase', 'index.html').replace(/\\/g, '/')}#${mode}`;
    win.loadURL(url);

    // Height depends on the mode: changepass shows three passphrase rows and
    // needs ~300px where one-row modes fit in 280, and the warning text wraps
    // to different heights per mode too. Measure the laid-out content and fit
    // the window to it instead of guessing a constant that clips the buttons.
    win.webContents.once('did-finish-load', async () => {
      try {
        // Zoom first: it changes the viewport width, so the warning text wraps
        // differently and `needed` would otherwise be measured against the
        // wrong layout.
        win.webContents.setZoomFactor(passSize.scale);
        const needed = await win.webContents.executeJavaScript(
          '(() => { const b = document.getElementById("btn-ok") || document.querySelector("button");' +
          ' if (!b) return 0;' +
          ' const pad = parseFloat(getComputedStyle(document.body).paddingBottom) || 0;' +
          ' return Math.ceil(b.getBoundingClientRect().bottom + pad); })()');
        if (needed > 0 && !win.isDestroyed()) {
          const [w] = win.getContentSize();
          const maxH = Math.round(screen.getPrimaryDisplay().workArea.height * 0.8);
          // `needed` is in page pixels, the frame is in scaled units.
          const h = Math.round(Math.min(Math.max(needed + 12, 240), 700) * passSize.scale);
          win.setContentSize(w, Math.min(h, maxH));
          win.center();
        }
      } catch (e) { /* keep the default size */ }
    });
    win.on('closed', () => { if (passphrasePending) { passphrasePending(null); passphrasePending = null; } });
    attachDevHooks(win);
    win.__resolvePassphrase = (payload) => {
      if (passphrasePending) { passphrasePending(payload); passphrasePending = null; }
      win.close();
    };
  });
}
ipcMain.handle('alias:open-passphrase', (_event, mode) => openPassphraseDialog(mode));
ipcMain.handle('alias:passphrase-result', (event, payload) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win && typeof win.__resolvePassphrase === 'function') win.__resolvePassphrase(payload);
});
ipcMain.handle('alias:quit', () => app.quit());


// Options — persisted in electron-store under `options`. UI-side options (e.g.
// MinimizeToTray, DisplayUnit) live entirely here; daemon-side options
// (paytxfee, reservebalance) also call their corresponding RPC on save.
const DEFAULT_OPTIONS = {
  StartAtStartup:    false,
  DetachDatabases:   false,
  // Amounts are satoshis: the legacy Options page formats any input with
  // class "amount" through unit.format(v, 0), which divides by 1e8, and
  // writes it back through unit.parse, which multiplies. Storing 0.0001 here
  // made the fee field render as 0.00000000.
  Fee:               10000,
  Staking:           true,
  StakingDonation:   '0',
  ReserveBalance:    0,
  MinStakeInterval:  '0',
  MinRingSize:       10,
  MaxRingSize:       10,
  MinimizeOnClose:   false,
  MinimizeToTray:    false,
  Notifications:     ['*'],  // mirrors original OptionsModel default (notify on all tx types)
  ThinMode:          false,
  ThinFullIndex:     false,
  ThinIndexWindow:   4096,
  DisplayUnit:       0,
  DisplayAddresses:  true,
  Language:          'en',
  RowsPerPage:       10,
  VisibleTransactions: [],
};
// Saved options the daemon reads at startup, as 4.4.1's OptionsModel::Init
// passed them (SoftSetArg: a value in ALIAS.conf wins, so skip those keys).
// Fee and reserve are set the same way, exactly and not rounded.
function optionDaemonArgs(dataDir) {
  const stored = settings.get('options') || {};
  let confKeys = new Set();
  try {
    confKeys = new Set(fs.readFileSync(aliasConfPath(dataDir), 'utf8').split(/\r?\n/)
      .map((l) => l.split('=')[0].trim()).filter(Boolean));
  } catch (e) { /* no conf yet */ }
  const coins = (sat) => (Number(sat) / 1e8).toFixed(8);
  const map = [
    ['Staking',          'staking',          (v) => (v ? '1' : '0')],
    ['StakingDonation',  'stakingdonation',  (v) => String(Math.max(0, parseInt(v, 10) || 0))],
    ['MinStakeInterval', 'minstakeinterval', (v) => String(parseInt(v, 10) || 0)],
    ['ThinMode',         'thinmode',         (v) => (v ? '1' : '0')],
    ['ThinFullIndex',    'thinfullindex',    (v) => (v ? '1' : '0')],
    ['ThinIndexWindow',  'thinindexmax',     (v) => String(parseInt(v, 10) || 4096)],
    ['DetachDatabases',  'detachdb',         (v) => (v ? '1' : '0')],
    ['Fee',              'paytxfee',         (v) => coins(Math.max(MIN_TX_FEE, Number(v) || 0))],
    ['ReserveBalance',   'reservebalance',   (v) => coins(Math.max(0, Number(v) || 0))],
  ];
  const args = [];
  for (const [option, arg, value] of map) {
    if (!(option in stored) || confKeys.has(arg)) continue;
    args.push(`-${arg}=${value(stored[option])}`);
  }
  return args;
}
const MIN_TX_FEE = 10000;  // nMinTxFee, satoshis

// "Start ALIAS on system login", as 4.4.1's GUIUtil::SetStartOnSystemStartup:
// a desktop file in the autostart folder on Linux, the login items elsewhere,
// both starting the app minimized with -min.
function autostartFile() {
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'autostart', 'alias.desktop');
}
function getStartOnLogin() {
  if (process.platform !== 'linux') return app.getLoginItemSettings({ args: ['-min'] }).openAtLogin;
  try { return !/^Hidden\s*=\s*true/m.test(fs.readFileSync(autostartFile(), 'utf8')); }
  catch (e) { return false; }
}
function setStartOnLogin(enable) {
  if (process.platform !== 'linux') {
    app.setLoginItemSettings({ openAtLogin: !!enable, args: ['-min'] });
    return;
  }
  const file = autostartFile();
  if (!enable) { fs.rmSync(file, { force: true }); return; }
  // An AppImage runs from a temporary mount; start the image itself.
  const exe = process.env.APPIMAGE || process.execPath;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [
    '[Desktop Entry]', `Version=${app.getVersion()}`, 'Type=Application', 'Name=ALIAS',
    `Exec="${exe}" %u -min`, 'Terminal=false', 'Hidden=false',
    'Categories=Application;Network;', 'MimeType=x-scheme-handler/alias;', '',
  ].join('\n'));
}
const startMinimized = process.argv.includes('-min');

ipcMain.handle('alias:daemon-started-at', () => daemonStartedAt);
ipcMain.handle('alias:unlock-staking-only', () => walletStakingOnly);
ipcMain.handle('alias:get-options', () => {
  const stored = settings.get('options') || {};
  const shown = { Zoom: zoomPercent(), StartAtStartup: getStartOnLogin() };
  // Never saved: show what the daemon runs with, as 4.4.1 read -staking.
  if (!('Staking' in stored)) {
    try {
      const m = fs.readFileSync(aliasConfPath(getDataDir()), 'utf8').match(/^\s*staking\s*=\s*(\S+)/m);
      if (m) shown.Staking = !/^(0|false|no)$/i.test(m[1]);
    } catch (e) { /* no conf: the default applies */ }
  }
  return Object.assign({}, DEFAULT_OPTIONS, stored, shown);
});
ipcMain.handle('alias:set-options', async (_event, changes) => {
  if (!changes || typeof changes !== 'object') return false;
  const current = settings.get('options') || {};
  const next    = Object.assign({}, DEFAULT_OPTIONS, current, changes);
  settings.set('options', next);
  if (Object.prototype.hasOwnProperty.call(changes, 'Zoom')) setZoomPercent(Number(changes.Zoom));
  // Apply at once what 4.4.1 applied at once (OptionsModel::setData); the
  // rest (thin mode, detach) take effect at the next start, as they did.
  const has = (k) => Object.prototype.hasOwnProperty.call(changes, k);
  const live = [];
  if (has('Fee'))              live.push(['settxfee', [Math.max(MIN_TX_FEE, Number(changes.Fee) || 0) / 1e8]]);
  if (has('ReserveBalance'))   live.push(['reservebalance', [true, Math.max(0, Number(changes.ReserveBalance) || 0) / 1e8]]);
  if (has('Staking'))          live.push(['setstakingoption', ['staking', !!changes.Staking]]);
  if (has('StakingDonation'))  live.push(['setstakingoption', ['stakingdonation', Math.max(0, parseInt(changes.StakingDonation, 10) || 0)]]);
  if (has('MinStakeInterval')) live.push(['setstakingoption', ['minstakeinterval', parseInt(changes.MinStakeInterval, 10) || 0]]);
  for (const [method, params] of live) {
    try { await rpc(method, params); }
    catch (e) { console.warn(`[options] ${method} failed:`, e.message); }
  }
  if (has('StartAtStartup')) {
    try { setStartOnLogin(changes.StartAtStartup); }
    catch (e) { console.warn('[options] start on login failed:', e.message); }
  }
  return true;
});

// Translation loader — returns the {source: translation} map for a locale,
// or null if no map exists. Locale codes match src/translations/<locale>.json
// (derived from alias-modernized's alias_<locale>.ts).
ipcMain.handle('alias:load-translation', (_event, locale) => {
  if (!locale || locale === 'en') return null;
  const file = path.join(__dirname, '..', 'translations', `${locale}.json`);
  if (!fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (_) { return null; }
});

// Debug window — mirrors the original ALIAS QDialog "ALIAS - Debug window"
// at 740x480 with Information / Console / Network Traffic tabs.
let debugWindow = null;
ipcMain.handle('alias:open-debug', () => {
  if (debugWindow && !debugWindow.isDestroyed()) { debugWindow.focus(); return; }
  const debugSize = fitSize(740, 480);
  debugWindow = new BrowserWindow({
    width: debugSize.width, height: debugSize.height, useContentSize: true,
    ...minSize(620, 380),
    parent: mainWindow || undefined,
    modal: false,
    title: 'ALIAS - Debug window',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: false,
    },
  });
  debugWindow.setMenu(null);
  debugWindow.loadFile(path.join(__dirname, '..', 'renderer', 'debug', 'index.html'));
  attachDevHooks(debugWindow);
  debugWindow.on('closed', () => { debugWindow = null; });
});

ipcMain.handle('alias:open-debug-log', async () => {
  const logPath = path.join(getDataDir(), 'debug.log');
  if (!fs.existsSync(logPath)) {
    dialog.showErrorBox('No log yet',
      'The daemon has not written ' + logPath + ' yet.');
    return;
  }
  // openPath hands the file to whatever is registered for .log, and a clean
  // Windows has nothing: the user just gets "This file does not have an app
  // associated with it". It reports that as a returned string instead of
  // throwing, so fall back to revealing the file in the file manager, which
  // needs no association.
  const err = await shell.openPath(logPath);
  if (err) shell.showItemInFolder(logPath);
});

// Coin Control. As 4.4.1's static CoinControlDialog::coinControl, the
// selection lives here, outside both windows: the dialog edits it, the Send
// page reads it, and every change reaches the Send page's labels at once.
let coinControlWindow = null;
const coinControl = { selected: [], payAmounts: [] };
function coinControlChanged() {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('alias:coin-control-changed');
}
ipcMain.handle('alias:coin-control-get', () => coinControl);
ipcMain.handle('alias:coin-control-select', (_e, selected) => {
  coinControl.selected = Array.isArray(selected)
    ? selected.map((o) => ({ txid: String(o.txid), vout: Number(o.vout) })) : [];
  coinControlChanged();
});
ipcMain.handle('alias:coin-control-pay', (_e, amounts) => {
  coinControl.payAmounts = Array.isArray(amounts) ? amounts.map((a) => Number(a) || 0) : [];
});
ipcMain.handle('alias:open-coin-control', () => {
  if (coinControlWindow && !coinControlWindow.isDestroyed()) { coinControlWindow.focus(); return; }
  const ccSize = fitSize(1000, 500);
  coinControlWindow = new BrowserWindow({
    width: ccSize.width, height: ccSize.height, useContentSize: true,
    ...minSize(620, 380),
    parent: mainWindow || undefined,
    modal: false,
    title: 'Coin Control',
    icon: APP_ICON,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  coinControlWindow.loadFile(path.join(__dirname, '..', 'renderer', 'coincontrol', 'index.html'));
  coinControlWindow.on('closed', () => { coinControlWindow = null; });
  attachDevHooks(coinControlWindow);
});

// About — non-modal info dialog, 671 wide, as tall as its text.
let aboutWindow = null;
ipcMain.handle('alias:open-about', () => {
  if (aboutWindow && !aboutWindow.isDestroyed()) { aboutWindow.focus(); return; }
  const aboutSize = fitSize(671, 347);
  aboutWindow = new BrowserWindow({
    width: aboutSize.width, height: aboutSize.height, useContentSize: true,
    parent: mainWindow || undefined,
    modal: false,
    resizable: false, minimizable: false, maximizable: false,
    title: 'About ALIAS',
    icon: APP_ICON,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      ...ownSession('alias-about'),
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  zoomToFit(aboutWindow, aboutSize.scale);
  // Fit the window to the text once the version line is in, capped to the
  // screen; the page's own scrollbar is left only for screens too short.
  const win = aboutWindow;
  win.webContents.on('did-finish-load', async () => {
    try {
      const h = await win.webContents.executeJavaScript(
        'window.aboutReady.then(() => document.querySelector(".about").offsetHeight)');
      const maxH = Math.round(screen.getPrimaryDisplay().workArea.height * 0.9);
      if (!win.isDestroyed()) win.setContentSize(aboutSize.width, Math.min(maxH, Math.ceil(h * aboutSize.scale)));
    } catch (_) { /* keep the default size */ }
    if (!win.isDestroyed()) win.show();
  });
  aboutWindow.loadFile(path.join(__dirname, '..', 'renderer', 'about', 'index.html'));
  aboutWindow.on('closed', () => { aboutWindow = null; });
  attachDevHooks(aboutWindow);
});

// Edit Address — modal dialog (457×129) returning {label, address, stealth} or null.
let editAddressPending = null;
ipcMain.handle('alias:open-edit-address', (_event, opts) => {
  opts = opts || {};
  return new Promise((resolve) => {
    if (editAddressPending) { resolve(null); return; }
    editAddressPending = resolve;
    const mode = String(opts.mode || 'new-sending').toLowerCase();
    const qp = new URLSearchParams({
      label:   opts.label   || '',
      address: opts.address || '',
      stealth: opts.stealth ? '1' : '0',
    }).toString();
    const addrSize = fitSize(457, 129);
    const win = new BrowserWindow({
      width: addrSize.width, height: addrSize.height, useContentSize: true,
      parent: mainWindow || undefined,
      modal: true,
      resizable: false, minimizable: false, maximizable: false,
      title: 'Edit Address',
      icon: APP_ICON,
      autoHideMenuBar: true,
      webPreferences: {
        ...ownSession('alias-editaddress'),
        preload: path.join(__dirname, '..', 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    const url = `file://${path.join(__dirname, '..', 'renderer', 'editaddress', 'index.html').replace(/\\/g, '/')}?${qp}#${mode}`;
    zoomToFit(win, addrSize.scale);
    win.loadURL(url);
    win.on('closed', () => { if (editAddressPending) { editAddressPending(null); editAddressPending = null; } });
    attachDevHooks(win);
    win.__resolveEditAddress = (payload) => {
      if (editAddressPending) { editAddressPending(payload); editAddressPending = null; }
      win.close();
    };
  });
});
ipcMain.handle('alias:edit-address-result', (event, payload) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win && typeof win.__resolveEditAddress === 'function') win.__resolveEditAddress(payload);
});

// Backup wallet — file save dialog + dumpwallet RPC.
ipcMain.handle('alias:backup-wallet', async () => {
  const r = await dialog.showSaveDialog(mainWindow || undefined, {
    title: 'Backup Wallet',
    defaultPath: 'wallet.dat',
    filters: [{ name: 'Wallet Data', extensions: ['dat'] }],
  });
  if (r.canceled || !r.filePath) return null;
  try {
    // backupwallet <destination> — Bitcoin-core RPC that copies wallet.dat
    await rpc('backupwallet', [r.filePath]);
    return r.filePath;
  } catch (e) {
    dialog.showErrorBox('Backup Failed', 'There was an error trying to save the wallet data to the new location.');
    return null;
  }
});

// Modal Yes/Cancel confirmation for send. Strings come from the renderer
// (built by the bridge to mirror the original QMessageBox::question text).
ipcMain.handle('alias:confirm-send', async (_event, opts) => {
  opts = opts || {};
  const r = await dialog.showMessageBox(mainWindow || splashWindow || undefined, {
    type: 'question',
    title: opts.title || 'Confirm send coins',
    message: opts.message || 'Are you sure?',
    buttons: ['Yes', 'Cancel'],
    defaultId: 1, // Cancel default — matches the original QMessageBox::Cancel default
    cancelId: 1,
    noLink: true,
  });
  return r.response === 0;
});

// ---------- windows ----------

function attachDevHooks(win) {
  if (!isDev) return;
  win.webContents.on('console-message', (_e, level, message, line, sourceId) => {
    const lvl = ['LOG','INFO','WARN','ERROR'][level] || 'LOG';
    console.log(`[renderer ${lvl}] ${message}  (${sourceId}:${line})`);
  });
  win.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.error(`[renderer load fail] ${code} ${desc} ${url}`);
  });
}

function attachScreenshotHook(win) {
  const ssIdx = process.argv.indexOf('--screenshot');
  const outPath = (ssIdx !== -1 && process.argv[ssIdx + 1]) ? process.argv[ssIdx + 1] : null;
  // Optional --hash <tab> navigates to #<tab> (e.g. send / receive / transactions).
  const hIdx = process.argv.indexOf('--hash');
  const hash = (hIdx !== -1 && process.argv[hIdx + 1]) ? process.argv[hIdx + 1] : null;
  // Optional --exec-js <jsFile> runs a JS file in the renderer.
  const xIdx = process.argv.indexOf('--exec-js');
  const xFile = (xIdx !== -1 && process.argv[xIdx + 1]) ? process.argv[xIdx + 1] : null;
  // Optional --settle <ms> overrides the default settle delay before
  // capture/quit. Either --screenshot or --exec-js must be present for the
  // hook to run at all.
  const sIdx = process.argv.indexOf('--settle');
  const settleMs = (sIdx !== -1 && process.argv[sIdx + 1]) ? parseInt(process.argv[sIdx + 1], 10) : 10000;
  if (!outPath && !xFile) return;

  win.webContents.once('did-finish-load', () => {
    setTimeout(async () => {
      try {
        if (hash) {
          await win.webContents.executeJavaScript(
            `$("#navitems a[href='#${hash}']").trigger('click'); void 0;`
          );
          await new Promise(r => setTimeout(r, 1500));
        }
        if (xFile && fs.existsSync(xFile)) {
          const code = fs.readFileSync(xFile, 'utf8');
          const r = await win.webContents.executeJavaScript(code);
          console.log('[exec-js result]', JSON.stringify(r));
          await new Promise(r => setTimeout(r, 3000));
        }
        if (outPath) {
          // If exec-js opened a modal child window (passphrase dialog,
          // wizard, etc.), capture that one instead of the main.
          const all = BrowserWindow.getAllWindows();
          const target = all.find((w) => w !== win && /\/(passphrase|wizard|about|editaddress|coincontrol)\//.test(w.webContents.getURL()))
                      || win;
          const img = await target.webContents.capturePage();
          const buf = img.toPNG();
          if (!buf || buf.length === 0) {
            console.error('[screenshot] capturePage returned empty buffer');
          } else {
            fs.writeFileSync(outPath, buf);
            console.log(`[screenshot] wrote ${outPath} (${buf.length} bytes)`);
          }
        }
      } catch (e) { console.error('[screenshot/exec-js] failed', e); }
      app.quit();
    }, settleMs);
  });
}

// Splash — borderless 600×686 dark window with the ALIAS Stacked Reverse
// logo, shown during daemon startup. Closed once the main window or wizard
// has finished loading.
function createSplashWindow() {
  // Same DIP-vs-physical trap as the main window: 600x686 is 900x1029 physical
  // at 150% scaling, nearly the full height of a 1080p screen. Shrink the
  // window and zoom the page by the same factor so the fixed 600x686 layout
  // still fills it exactly.
  const splashSize = fitSize(600, 686);
  splashWindow = new BrowserWindow({
    width: splashSize.width, height: splashSize.height,
    useContentSize: true,
    frame: false,
    resizable: false, minimizable: false, maximizable: false,
    movable: false,
    alwaysOnTop: false,  // user must be able to focus other windows during long rescan
    transparent: false,
    title: 'ALIAS',
    icon: APP_ICON,
    backgroundColor: '#282829',
    webPreferences: {
      ...ownSession('alias-splash'),
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  fitToWorkArea(splashWindow);
  zoomToFit(splashWindow, splashSize.scale);
  splashWindow.loadFile(path.join(__dirname, '..', 'renderer', 'splash', 'index.html'));
  splashWindow.on('closed', () => { splashWindow = null; });
  // The splash renderer registers its IPC listener inside the IIFE that
  // runs on script load — typically ~50 ms after createSplashWindow().
  // Any splashStatus() call we make in that window is silently dropped
  // because Electron's ipcRenderer doesn't buffer. Replay the latest
  // buffered text once the renderer is ready so the first message
  // actually lands.
  splashWindow.webContents.once('did-finish-load', () => {
    if (lastSplashStatusText && splashWindow && !splashWindow.isDestroyed()) {
      splashWindow.webContents.send('alias:splash-status', lastSplashStatusText);
    }
  });
}

// Latest splash status text — buffered so we can replay it as soon as
// the splash renderer is loaded (see createSplashWindow above).
let lastSplashStatusText = '';
function splashStatus(text) {
  const t = String(text || '');
  lastSplashStatusText = t;
  if (splashWindow && !splashWindow.isDestroyed()) {
    splashWindow.webContents.send('alias:splash-status', t);
  }
}

function closeSplash() {
  if (splashWindow && !splashWindow.isDestroyed()) {
    try { splashWindow.close(); } catch (_) {}
  }
  splashWindow = null;
}

function createWizardWindow() {
  // Match the original Qt QWizard ModernStyle proportions: a header band
  // at top (logo + title + subtitle), body below, button footer. Default
  // Qt size is roughly 575×460; we go a bit taller (490) so the 24-word
  // verify grid fits without scrolling.
  const wizSize = fitSize(575, 490);
  wizardWindow = new BrowserWindow({
    width: wizSize.width,
    height: wizSize.height,
    useContentSize: true,
    title: 'ALIAS Wallet Setup',
    icon: APP_ICON,
    resizable: false,
    minimizable: false,
    maximizable: false,
    autoHideMenuBar: true,
    webPreferences: {
      ...ownSession('alias-wizard'),
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  // Setup is now in progress. Record it before the wizard is even shown:
  // the daemon is already running and will have created an empty wallet.dat,
  // so if this flag stayed unset an interrupted wizard would look like a
  // finished install to isFirstLaunch()'s grandfather rule, and the user
  // would get the unlock dialog instead of the wizard on the next launch.
  settings.set('wizardCompleted', false);

  zoomToFit(wizardWindow, wizSize.scale);
  wizardWindow.loadFile(path.join(__dirname, '..', 'renderer', 'wizard', 'index.html'));
  wizardWindow.on('closed', () => {
    wizardWindow = null;
    // Closing with the window's X used to do nothing at all: the app stayed
    // alive with only a tray icon and the daemon running, so the next launch
    // hit the single-instance lock, quit immediately, and looked like it had
    // failed to start. Treat X exactly like the Cancel button.
    if (app.isQuiting || settings.get('wizardCompleted') === true) return;
    app.isQuiting = true;
    app.quit();
  });
  attachDevHooks(wizardWindow);
  attachScreenshotHook(wizardWindow);
}

// Electron measures windows in scaled units, so at 150% display scaling a
// 1280x720 window covers 1920x1080 physical -- the whole of a 1080p screen.
// Shrink anything that would claim more than `fraction` of the work area and
// report the factor, so fixed-layout pages can zoom to match.
//
// Deliberately NOT cancelling the display scale here. Rendering 1:1 (the
// equivalent of Qt's QT_AUTO_SCREEN_SCALE_FACTOR=0) does match v4.4.0 pixel
// for pixel, but someone who set Windows to 150% did so to get larger text,
// and undoing it made the wizard unreadable. A user who wants it smaller has
// the zoom controls in the Settings menu.
function fitSize(width, height, fraction = 0.8) {
  const area = screen.getPrimaryDisplay().workArea;
  const scale = Math.min(1,
                         (area.width * fraction) / width,
                         (area.height * fraction) / height);
  return { width: Math.round(width * scale), height: Math.round(height * scale), scale };
}

// A resizable window needs a floor, or it can be dragged down to a few pixels
// and look broken. Clamped to the work area because the floor is in scaled
// units: 640x400 is 1280x800 physical at 200%, which does not fit a 1366x768
// laptop, and Electron would then force the window larger than the screen.
function minSize(width, height) {
  const area = screen.getPrimaryDisplay().workArea;
  return { minWidth:  Math.min(width,  area.width),
           minHeight: Math.min(height, area.height) };
}

// Chromium keeps the zoom level per origin *per session*, and every window
// here is file:// -- one origin. So setZoomFactor() on any one window silently
// moved all the others, and whichever was touched last won: opening the wizard
// shrank the main window with it, focusing the main window pushed the wizard
// back. The factor was applied correctly every time, it just never stayed,
// which is what "the scaling compensation doesn't work" looks like.
//
// Giving each fixed-size dialog its own in-memory session keeps its zoom to
// itself. None of them store anything, so there is nothing to lose by it. The
// resizable windows (main, debug, coin control) reflow instead of zooming and
// stay on the default session.
function ownSession(name) {
  return { partition: name };
}

// Without this the frame shrinks but the content keeps its old pixel size and
// is simply cropped. Reflowing pages (main UI, debug, coin control) adapt on
// their own and do not need it.
function zoomToFit(win, scale) {
  win.webContents.on('did-finish-load', () => {
    if (!win.isDestroyed()) win.webContents.setZoomFactor(scale);
  });
}

// Users found the page 20% too large, so the old 80% is the new 100%.
// The Options page and the zoom keys work in percent of this base.
const ZOOM_BASE = 0.8;

function clampZoomPercent(p) {
  return Math.min(150, Math.max(80, Math.round(p / 10) * 10));
}

function zoomPercent() {
  const saved = Number((settings.get('options') || {}).Zoom);
  if (saved > 0) return clampZoomPercent(saved);
  // 5.1.0 saved a custom zoom as a raw factor under mainZoom; carry it over.
  const old = settings.get('mainZoom');
  return old > 0 ? clampZoomPercent(old / ZOOM_BASE * 100) : 100;
}

function mainZoom() {
  return ZOOM_BASE * zoomPercent() / 100;
}

function setZoomPercent(p) {
  const options = Object.assign({}, settings.get('options'), { Zoom: clampZoomPercent(p) });
  settings.set('options', options);
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.setZoomFactor(mainZoom());
}

// Windows display scaling shrinks the work area measured in scaled units: a
// 1080p screen at 150% leaves 1280x720, and at 175% only 1097x617. A window
// restored from a saved size can therefore be larger than the whole screen --
// it hangs off the bottom and the lower edge (buttons, status bar) is
// unreachable. Called after creation because only then are the frame
// dimensions known, and getBounds() is the outer rect.
//
// Position is clamped as well as size, and that is the common case: a window
// small enough to fit can still sit half off the right or bottom edge, after
// the screen it was saved on got smaller or the scaling went up. Comparing
// all four values rather than returning early on size keeps that from being
// missed, and keeps setBounds out of the usual launch where nothing moves.
function fitToWorkArea(win) {
  const area = screen.getDisplayMatching(win.getBounds()).workArea;
  const b = win.getBounds();
  const width  = Math.min(b.width,  area.width);
  const height = Math.min(b.height, area.height);
  const x = Math.max(area.x, Math.min(b.x, area.x + area.width  - width));
  const y = Math.max(area.y, Math.min(b.y, area.y + area.height - height));
  if (width === b.width && height === b.height && x === b.x && y === b.y) return;
  win.setBounds({ width, height, x, y });
}

// The size we restore is the content size (the window is built with
// useContentSize), but x/y in the BrowserWindow options are the OUTER window
// position -- useContentSize does not apply to them. Saving getContentBounds()
// whole mixed the two: its y is lower than the window's by the title bar, so
// each close/reopen pushed the window down by that much, ~31px a launch on
// Windows, until it walked off the bottom of the screen.
function saveMainBounds() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const outer = mainWindow.getBounds();
  const content = mainWindow.getContentBounds();
  settings.set('mainBounds', { x: outer.x, y: outer.y,
                               width: content.width, height: content.height });
}

// The smallest window that still shows the default layout whole. 1024 is
// exactly MENU_PIN_MIN_WIDTH in framework.js: one pixel less and the sidebar
// collapses to its icon rail, and below 814 the columns stack. Keep this
// value and that one in step.
//
// 472 is the height of the overview at the 80% base zoom: 590 CSS px, with
// its last row about 12px above the bottom. A taller window left a grey band
// under the panels. It is a multiple of 4 so the page height is a whole CSS
// pixel; at 470 (587.5) the rounding showed an empty scrollbar. Options is
// the one page that scrolls at any size.
const DEFAULT_BOUNDS = { width: 1024, height: 472 };
// The default before the 80% zoom base. A window still at exactly this size
// was never resized, so it moves to the new default.
const OLD_DEFAULT_HEIGHT = 624;

function createMainWindow() {
  let saved = settings.get('mainBounds') || { ...DEFAULT_BOUNDS };
  if (saved.width === DEFAULT_BOUNDS.width && saved.height === OLD_DEFAULT_HEIGHT) {
    saved = { ...saved, height: DEFAULT_BOUNDS.height };
  }
  // Validate saved bounds against current displays — a window restored from
  // a different monitor layout can end up off-screen, looking like the app
  // failed to launch. Drop x/y if the rect doesn't overlap any display.
  const onScreen = screen.getAllDisplays().some((d) => {
    const r = d.workArea;
    return Number.isFinite(saved.x) && Number.isFinite(saved.y)
        && saved.x + 60 < r.x + r.width
        && saved.x + saved.width  - 60 > r.x
        && saved.y + 20 < r.y + r.height
        && saved.y + 20 > r.y;
  });
  if (!onScreen) saved = { width: saved.width || DEFAULT_BOUNDS.width,
                           height: saved.height || DEFAULT_BOUNDS.height };

  // Keep the default inside the work area. Clamp each side on its own
  // rather than scaling both: the layout steps down by width, so giving up
  // width that the screen actually has would cost the pinned sidebar.
  // Only when the user has never moved or resized the window: a size they
  // chose themselves is theirs to keep. (settings has a `defaults` entry for
  // mainBounds, so get() always returns a value and the stored default is
  // indistinguishable from a first run -- which is what we want here.)
  const untouched = saved.width === DEFAULT_BOUNDS.width
                 && saved.height === DEFAULT_BOUNDS.height
                 && !Number.isFinite(saved.x) && !Number.isFinite(saved.y);
  if (untouched) {
    const area = screen.getPrimaryDisplay().workArea;
    saved = { width:  Math.min(DEFAULT_BOUNDS.width,  area.width),
              height: Math.min(DEFAULT_BOUNDS.height, area.height) };
  }
  mainWindow = new BrowserWindow({
    width:  saved.width,
    height: saved.height,
    ...minSize(640, 400),
    x:      Number.isFinite(saved.x) ? saved.x : undefined,
    y:      Number.isFinite(saved.y) ? saved.y : undefined,
    useContentSize: true,
    // Title format mirrors original SpectreGUI ctor:
    //   setWindowTitle(tr("ALIAS") + " - " + tr("Client") + " - " + CLIENT_PLAIN_VERSION)
    title: `ALIAS - Client - v${app.getVersion()}.0`,
    icon: APP_ICON,
    show: false,  // shown explicitly after did-finish-load to avoid white flash
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  fitToWorkArea(mainWindow);
  const applyMainZoom = () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.setZoomFactor(mainZoom());
  };
  mainWindow.webContents.on('did-finish-load', applyMainZoom);
  mainWindow.on('focus', applyMainZoom);
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  // Keep our window title — Electron otherwise replaces it with the page's
  // <title> on load. Matches original SpectreGUI::setWindowTitle().
  mainWindow.on('page-title-updated', (e) => { e.preventDefault(); });
  // ready-to-show fires on the first paint — well before did-finish-load
  // (which waits for every CSS/JS/image to settle). Close the splash here
  // so the main window doesn't appear underneath the alwaysOnTop splash
  // for the seconds it takes the renderer to finish loading.
  mainWindow.once('ready-to-show', () => {
    closeSplash();
    mainWindow.show();
    mainWindow.focus();
    showSeedBackupWarning();
  });

  // Mirror SpectreGUI::changeEvent — minimize-to-tray when option is enabled.
  // QT version hid the window on WindowStateChange + isMinimized + option flag.
  mainWindow.on('minimize', (e) => {
    const opts = settings.get('options') || {};
    if (opts.MinimizeToTray && process.platform !== 'darwin') {
      e.preventDefault();
      mainWindow.hide();
    }
  });

  // Mirror SpectreGUI::closeEvent — if neither minimize-to-tray nor
  // minimize-on-close is set, the X button quits. Otherwise X just hides
  // (the tray icon is the way back).
  mainWindow.on('close', (e) => {
    saveMainBounds();
    const opts = settings.get('options') || {};
    const wantsHide = process.platform !== 'darwin'
                   && (opts.MinimizeToTray || opts.MinimizeOnClose)
                   && !app.isQuiting;
    if (wantsHide) {
      e.preventDefault();
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
      return;
    }
    // Full quit. The X-click path used to rely on window-all-closed to
    // chain into gracefulStopDaemon + app.quit, but any lingering hidden
    // BrowserWindow (debug/about/splash still in the middle of close) holds
    // window-all-closed from firing, leaving the tray icon and daemon
    // alive indefinitely. Trigger app.quit directly so before-quit destroys
    // the tray and gracefulStopDaemon kills aliaswalletd + tor.
    if (!app.isQuiting) {
      app.isQuiting = true;
      setImmediate(() => app.quit());
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
  attachDevHooks(mainWindow);
  attachScreenshotHook(mainWindow);
}

// ---------- first-launch routing ----------

async function waitForRpcReady(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { await rpc('getinfo', []); return true; } catch (_) {}
    await new Promise(r => setTimeout(r, 500));
  }
  return false;
}

// Detect first launch BEFORE starting the daemon — the daemon auto-creates
// a default master + account within seconds of first start, so any
// extkey-list-based check is racy and would always look "non-empty".
function isFirstLaunch() {
  if (skipSetup)  return false;
  if (forceSetup) return true;
  // Three-state check:
  //   - wizardCompleted=true  → never re-fire (user finished setup)
  //   - wizardCompleted=false → re-fire (user cancelled mid-wizard)
  //   - flag absent + wallet.dat exists → existing install pre-flag;
  //                                       grandfather as completed.
  //   - flag absent + no wallet.dat    → genuine first launch.
  const flag = settings.get('wizardCompleted');
  if (flag === true)  return false;
  if (flag === false) return true;
  const walletPath = path.join(getDataDir(), 'wallet.dat');
  if (fs.existsSync(walletPath)) {
    // Existing wallet from a build that predated this flag — auto-mark.
    settings.set('wizardCompleted', true);
    return false;
  }
  return true;
}

// Session unlock: the daemon relocks the wallet when this runs out, which
// stops staking. 24h did exactly that to wallets left staking overnight, so
// it is ~3 years: unlocked until the user locks it or closes the app.
const SESSION_UNLOCK_SECS = 99999999;

// Open the passphrase dialog and return what the user typed WITHOUT
// attempting the unlock RPC. Used in routeStartup so the unlock dialog
// can appear before the daemon is ready — the actual walletpassphrase
// call happens later, with a splash showing daemon-load progress.
async function collectPassphraseAtLogin() {
  const r = await openPassphraseDialog('unlocklogin');
  if (!r || !r.passphrase) return null;
  return { passphrase: r.passphrase, stakingOnly: !!r.stakingOnly };
}

// Started from login with -min: open minimized, as 4.4.1 did.
function showMainAtStartup() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (startMinimized) { mainWindow.showInactive(); mainWindow.minimize(); return; }
  mainWindow.show();
  mainWindow.focus();
}

let seedBackupWarning = false;  // shown once the main window is up
async function repairWallet() {
  try { if (await repairSeedAccount(rpc)) seedBackupWarning = true; }
  catch (e) { console.warn('[repair] seed account:', e.message); }
}

function showSeedBackupWarning() {
  if (!seedBackupWarning || !mainWindow || mainWindow.isDestroyed()) return;
  seedBackupWarning = false;
  dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: 'ALIAS',
    message: 'Back up your wallet file',
    detail: 'ALIAS now shows new public and private addresses. The old ones '
      + 'are hidden but still work, and your balance is unchanged.\n\n'
      + 'Your 24 seed words do not restore the coins on the old addresses. '
      + 'Only the wallet file and its password do.\n\n'
      + 'Close ALIAS and copy this file to a safe place:\n'
      + path.join(getDataDir(), 'wallet.dat'),
    buttons: ['OK'],
    noLink: true,
  });
}

async function routeStartup() {
  // Before isFirstLaunch(), not after. isFirstLaunch() decides by looking for
  // wallet.dat in the CURRENT data dir, and an upgrade from 4.4.x has it in
  // the old one until this runs -- so the check saw nothing, called it a first
  // launch and opened the wizard, and the daemon's own startDaemon() migration
  // landed too late to change that. The user then created a second wallet over
  // their real one and reported their balance gone. Idempotent: it returns
  // immediately once the legacy wallet.dat is no longer there.
  // A rename can fail for reasons that have nothing to do with the wallet --
  // the folder open in Explorer, antivirus holding a file, the two paths on
  // different volumes. Report it and carry on with the old location rather
  // than leaving the user with no window at all.
  try {
    migrateLegacyDataDir();
  } catch (e) {
    console.error('[migrate] failed:', e && e.stack || e);
    dialog.showErrorBox('ALIAS could not move your wallet data',
      'Your wallet is still in the old folder and has not been changed.\n\n'
      + String((e && e.message) || e));
  }

  const firstLaunch = isFirstLaunch();

  // Flow:
  //   First launch      : wizard directly, NO splash. Daemon starts in
  //                       the background. Fresh data dir = fast startup,
  //                       so no progress UI is needed before the wizard.
  //   Encrypted wallet  : unlock dialog → splash → main window.
  //   Unencrypted       : splash → main window.

  if (firstLaunch) {
    console.log('[setup] no wallet.dat — opening Setup Wizard.');
    startDaemon();
    // The daemon must be FULLY RPC-ready (not just port-bound) before the
    // wizard's wallet pages run, otherwise `mnemonic` and `extkey import`
    // hit ECONNREFUSED or 500. Loading a bootstrap-sized index takes ~90 s,
    // hence the 5 min ceiling.
    //
    // Show the wizard straight away. Its first page only asks how the user
    // wants to create keys, which needs no daemon, and awaiting RPC here left
    // them staring at a tray icon for minutes. The pages that DO need RPC are
    // covered by the retry in the alias:rpc handler, and the block index is
    // shown on the splash after the wizard finishes (alias:wizard-complete).
    createWizardWindow();
    createTray();
    waitForRpcReady(5 * 60 * 1000).then((ready) => {
      if (!ready) console.error('Daemon RPC did not come up in 5 minutes on first launch.');
    });
    startupComplete = true;
    return;
  }

  // Returning user. UX requirement:
  //   unlock dialog FIRST (no waiting screen)
  //   → splash (showing daemon's "Loading block index..." progression)
  //   → main window
  //
  // The previous design awaited waitForRpcReady BEFORE showing any UI,
  // which meant ~90 seconds of staring at the tray icon while the
  // bootstrap-installed chain was loaded.
  //
  // The new design:
  //   1. Start daemon in the background (no await).
  //   2. Pop the unlock dialog IMMEDIATELY and collect the passphrase
  //      WITHOUT calling walletpassphrase yet (daemon isn't ready).
  //   3. When the user submits, show the splash with the daemon's
  //      live log tail. waitForRpcReady runs here, with progress UI.
  //   4. Send walletpassphrase with the collected passphrase. If the
  //      wallet is unencrypted (edge case — our wizard always
  //      encrypts), the RPC errors with "running with an unencrypted
  //      wallet" which we treat as success.
  //   5. createMainWindow → splash closes on ready-to-show.
  //
  // On wrong passphrase, the dialog re-prompts WITHOUT re-running
  // waitForRpcReady — the daemon stays up across retries.
  startDaemon();
  createTray();

  let daemonReady = false;
  let collected;
  while (true) {
    // 1. Collect passphrase — no daemon needed.
    collected = await collectPassphraseAtLogin();
    if (!collected) {
      console.log('[startup] unlock cancelled — quitting.');
      app.quit(); return;
    }

    // 2. Show splash + wait for daemon (first iteration only).
    if (!daemonReady) {
      createSplashWindow();
      // Forward daemon's "Loading block index... / Verifying last N
      // blocks... / Loading wallet... / Core started!" lines from
      // debug.log to the splash status text. MUST run after
      // createSplashWindow — the tailer self-cancels if splashWindow
      // is null when its first tick fires.
      tailDaemonLogToSplash(path.join(getDataDir(), 'debug.log'));
      splashStatus('Loading wallet...');
      const ready = await waitForRpcReady(30 * 60 * 1000);
      if (!ready) {
        console.error('Daemon RPC never came up after 30 minutes.');
        splashStatus('Daemon failed to start');
        createMainWindow();
        return;
      }
      daemonReady = true;
    }

    // 3. Try to unlock.
    try {
      const params = [collected.passphrase, SESSION_UNLOCK_SECS];
      if (collected.stakingOnly) params.push(true);
      splashStatus('Unlocking wallet...');
      await rpc('walletpassphrase', params);
      break;  // unlock success
    } catch (e) {
      const msg = String((e && e.message) || e);
      // Not encrypted, or an earlier attempt finished unlocking it.
      if (/unencrypted|already unlocked/i.test(msg)) break;
      console.error('[startup] unlock failed:', msg);
      // Close the splash so the next unlock dialog isn't hidden behind it.
      closeSplash();
      // Only a wrong passphrase is the user's to fix. Anything else (the
      // daemon restarting, a timeout) is reported as it is, and the daemon
      // is waited for again before the next try.
      if (/incorrect/i.test(msg)) {
        dialog.showErrorBox('Wallet unlock failed',
          'The passphrase entered for the wallet decryption was incorrect.');
      } else {
        dialog.showErrorBox('Wallet unlock failed', msg);
        daemonReady = false;
      }
    }
  }

  await repairWallet();

  // 4.4.1 unlocks at login only to load the balance and locks again unless
  // "staking only" is ticked (spectre.cpp:340, UnlockContext relock).
  if (!collected.stakingOnly) {
    try { await rpc('walletlock', []); }
    catch (e) { console.warn('[startup] walletlock failed:', e.message); }
  }

  // 4. Final message before window.loadIndex() — spectre.cpp:350
  splashStatus('...Start UI...');
  createMainWindow();
  // Close splash once main window has finished loading. Fallback: force-show
  // after 12s in case did-finish-load never fires (renderer hang) — splash
  // dismissed + main window shown so the user sees SOMETHING.
  const splashCloseTimeout = setTimeout(() => {
    console.warn('[startup] did-finish-load timeout — forcing main window show');
    closeSplash();
    showMainAtStartup();
  }, 12000);
  mainWindow.webContents.once('did-finish-load', () => {
    clearTimeout(splashCloseTimeout);
    closeSplash();
    showMainAtStartup();
    if (initialUriArg) dispatchUriToRenderer(initialUriArg);
    startupComplete = true;
  });
  mainWindow.webContents.once('did-fail-load', (_e, code, desc) => {
    console.error('[startup] did-fail-load', code, desc);
    clearTimeout(splashCloseTimeout);
    closeSplash();
    if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.show(); mainWindow.focus(); }
    startupComplete = true;
  });
}

// System tray icon — matches original SpectreGUI::createTrayIcon. Click to
// toggle main-window show/hide; context menu mirrors original ordering
// (toggle, Options, RPC Console, Quit). Stored at module scope so it isn't
// GC'd and so we can hide it on quit.
let trayIcon = null;
function createTray() {
  if (trayIcon) return;
  try {
    const img = nativeImage.createFromPath(APP_ICON);
    trayIcon = new Tray(img.isEmpty() ? nativeImage.createEmpty() : img);
  } catch (_) { trayIcon = new Tray(nativeImage.createEmpty()); }
  trayIcon.setToolTip('ALIAS');
  const buildMenu = () => Menu.buildFromTemplate([
    { label: mainWindow && mainWindow.isVisible() ? 'Hide ALIAS' : 'Show ALIAS',
      click: () => { if (!mainWindow) return; if (mainWindow.isVisible()) mainWindow.hide(); else { mainWindow.show(); mainWindow.focus(); } } },
    { type: 'separator' },
    { label: '&Options...', click: () => { if (mainWindow) { mainWindow.show(); mainWindow.focus(); mainWindow.webContents.executeJavaScript(`$('#navitems a[href="#options"]').click();`).catch(() => {}); } } },
    { label: '&Debug window', click: () => ipcMain.emit('alias:open-debug') /* falls through handle */ },
    { type: 'separator' },
    { label: 'E&xit', click: () => app.quit() },
  ]);
  trayIcon.setContextMenu(buildMenu());
  trayIcon.on('click', () => {
    if (!mainWindow) return;
    if (mainWindow.isVisible()) mainWindow.hide(); else { mainWindow.show(); mainWindow.focus(); }
    trayIcon.setContextMenu(buildMenu());
  });
}

// Notify user of incoming transactions. The renderer detects new tx via
// the poll loop and forwards via this IPC, which fires a native OS
// notification through Electron's built-in Notification API (replaces the
// original Notificator).
ipcMain.handle('alias:notify', (_event, title, body) => {
  if (!Notification.isSupported()) return;
  try {
    new Notification({ title: String(title || 'ALIAS'), body: String(body || ''), silent: false }).show();
  } catch (_) {}
});

// Native modal info dialog with the app's own titlebar. The renderer's
// window.alert() shows the package name instead of our productName, which
// looks broken — call this from the renderer instead for any user-facing
// alert/info messages.
ipcMain.handle('alias:show-alert', async (_event, title, message) => {
  const parent = (mainWindow && !mainWindow.isDestroyed()) ? mainWindow : undefined;
  await dialog.showMessageBox(parent, {
    type: 'info',
    title:   String(title   || 'ALIAS'),
    message: String(title   || 'ALIAS'),
    detail:  String(message || ''),
    buttons: ['OK'],
    noLink: true,
  });
});

// alias: URI handler — mirror SpectreGUI::handleURI. Fired on second-instance
// launches (Win/Linux pass URI as argv) and macOS open-url. The renderer
// receives the URI via 'alias:uri-open' and pre-fills the Send recipient.
function dispatchUriToRenderer(uri) {
  if (!uri || !uri.startsWith('alias:')) return;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
    mainWindow.webContents.send('alias:uri-open', uri);
  } catch (_) {}
}
try { app.setAsDefaultProtocolClient('alias'); } catch (_) {}
app.on('open-url', (event, uri) => { event.preventDefault(); dispatchUriToRenderer(uri); });

// Build the application menu matching original SpectreGUI::createMenuBar.
// On non-Mac the bar is hidden (matching `appMenuBar->hide()` in original)
// but the actions exist so keyboard accelerators still trigger.
// Bring main window forward + click a renderer element. Used for menu items
// that should fire the same JS handler the in-page button would.
function triggerInRenderer(sel) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.show(); mainWindow.focus();
  mainWindow.webContents.executeJavaScript(`$(${JSON.stringify(sel)}).click(); void 0;`).catch(() => {});
}

function buildAppMenu() {
  return Menu.buildFromTemplate([
    {
      label: '&File',
      submenu: [
        // Backup uses the same handler as the in-page button: trigger the
        // sidebar Backup-Wallet entry which calls bridge.userAction(["backupWallet"]).
        { label: '&Backup Wallet...', click: () => triggerInRenderer('a[onclick*="backupWallet"]') },
        { type: 'separator' },
        { label: 'E&xit', accelerator: 'CmdOrCtrl+Q', role: 'quit' },
      ],
    },
    {
      label: '&Settings',
      submenu: [
        { label: '&Encrypt Wallet...',     click: () => triggerInRenderer('a[onclick*="encryptWallet"]') },
        { label: '&Change Passphrase...',  click: () => triggerInRenderer('a[onclick*="changePassphrase"]') },
        { label: '&(Un)lock Wallet...',    click: () => triggerInRenderer('#toggleLock a') },
        { type: 'separator' },
        { label: '&Options...', accelerator: 'CmdOrCtrl+,', click: () => triggerInRenderer('#navitems a[href="#options"]') },
        { type: 'separator' },
        // The window follows the display scale on its own; these are the way
        // out for anyone who wants it bigger or smaller than that. Same steps
        // as the Zoom choice on the Options page.
        { label: 'Zoom &In',  accelerator: 'CmdOrCtrl+=', click: () => setZoomPercent(zoomPercent() + 10) },
        { label: 'Zoom &Out', accelerator: 'CmdOrCtrl+-', click: () => setZoomPercent(zoomPercent() - 10) },
        { label: '&Reset Zoom', accelerator: 'CmdOrCtrl+0', click: () => setZoomPercent(100) },
      ],
    },
    {
      label: '&Help',
      submenu: [
        { label: '&Debug window', click: () => triggerInRenderer('a[onclick*="debugClicked"]') },
        { type: 'separator' },
        { label: '&About ALIAS',  click: () => triggerInRenderer('a[onclick*="aboutClicked"]') },
      ],
    },
  ]);
}

app.whenReady().then(async () => {
  // Original SpectreGUI builds the menu bar with File/Settings/Help.
  // On macOS the bar is visible at top-of-screen; on Win/Linux it is created
  // then hidden (`appMenuBar->hide()`) so accelerators (Ctrl+Q, Ctrl+,, etc.)
  // still trigger via Chromium's accelerator system.
  Menu.setApplicationMenu(buildAppMenu());
  if (process.platform !== 'darwin') {
    // Equivalent of appMenuBar->hide() — set autoHideMenuBar on every
    // window we create below; here we just hide it on the main one when
    // it's created.
  }
  // createTray() deliberately does NOT run here. It used to, so the icon
  // appeared seconds before any window and stayed on its own whenever
  // startup failed later -- and a tray with no window is inert, because
  // every item in it starts with `if (!mainWindow) return`. It is created
  // by routeStartup instead, next to the first window.
  //
  // Before anything else, and before writeAliasConf() replaces the conf that
  // holds its credentials.
  await stopOrphanedDaemon(getDataDir());
  const port = await chooseRpcPort(RPC_PORT);
  if (port !== RPC_PORT) {
    console.warn(`[startup] RPC port ${RPC_PORT} is in use by another program; using ${port}`);
    RPC_PORT = port;
  }
  return routeStartup().catch((e) => {
    // Without this the rejection only reached the unhandledRejection logger,
    // and a packaged build has no console: the app sat there with no window
    // and no way to find out why.
    console.error('[startup] failed:', e && e.stack || e);
    dialog.showErrorBox('ALIAS could not start',
      String((e && e.message) || e) + '\n\nThe application will close.');
    app.quit();
  });
});
// Graceful daemon shutdown: prefer the JSON-RPC 'stop' command (lets the
// daemon flush wallet.dat + block index), wait up to 8s for the process to
// exit, then SIGKILL as fallback. Synchronous wait on the exit promise
// keeps Electron from quitting before the daemon finishes writing.
let shuttingDown = false;
async function gracefulStopDaemon() {
  if (!daemonProc || shuttingDown) return;
  shuttingDown = true;
  try { await rpc('stop', []); } catch (_) { /* daemon may already be exiting */ }
  // Wait for the process to actually exit so wallet.dat lands on disk.
  await new Promise((resolve) => {
    const t = setTimeout(() => {
      try { if (daemonProc) daemonProc.kill(); } catch (_) {}
      resolve();
    }, 8000);
    if (!daemonProc) { clearTimeout(t); resolve(); return; }
    daemonProc.once('exit', () => { clearTimeout(t); resolve(); });
  });
  daemonProc = null;
}

// During routeStartup the passphrase dialog can be the ONLY open
// BrowserWindow for a moment (between dialog.close() and createMainWindow).
// Without this flag, that gap fires `window-all-closed` → gracefulStopDaemon
// → app.quit, killing the freshly-shown main window ~1s later.
let startupComplete = false;
// `window-all-closed` used to call gracefulStopDaemon + app.quit. That
// turned out to be the source of phantom daemon shutdowns: any brief
// gap between BrowserWindows (passphrase dialog closing → main window
// reopening, splash close mid-handoff, child window's `closed` event
// firing before the next window's `ready-to-show`, etc.) would fire
// this and tear the daemon down even though the user was still using
// the app. The only legitimate quit paths are:
//   - User clicks X on main window → mainWindow.on('close') calls
//     app.quit(), which fires before-quit, which stops the daemon
//   - User picks Exit from tray → menu click calls app.quit()
//   - User chooses File → Exit menu accelerator → app.quit()
// All three go through before-quit, so this handler being a no-op is
// safe: the daemon is always cleaned up when the user actually quits.
app.on('window-all-closed', () => {
  // No-op. Daemon teardown is handled exclusively by before-quit.
});
app.on('before-quit', (e) => {
  app.isQuiting = true;  // unblock the close-event minimize-to-tray hold
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { saveMainBounds(); } catch (_) {}
  }
  if (trayIcon) { try { trayIcon.destroy(); } catch (_) {} trayIcon = null; }
  // Force-destroy every BrowserWindow so a lingering hidden child (debug,
  // about, splash mid-close) cannot keep the app process alive.
  for (const w of BrowserWindow.getAllWindows()) {
    try { w.destroy(); } catch (_) {}
  }
  // before-quit may fire before window-all-closed. If the daemon is still
  // alive, hold the quit while we ask it to stop gracefully.
  if (daemonProc && !shuttingDown) {
    e.preventDefault();
    gracefulStopDaemon().then(() => app.quit());
  }
});
