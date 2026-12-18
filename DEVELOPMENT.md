# ALIAS Wallet Desktop: Development

Electron desktop app for ALIAS. It runs the original ALIAS wallet HTML/CSS/JS UI without Qt,
and talks to the ALIAS daemon (`aliaswalletd`) over JSON-RPC. The daemon is built and released
from [aliascash/alias-wallet](https://github.com/aliascash/alias-wallet).

## Architecture

```
+-------------------------------------------+
| Electron main process (src/main/main.js)  |
|  - spawns and watches the daemon          |
|  - writes ALIAS.conf with RPC credentials |
|  - ipcMain.handle('alias:rpc')            |
+--------------------+----------------------+
                     |  IPC
+--------------------v----------------------+
| Preload (src/preload.js)                  |
|  - contextBridge: window.aliasBridge.rpc()|
+--------------------+----------------------+
                     |
+--------------------v----------------------+
| Renderer (src/renderer/)                  |
|  - original ALIAS wallet UI               |
|  - qtwebchannel/qwebchannel.js: a shim    |
|    that mimics Qt's QWebChannel and       |
|    forwards calls to aliasBridge.rpc      |
+-------------------------------------------+
                     |
                     v
               aliaswalletd
          (JSON-RPC on 127.0.0.1)
```

The UI calls `new QWebChannel(qt.webChannelTransport, ...)` and then
`channel.objects.bridge.someMethod(...)`, as it did under Qt. The shim implements the same API,
so the UI code stays close to the original.

## Layout

```
src/
  main/main.js              Electron main: daemon launcher, watchdog, windows, IPC
  preload.js                contextBridge for aliasBridge.rpc
  renderer/
    index.html              main wallet window
    assets/                 CSS / JS / images / plugins
    qtwebchannel/
      qwebchannel.js        the QWebChannel shim
    about/ coincontrol/ debug/ editaddress/ passphrase/ splash/ wizard/
                            the other windows
build/                      icons, installer art, NSIS script, license
resources/<platform>/<arch>/  daemon + Tor staged for packaging (gitignored)
```

## Running in development

```bash
npm install
npm run dev
```

`--dev` loads the daemon from a sibling folder next to this repo, so a locally built daemon is
picked up without copying:

```
<parent>/alias-modernized/dist/windows-x86_64/aliaswalletd.exe   (Windows)
<parent>/alias-modernized/dist/linux-x86_64/aliaswalletd         (Linux, also used on macOS)
```

Put the daemon's `Tor/` folder next to it (see below).

### Tor

The daemon starts its own Tor and refuses to run without it. It expects a `Tor/` folder next
to the daemon binary. There is no option to run without Tor.

Every daemon release zip already contains the matching `Tor/` folder next to the daemon. For
development, unzip a daemon release from
[alias-wallet releases](https://github.com/aliascash/alias-wallet/releases) into the folder
above.

On first launch the app copies `geoip` / `geoip6` into its own data folder. It starts the
daemon with the daemon's folder as working directory, so the daemon finds `Tor/` by relative
path.

## Building installers

```bash
npm run build:win    # dist/ALIAS-Setup-<version>-<arch>.exe   (NSIS)
npm run build:mac    # dist/ALIAS-<version>-<arch>.dmg
npm run build:linux  # dist/ALIAS-<version>.AppImage and ALIAS-<version>-amd64.deb
```

Stage the daemon first. electron-builder copies `resources/<platform>/<arch>/` into the
packaged app's `daemon/` folder. It takes `ALIASwalletd` / `ALIASwalletd.exe`, any `*.dll`,
and `Tor/`:

| Target | Stage folder |
|---|---|
| Windows 64-bit | `resources/win32/x64/` |
| Windows 32-bit | `resources/win32/ia32/` |
| macOS Intel | `resources/darwin/x64/` |
| macOS Apple silicon | `resources/darwin/arm64/` |
| Linux | `resources/linux/x64/` |

## Releases

A push to `master` (or a manual `workflow_dispatch`) runs
`.github/workflows/release.yml`. It:

1. picks the newest `5.x.y.z` daemon release that has a file for the platform, and falls back
   to the newest `Build<n>` prerelease if there is none (override with the `DAEMON_TAG`
   repo variable);
2. stages that daemon and its `Tor/` folder;
3. builds the installers on Windows, macOS and Linux;
4. publishes them to the `v<version>` release, with the version from `package.json`.

Secrets and variables the workflow needs: see [CI-SECRETS.md](CI-SECRETS.md).
Docs-only commits can use `[skip ci]` to avoid rebuilding the installers.

## RPC

- Host `127.0.0.1`, port `36657`. If another program holds that port, the app picks a free
  one.
- User `aliaswallet`. The password is 24 random bytes (hex), created per launch, or reused
  from an existing `ALIAS.conf` so a daemon still running from an earlier session keeps
  working.
- `ALIAS.conf` is written to the wallet folder with mode 0600:
  `%APPDATA%\ALIAS` (or `%ProgramData%\ALIAS` for an all-users install) on Windows,
  `~/Library/Application Support/ALIAS` on macOS, `~/.alias` on Linux.
- The renderer never sees the credentials. All RPC goes through
  `ipcMain.handle('alias:rpc')`.

## The bridge shim

`src/renderer/qtwebchannel/qwebchannel.js` replaces Qt's C++ side. It does four jobs:

1. **Fakes the WebSocket.** The UI opens `ws://127.0.0.1:...` to reach Qt's channel server.
   The shim intercepts loopback WebSockets and "connects" them in-process.
2. **Provides the channel objects** `bridge`, `optionsModel` and `walletModel`. Each method
   calls the daemon over RPC and emits the matching `*Result` signal back to the UI.
3. **Catches missing methods.** The objects are wrapped in a Proxy. Any name the shim does
   not implement returns a stub that is both callable (no-op) and signal-like
   (`.connect` / `.disconnect`), so the UI never crashes on it.
4. **Polls the daemon,** as Qt's models did:
   - every 0.5 s: connections and sync progress;
   - every 5 s: balances, lock state and staking (`getinfo`);
   - every 8 s: transactions and addresses.
   A new block runs the last two at once.

Wallet features that 4.4.1 did in C++ use daemon RPCs added for 5.1: `sendcoins`,
`coincontrol`, `addressbook`, `listtransactionrecords`, `gettransactiondesc`,
`setstakingoption` and `walletmanagement`.

## Testing

Screenshot the running app:

```bash
npx electron . --dev --screenshot ui.png
```

Options:

- `--hash <tab>`: open a tab first, e.g. `send`, `receive`, `transactions`.
- `--exec-js <file>`: run a JS file in the window and print the result.
- `--settle <ms>`: wait time after load before capture and quit (default 10000).

The app quits after the capture.

To test without a real daemon, put a small mock `aliaswalletd` at the dev daemon path. It
should read `rpcport` from `ALIAS.conf` and answer the RPC calls the UI makes (`getinfo`,
`listunspent`, ...).
