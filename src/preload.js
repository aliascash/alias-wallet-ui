// Bridge between Electron's IPC and the renderer. Exposes a minimal
// `aliasBridge` object that the wallet UI (via qwebchannel-shim), the Setup
// Wizard, and the passphrase dialog all consume.

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('aliasBridge', {
  rpc:             (method, params) => ipcRenderer.invoke('alias:rpc', method, params),
  daemonStatus:    () => ipcRenderer.invoke('alias:daemon-status'),
  openExternal:    (url) => ipcRenderer.invoke('alias:open-external', url),
  // Wizard
  pickWalletDat:   () => ipcRenderer.invoke('alias:pick-wallet-dat'),
  importWalletDat: (srcPath) => ipcRenderer.invoke('alias:import-wallet-dat', srcPath),
  wizardComplete:  (passphrase) => ipcRenderer.invoke('alias:wizard-complete', passphrase),
  wizardCancel:    () => ipcRenderer.invoke('alias:wizard-cancel'),
  // Passphrase dialog
  openPassphrase:    (mode) => ipcRenderer.invoke('alias:open-passphrase', mode),
  passphraseResult:  (payload) => ipcRenderer.invoke('alias:passphrase-result', payload),
  quitApp:           () => ipcRenderer.invoke('alias:quit'),
  confirmSend:       (opts) => ipcRenderer.invoke('alias:confirm-send', opts),
  openAbout:         () => ipcRenderer.invoke('alias:open-about'),
  openEditAddress:   (opts) => ipcRenderer.invoke('alias:open-edit-address', opts),
  editAddressResult: (payload) => ipcRenderer.invoke('alias:edit-address-result', payload),
  backupWallet:      () => ipcRenderer.invoke('alias:backup-wallet'),
  openCoinControl:   () => ipcRenderer.invoke('alias:open-coin-control'),
  coinControlGet:    () => ipcRenderer.invoke('alias:coin-control-get'),
  coinControlSelect: (selected) => ipcRenderer.invoke('alias:coin-control-select', selected),
  coinControlPay:    (amounts) => ipcRenderer.invoke('alias:coin-control-pay', amounts),
  onCoinControlChanged: (cb) => ipcRenderer.on('alias:coin-control-changed', () => cb()),
  openDebug:         () => ipcRenderer.invoke('alias:open-debug'),
  openDebugLog:      () => ipcRenderer.invoke('alias:open-debug-log'),
  notify:            (title, body) => ipcRenderer.invoke('alias:notify', title, body),
  // Native message box. Use this instead of window.alert() so the dialog
  // titlebar shows our app name (ALIAS) rather than the package's
  // executable filename.
  showAlert:         (title, message) => ipcRenderer.invoke('alias:show-alert', title, message),
  // Main process pushes alias: URIs (from CLI / open-url / drag-drop into
  // main proc) via this channel. Renderer hands them to the shim which
  // dispatches emitReceipient.
  onUriOpen:         (cb) => ipcRenderer.on('alias:uri-open', (_e, uri) => cb(uri)),
  loadTranslation:   (locale) => ipcRenderer.invoke('alias:load-translation', locale),
  getOptions:        () => ipcRenderer.invoke('alias:get-options'),
  daemonStartedAt:   () => ipcRenderer.invoke('alias:daemon-started-at'),
  unlockStakingOnly: () => ipcRenderer.invoke('alias:unlock-staking-only'),
  setOptions:        (changes) => ipcRenderer.invoke('alias:set-options', changes),
  // Splash receives status updates pushed from main via send().
  onSplashStatus:    (cb) => ipcRenderer.on('alias:splash-status', (_e, text) => cb(text)),
});
