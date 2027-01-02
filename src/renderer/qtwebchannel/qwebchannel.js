// Global renderer error guards — keep an unexpected RPC failure (often
// "wallet is locked") from crashing the page. Logged so we can still trace
// them in DevTools.
window.addEventListener('error', (e) => {
  console.error('[renderer] error', e && (e.error && e.error.stack || e.message));
});
window.addEventListener('unhandledrejection', (e) => {
  console.error('[renderer] unhandledrejection', e && (e.reason && e.reason.stack || e.reason));
  e.preventDefault();
});

// Drop-in replacement for Qt's qwebchannel.js. Lets the original
// alias-wallet-ui HTML/JS run unchanged in Electron by mimicking the
// QWebChannel API surface and forwarding calls to the daemon via the
// `aliasBridge` IPC contract exposed in preload.js.
//
// The original UI does:
//
//     new QWebChannel(qt.webChannelTransport, function(channel) {
//         window.bridge        = channel.objects.bridge;
//         window.optionsModel  = channel.objects.optionsModel;
//         window.walletModel   = channel.objects.walletModel;
//         bridge.emitTransactions.connect(appendTransactions);  // Qt signal
//         bridge.userAction(...);                                // Qt slot
//     });
//
// We mimic:
//   - Three channel objects (bridge / optionsModel / walletModel).
//   - Signal stubs auto-created on property access — `bridge.foo.connect(fn)`
//     works for any name; `dispatch(obj, name, ...args)` invokes subscribers.
//   - Real method implementations that forward to aliaswalletd JSON-RPC.

(function () {
  'use strict';

  // ---------- signal stub ----------

  // Dual-purpose stub: callable AND signal-like. UI may use the same name
  // as a method (`bridge.foo()`) or as a signal (`bridge.foo.connect(fn)`),
  // and we don't always know which — make both work without throwing.
  function makeSignal(name) {
    const listeners = [];
    const stub = function () {
      console.warn('[shim stub] ' + (name || 'unknown') + ' called as method (not yet ported)');
    };
    stub.connect    = function (fn) { if (typeof fn === 'function') listeners.push(fn); };
    stub.disconnect = function (fn) { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); };
    stub._emit      = function () {
      const args = arguments;
      for (const fn of listeners.slice()) {
        try { fn.apply(null, args); } catch (e) { console.error('[shim signal]', e); }
      }
    };
    return stub;
  }

  // Wrap a plain object in a Proxy so unknown property reads return a
  // lazily-created signal stub. Methods defined on the object win.
  function withSignalProxy(obj) {
    const signals = new Map();
    return new Proxy(obj, {
      get(target, prop) {
        if (prop in target) return target[prop];
        if (typeof prop === 'symbol' || prop === 'then') return undefined; // avoid promise-thenable confusion
        if (!signals.has(prop)) signals.set(prop, makeSignal(String(prop)));
        return signals.get(prop);
      },
      has(target, prop) { return prop in target || typeof prop === 'string'; },
    });
  }

  // ---------- helpers ----------

  function rpc(method, params) {
    if (!window.aliasBridge) {
      return Promise.reject(new Error('aliasBridge not available (preload not wired?)'));
    }
    // Electron prefixes errors from the main process with "Error invoking
    // remote method 'alias:rpc': Error: "; keep just the daemon's message.
    return window.aliasBridge.rpc(method, params || []).catch((e) => {
      throw new Error(String((e && e.message) || e).replace(/^Error invoking remote method '[^']*': (Error: )?/, ''));
    });
  }

  // The daemon hardcodes "Alias Foundation" in walletdb.cpp for the dev
  // contribution address. It is not an entry the user added, so it is kept
  // out of the address book; the rebrand still applies wherever the daemon
  // hands us that label for an address the user did pick.
  const LABEL_REWRITES = { 'Alias Foundation': 'ALIAS Foundation' };
  // 'Old address (hidden)' is set by the setup wizard (installMasterKey) and
  // account-repair.js; the first v5.1.0-dev build named it 'Not in seed words'.
  const HIDDEN_LABELS = ['Alias Foundation', 'Old address (hidden)', 'Not in seed words'];
  // The wallet labels every one-time address it derives from a private
  // payment "sa <16 chars>..." / "ao <16 chars>...", and maps a payee's
  // one-time key to the full 102-char stealth address. 4.4.x hid these
  // (IsStealthAddressMappingLabel in wallet.h); one wallet had ~19k of them.
  const MAPPING_LABEL = /^(ao|sa)\s\w{16}\.{3}$/;
  function isMappingLabel(label) {
    return MAPPING_LABEL.test(label) || label.length === 102;
  }

  // Rows per page: 10, 15, 20, ... A typed value is rounded to a step of 5
  // and never goes below 10, so the pager cannot get a negative page size.
  function rowsPerPage(v) {
    const n = Math.round(Number(v) / 5) * 5;
    return n >= 10 ? n : 10;
  }

  // BitcoinUnits::format from 4.4.x: drop trailing zeros but keep two
  // decimals, so 3 ALIAS reads "3.00" and one satoshi "0.00000001".
  function formatAmount(sat) {
    const n = Math.abs(Math.round(Number(sat) || 0));
    const frac = String(n % 1e8).padStart(8, '0').replace(/0+$/, '').padEnd(2, '0');
    return (sat < 0 ? '-' : '') + Math.floor(n / 1e8) + '.' + frac;
  }

  // 4.4.x showed an own address's public key in base58, and only a
  // compressed one (AddressTableModel::pubkeyForAddress).
  const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  function pubkeyBase58(hex) {
    if (!/^0[23][0-9a-f]{64}$/i.test(hex || '')) return 'n/a';
    let n = BigInt('0x' + hex), out = '';
    while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
    return out;
  }
  function rebrandLabel(label) {
    return LABEL_REWRITES[label] || label;
  }

  function logRpcError(label, err) {
    console.warn('[shim] ' + label + ' failed:', err && err.message ? err.message : err);
  }

  // Address Book "Add": store the address the user typed, under its label
  // (4.4.1 AddressTableModel::addRow, Send), public or private.
  async function addContact(label, address) {
    try { await rpc('addressbook', ['add', address, label || '']); }
    catch (e) {
      dispatch('bridge', 'newAddressResult', false, String((e && e.message) || e), '', true);
      return '';
    }
    dispatch('bridge', 'newAddressResult', true, '', address, true);
    addressLabels.set(address, label || '');
    const stealth = address.length > 75;
    sentAddresses.set(address, null);
    dispatch('bridge', 'emitAddresses', [{
      address,
      label:       label || '(no label)',
      label_value: label || '',
      pubkey:      stealth ? 'Stealth Address' : 'n/a',
      type:        'S',
      at:          stealth ? 2 : 1,
    }]);
    return address;
  }

  // 4.4.1 tells the user why a send failed; the daemon's message says it.
  // Tests can set window.__aliasShim.alertOverride, as for the dialogs above.
  async function walletManagement(signal, params, unlock) {
    let result;
    try {
      const call = () => rpc('walletmanagement', params);
      result = unlock ? await withUnlock(call) : await call();
    } catch (e) {
      logRpcError('walletmanagement ' + params[0], e);
      result = { error_msg: String((e && e.message) || e) };
    }
    if (result && result.error_msg === 'cancelled') result.error_msg = '';
    dispatch('bridge', signal, result || { error_msg: '' });
    return result || { error_msg: '' };
  }

  // A native message box, as 4.4.1's QMessageBox. Tests set alertOverride.
  async function showMessage(title, message) {
    const override = window.__aliasShim && window.__aliasShim.alertOverride;
    if (typeof override === 'function') return override(title, message);
    try { await window.aliasBridge.showAlert(title, message); }
    catch (_) { /* no dialog available */ }
  }
  const showSendError = (message) => showMessage('Send Coins', message);
  // A Yes/Cancel question. Tests set confirmSendOverride.
  async function confirmDialog(title, message, extra) {
    const override = window.__aliasShim && window.__aliasShim.confirmSendOverride;
    if (typeof override === 'function') return !!(await override(Object.assign({ title, message }, extra)));
    if (!window.aliasBridge || !window.aliasBridge.confirmSend) return false;
    return !!(await window.aliasBridge.confirmSend({ title, message }));
  }
  const WRONG_PASSPHRASE = 'The passphrase entered for the wallet decryption was incorrect.';
  // The daemon's own text for a wrong passphrase; anything else is shown as is.
  const passphraseError = (e) => {
    const msg = String((e && e.message) || e);
    return /incorrect/i.test(msg) ? WRONG_PASSPHRASE : msg;
  };

  // ---------- encryption helpers ----------

  // Returns 0 = Unencrypted, 1 = Unlocked, 2 = Locked (matches the UI's enum).
  async function getEncryptionStatus() {
    try {
      const info = await rpc('getinfo', []);
      if (!info || info.unlocked_until === undefined) return 0;
      return info.unlocked_until > 0 ? 1 : 2;
    } catch (_) { return 0; }
  }

  // Open the passphrase dialog and await user input.
  // Resolves to the payload returned by passphrase.js, or null on cancel.
  // Tests can set window.__aliasShim.askPassphraseOverride to bypass the
  // modal dialog and supply a payload directly.
  function askPassphrase(mode) {
    const override = window.__aliasShim && window.__aliasShim.askPassphraseOverride;
    if (typeof override === 'function') return Promise.resolve(override(mode));
    if (!window.aliasBridge || !window.aliasBridge.openPassphrase) return Promise.resolve(null);
    return window.aliasBridge.openPassphrase(mode);
  }

  // Run an action that requires an unlocked wallet. Mirrors the original
  // C++ WalletModel::UnlockContext: prompt if needed, restore lock when done.
  async function withUnlock(action) {
    const status = await getEncryptionStatus();
    // Unlocked for staking only, the daemon refuses to send or sign, so ask
    // for the passphrase as if locked and return to staking-only afterwards.
    const stakingOnly = status === 1 && await isUnlockedForStakingOnly();
    if (status === 0 || (status === 1 && !stakingOnly)) return await action();
    const r = await askPassphrase('unlock');
    if (!r || !r.passphrase) throw new Error('cancelled');
    try {
      // The daemon refuses walletpassphrase while unlocked at all.
      if (stakingOnly) await rpc('walletlock', []);
      // walletpassphrase <passphrase> <timeout> [stakingOnly]
      await rpc('walletpassphrase', [r.passphrase, 60]);
    } catch (e) {
      throw new Error('Wallet unlock failed: ' + passphraseError(e));
    }
    try { return await action(); }
    finally {
      try {
        await rpc('walletlock', []);
        if (stakingOnly) await rpc('walletpassphrase', [r.passphrase, 99999999, true]);
      } catch (_) {}
    }
  }

  async function isUnlockedForStakingOnly() {
    try { return !!(window.aliasBridge.unlockStakingOnly && await window.aliasBridge.unlockStakingOnly()); }
    catch (_) { return false; }
  }

  // Sidebar userAction handlers (matches askpassphrasedialog.cpp invocation
  // points in spectregui.cpp encryptWallet/changePassphrase/unlockWallet).
  async function actionEncryptWallet() {
    const status = await getEncryptionStatus();
    if (status !== 0) { console.warn('[shim] wallet already encrypted'); return; }
    const r = await askPassphrase('encrypt');
    if (!r || !r.passphrase) return;
    try {
      await rpc('encryptwallet', [r.passphrase]);
    } catch (e) {
      // The daemon stops right after encrypting, which can drop the
      // connection mid-call; only an answer from the daemon is a failure.
      const msg = String((e && e.message) || e);
      if (!/ECONNRESET|ECONNREFUSED|socket hang up|timeout/i.test(msg)) {
        logRpcError('encryptwallet', e);
        await showMessage('Wallet encryption failed',
          'Wallet encryption failed due to an internal error. Your wallet was not encrypted.\n\n' + msg);
        return;
      }
    }
    // Match the original: QApplication::quit() after a successful encrypt,
    // with the same warning text the C++ dialog showed.
    await showMessage(
      'Wallet encrypted',
      'ALIAS will close now to finish the encryption process. ' +
      'Remember that encrypting your wallet cannot fully protect ' +
      'your coins from being stolen by malware infecting your computer.\n\n' +
      'IMPORTANT: Any previous backups you have made of your wallet file ' +
      'should be replaced with the newly generated, encrypted wallet file. ' +
      'For security reasons, previous backups of the unencrypted wallet file ' +
      'will become useless as soon as you start using the new, encrypted wallet.'
    );
    if (window.aliasBridge && window.aliasBridge.quitApp) window.aliasBridge.quitApp();
  }
  async function actionChangePassphrase() {
    const r = await askPassphrase('changepass');
    if (!r) return;
    try {
      await rpc('walletpassphrasechange', [r.oldPass, r.newPass]);
    } catch (e) {
      logRpcError('walletpassphrasechange', e);
      await showMessage('Wallet encryption failed', passphraseError(e));
      return;
    }
    await showMessage('Wallet encrypted', 'Wallet passphrase was successfully changed.');
  }
  async function actionToggleLock() {
    const status = await getEncryptionStatus();
    if (status === 0) { console.warn('[shim] wallet is not encrypted'); return; }
    if (status === 1) {
      try { await rpc('walletlock', []); } catch (e) { logRpcError('walletlock', e); }
      return;
    }
    // status === 2: locked → prompt to unlock
    const r = await askPassphrase('unlock');
    if (!r || !r.passphrase) return;
    // A deliberate unlock from the menu should last the session, not 60s like
    // the one-shot unlock above (same ~3 years as the startup unlock, so
    // staking never stops on its own), and must forward the staking-only
    // choice -- otherwise ticking the box had no effect.
    const params = [r.passphrase, 99999999];
    if (r.stakingOnly) params.push(true);
    try { await rpc('walletpassphrase', params); }
    catch (e) {
      logRpcError('walletpassphrase', e);
      await showMessage('Wallet unlock failed', passphraseError(e));
    }
  }

  // ---------- bridge ----------
  //
  // Each method here corresponds to a Q_INVOKABLE in src/qt/spectrebridge.h.
  // Many are simple RPC passthroughs; some emit a "<name>Result" signal that
  // the UI listens to.

  // Send-flow recipient queue. Stored in module scope (NOT on the bridge
  // object) because bridge is wrapped in a Proxy that auto-stubs unknown
  // properties — assigning bridge._pendingRecipients would clash with the
  // stub returned by the getter.
  const pendingRecipients = [];
  // Address rows last sent to the UI (address -> label/pubkey/type), so a
  // poll sends only changes; add and delete update it too.
  const sentAddresses = new Map();
  // Every address book label (address -> label), from the last poll, for
  // 4.4.1's labelForAddress: getaccount knows no private addresses.
  const addressLabels = new Map();
  // The daemon names a new wallet's addresses "Default Public Address" and
  // "Default Private Address"; the client wants them without "Address".
  const DEFAULT_LABEL_RENAMES = {
    'Default Public Address': 'Default Public',
    'Default Private Address': 'Default Private',
  };

  const bridge = {
    // --- lifecycle ---
    jsReady: function () {
      window.dispatchEvent(new Event('alias:bridge-ready'));
    },

    // --- clipboard ---
    copy: function (text) {
      try { navigator.clipboard.writeText(String(text || '')); } catch (e) { /* noop */ }
    },
    // Original C++: returns clipboard text AND emits emitPaste(text). UI's
    // paste(targetSelector) sets pasteTo then calls bridge.paste(), then the
    // emitPaste handler writes the clipboard text into pasteTo. Mirror by
    // reading async and dispatching the signal — UI doesn't use the return.
    paste: function () {
      try {
        if (navigator.clipboard && navigator.clipboard.readText) {
          navigator.clipboard.readText().then((text) => {
            dispatch('bridge', 'emitPaste', String(text || ''));
          }).catch(() => {});
        }
      } catch (_) {}
      return '';
    },

    // --- external links ---
    urlClicked: function (url) {
      if (window.aliasBridge && window.aliasBridge.openExternal) {
        window.aliasBridge.openExternal(url);
      } else {
        window.open(url, '_blank');
      }
    },

    // --- i18n. The UI calls bridge.translateHtmlString(src) for every .translate
    // element, expecting the bridge to look up `src` and emit updateElement(src,
    // translated). With no translation set the UI text remains the English
    // source — correct behavior for the English locale.
    //
    // To enable another locale, set `window.__aliasShim.translations = { src: dst, ... }`
    // before the UI calls connectSignals (e.g. from a small loader script).
    translateHtmlString: function (s) {
      const map = window.__aliasShim && window.__aliasShim.translations;
      if (map && Object.prototype.hasOwnProperty.call(map, s)) {
        dispatch('bridge', 'updateElement', s, map[s]);
      }
      return s;
    },

    // --- info: a DATA object the UI reads (build/date) and writes (options).
    // Populated from getinfo on bridge-ready below.
    info: {
      build: 'v4.4.1.0 modernized',
      date:  '',
      options: {},
    },

    // --- address book ---
    getAddressLabel: async function (address) {
      // Same rebrand the address list applies (see rebrandLabel). Without it
      // the lookup dialog showed "ALIAS Foundation" while picking that row
      // refilled the field with the daemon's raw "Alias Foundation", because
      // this path reads getaccount directly.
      if (addressLabels.has(address)) return rebrandLabel(addressLabels.get(address));
      // getaccount cannot parse a private (stealth) address.
      if (typeof address === 'string' && address.length > 60) return '';
      try { return rebrandLabel(await rpc('getaccount', [address]) || ''); }
      catch (_) { return ''; }
    },
    // UI handler: function getAddressLabelResult(result) — single arg = label.
    getAddressLabelAsync: async function (address) {
      const label = await this.getAddressLabel(address);
      dispatch('bridge', 'getAddressLabelResult', label);
    },
    // UI handler: function getAddressLabelForSelectorResult(result, selector, fallback).
    // The original C++ side stored selector+fallback when getAddressLabelForSelectorAsync
    // was called; we replicate by stashing them on the shim's pending map.
    getAddressLabelForSelectorAsync: async function (address, selector, fallback) {
      const label = await this.getAddressLabel(address);
      dispatch('bridge', 'getAddressLabelForSelectorResult', label, selector || '', fallback || '');
    },
    // As 4.4.1: renames any address, private ones too, and adds one that
    // is not in the book yet.
    updateAddressLabel: async function (address, label) {
      try { await rpc('addressbook', ['label', address, label || '']); }
      catch (e) { logRpcError('addressbook label', e); return; }
      addressLabels.set(address, label || '');
    },
    // addressType: 0=normal, 1=stealth, 2=BIP32 (see qt/walletmodel.h).
    // UI handler: newAddressResult(success: bool, errorMsg: string,
    //                              address: string, send: bool).
    // `send` echoes back the 4th arg (true=for send-side new address,
    // false=for receive-side); UI uses it to decide what to clear/show.
    newAddress: async function (label, addressType, address, send) {
      if (send) return addContact(label, String(address || '').trim());
      const cmd = (addressType === 1) ? 'getnewprivateaddress' : 'getnewaddress';
      try {
        const addr = await rpc(cmd, label ? [label] : []);
        dispatch('bridge', 'newAddressResult', true, '', addr, !!send);
        // Original ALIAS Qt's WalletModel auto-refreshed the address tables
        // via a Qt model signal. Mirror that by pushing the new entry into
        // the Receive + Address Book tables right away — the 8s poll loop
        // would otherwise leave the new row invisible for several seconds.
        if (!send) {
          const isStealth = (addressType === 1);
          dispatch('bridge', 'emitAddresses', [{
            address:     addr,
            label:       label || '(no label)',
            label_value: label || '',
            pubkey:      isStealth ? 'Stealth Address' : 'n/a',
            type:        'R',
            at:          isStealth ? 2 : 1,
          }]);
        }
        return addr;
      } catch (e) {
        logRpcError(cmd, e);
        const msg = e.message || String(e);
        dispatch('bridge', 'newAddressResult', false, msg, '', !!send);
        dispatch('bridge', 'lastAddressErrorResult', msg);
        return '';
      }
    },
    // 4.4.1 removes a contact; its own receiving addresses cannot be removed.
    deleteAddress: async function (address) {
      if (!address) return false;
      try { await rpc('addressbook', ['delete', address]); }
      catch (e) { logRpcError('addressbook delete', e); return false; }
      sentAddresses.delete(address);
      addressLabels.delete(address);
      return true;
    },

    // --- chain / wallet info ---
    populateTransactionTable: async function () {
      try {
        const records = await rpc('listtransactionrecords', [50, 0]);
        dispatch('bridge', 'emitTransactions', records.map(recordRow));
        return records;
      } catch (e) { logRpcError('listtransactionrecords', e); return []; }
    },
    getInfo: async function () {
      try { return await rpc('getinfo', []); }
      catch (e) { logRpcError('getinfo', e); return null; }
    },

    // --- Options. Load persisted settings from main + dispatch getOptionResult,
    // then fan out OptionsModel signals so handlers wired in UI (unit_setType,
    // updateReserved, updateRowsPerPage, visibleTransactions) reflect the
    // persisted values immediately. Mirrors original OptionsModel::Init() emits.
    getOptions: async function () {
      try {
        const opts = await window.aliasBridge.getOptions();
        opts.RowsPerPage = rowsPerPage(opts.RowsPerPage);
        // The Options page populates each <select> from result["opt<Name>"]
        // — see spectre.js optionsPage.getOptionResult. Without these lists
        // the Language / Notifications / VisibleTransactions selects would
        // render empty. Mirrors what original OptionsModel sent back as the
        // "opt<Name>" companion arrays.
        const enriched = Object.assign({}, opts, {
          optLanguage: {
            en:      'English',
            de:      'Deutsch',
            es:      'Español',
            fr:      'Français',
            it:      'Italiano',
            ja:      '日本語',
            ko:      '한국어',
            nl:      'Nederlands',
            pl:      'Polski',
            pt:      'Português',
            pt_BR:   'Português (Brasil)',
            ru:      'Русский',
            tr:      'Türkçe',
            zh_CN:   '中文 (简体)',
            zh_TW:   '中文 (繁體)',
          },
          // Verbatim from TransactionRecord::getTypeLabel() in
          // transactionrecord.cpp:23-63, deduped per spectrebridge.cpp:333.
          // The "transactions" key becomes an <optgroup label="Transactions">
          // wrapping all the type labels (see spectre.js:1271).
          optNotifications: { transactions: [
            'Other',
            'Public staked',
            'Private staked',
            'Public donated',
            'Private donated',
            'Public contributed',
            'Private contributed',
            'Public sent to',
            'Public received with',
            'Public received from',
            'Public sent to self',
            'Private sent to self',
            'Private received with',
            'Private sent to',
            'Public to Private',
            'Private to Public',
          ]},
          optVisibleTransactions: { transactions: [
            'Other',
            'Public staked',
            'Private staked',
            'Public donated',
            'Private donated',
            'Public contributed',
            'Private contributed',
            'Public sent to',
            'Public received with',
            'Public received from',
            'Public sent to self',
            'Private sent to self',
            'Private received with',
            'Private sent to',
            'Public to Private',
            'Private to Public',
          ]},
        });
        bridge.info.options = opts;
        dispatch('bridge', 'getOptionResult', enriched);
        if (opts.DisplayUnit !== undefined)
          dispatch('optionsModel', 'displayUnitChanged', Number(opts.DisplayUnit) || 0);
        if (opts.ReserveBalance !== undefined)
          dispatch('optionsModel', 'reserveBalanceChanged', Number(opts.ReserveBalance) || 0);
        if (opts.RowsPerPage !== undefined)
          dispatch('optionsModel', 'rowsPerPageChanged', opts.RowsPerPage);
        if (Array.isArray(opts.VisibleTransactions))
          dispatch('optionsModel', 'visibleTransactionsChanged', opts.VisibleTransactions);
      } catch (_) {}
    },

    // --- block explorer (UI calls these; need RPC mapping to be useful) ---
    findBlock: async function (hashOrHeight) {
      try {
        const r = await rpc('getblock', [String(hashOrHeight)]);
        dispatch('bridge', 'findBlockResult', r);
      } catch (e) { logRpcError('getblock', e); }
    },
    listAnonOutputs: async function () {
      // The daemon's listanonoutputs carries the 4.4.x bridge's fields, keyed
      // by coin value in satoshis; only the display string is added here.
      // A daemon from before that RPC answers null: the page stays empty.
      try {
        const r = (await rpc('listanonoutputs', [])) || {};
        for (const value of Object.keys(r)) r[value].value_s = formatAmount(Number(value));
        dispatch('bridge', 'listAnonOutputsResult', r);
      } catch (_) {
        dispatch('bridge', 'listAnonOutputsResult', {});
      }
    },
    // Remap raw getblock fields → UI-expected shape (block_hash, block_height,
    // block_timestamp, block_transactions count). The UI's
    // listLatestBlocksResult / findBlockResult / listTransactionsForBlockResult
    // all read these specific keys.
    listLatestBlocks: async function (count) {
      try {
        const info = await rpc('getinfo', []);
        const tip = info && info.blocks;
        const out = [];
        for (let h = tip; h > Math.max(0, tip - (count || 10)); h--) {
          const hash = await rpc('getblockhash', [h]);
          const b = await rpc('getblock', [hash]);
          out.push({
            block_hash:         b.hash,
            block_height:       b.height,
            block_timestamp:    b.time ? formatDateTime(b.time * 1000) : '',
            block_transactions: Array.isArray(b.tx) ? b.tx.length : 0,
          });
        }
        dispatch('bridge', 'listLatestBlocksResult', out);
      } catch (e) { logRpcError('listLatestBlocks', e); }
    },
    findBlock: async function (hashOrHeight) {
      // UI handler reads result.error_msg / .block_hash / .block_height /
      // .block_timestamp / .block_transactions.
      try {
        let hash = String(hashOrHeight);
        if (/^\d+$/.test(hash)) hash = await rpc('getblockhash', [Number(hash)]);
        const b = await rpc('getblock', [hash]);
        dispatch('bridge', 'findBlockResult', {
          error_msg: '',
          block_hash:         b.hash,
          block_height:       b.height,
          block_timestamp:    b.time ? formatDateTime(b.time * 1000) : '',
          block_transactions: Array.isArray(b.tx) ? b.tx.length : 0,
        });
      } catch (e) {
        logRpcError('getblock', e);
        dispatch('bridge', 'findBlockResult', { error_msg: e.message || String(e) });
      }
    },
    listTransactionsForBlock: async function (blockHash) {
      try {
        const block = await rpc('getblock', [String(blockHash)]);
        // Shape of SpectreBridge::listTransactionsForBlock: index ->
        // { transaction_hash, transaction_value }, leaving out transactions
        // that pay nothing (a proof-of-stake block's empty coinbase).
        const txs = {};
        const ids = (block && block.tx) || [];
        for (let i = 0; i < ids.length; i++) {
          try {
            const r = await rpc('getrawtransaction', [ids[i], 1]);
            const out = (r.vout || []).reduce((sum, o) => sum + Math.round(Number(o.value) * 1e8), 0);
            if (out === 0) continue;
            txs[i] = { transaction_hash: r.txid, transaction_value: formatAmount(out) };
          } catch (_) {}
        }
        dispatch('bridge', 'listTransactionsForBlockResult', blockHash, txs);
      } catch (e) { logRpcError('getblock', e); }
    },
    blockDetails: async function (blockHash) {
      try {
        const b = await rpc('getblock', [String(blockHash)]);
        // Remap daemon's getblock shape to the UI's expected block_* keys.
        const out = {
          block_hash:        b.hash || blockHash,
          block_transactions: Array.isArray(b.tx) ? b.tx.length : 0,
          block_height:      b.height,
          block_type:        b.flags || (b.proofhash ? 'PoS' : 'PoW'),
          block_reward:      b.reward != null ? b.reward : '',
          block_timestamp:   b.time ? formatDateTime(b.time * 1000) : '',
          block_merkle_root: b.merkleroot || '',
          block_prev_block:  b.previousblockhash || '',
          block_next_block:  b.nextblockhash || '',
          block_difficulty:  b.difficulty != null ? b.difficulty : '',
          block_bits:        b.bits || '',
          block_size:        b.size != null ? b.size : '',
          block_version:     b.version != null ? b.version : '',
          block_nonce:       b.nonce != null ? b.nonce : '',
        };
        dispatch('bridge', 'blockDetailsResult', out);
      } catch (e) { logRpcError('getblock', e); }
    },
    // Original signature: bridge.txnDetails(blockHash, txid) — second arg
    // when invoked from the per-block tx list. We accept either form.
    txnDetails: async function (blockHashOrTxid, maybeTxid) {
      const txid = maybeTxid || blockHashOrTxid;
      try {
        // Fields as SpectreBridge::txnDetails filled them, read from the chain
        // rather than the wallet so any transaction in a block shows them.
        const PRIVATE = 'ALIAS (private)';
        const tx = await rpc('getrawtransaction', [String(txid), 1]);
        let valueIn = 0;
        const inputs = [];
        for (const vin of (tx.vin || [])) {
          if (vin.keyimage) {
            const known = vin.value != null;
            if (known) valueIn += Math.round(Number(vin.value) * 1e8);
            inputs.push({ input_source_address: PRIVATE,
                          input_value: known ? formatAmount(Math.round(Number(vin.value) * 1e8)) : 'spend not in chain!' });
          } else if (vin.txid) {
            try {
              const prev = await rpc('getrawtransaction', [String(vin.txid), 1]);
              const prevOut = (prev.vout || [])[vin.vout || 0];
              const sat = prevOut ? Math.round(Number(prevOut.value) * 1e8) : 0;
              valueIn += sat;
              inputs.push({
                input_source_address: ((prevOut && prevOut.scriptPubKey && prevOut.scriptPubKey.addresses) || [''])[0],
                input_value:          prevOut ? formatAmount(sat) : '',
              });
            } catch (_) {
              inputs.push({ input_source_address: vin.txid + ':' + (vin.vout || 0), input_value: '' });
            }
          }
        }
        let valueOut = 0;
        const outputs = [];
        for (const o of (tx.vout || [])) {
          const sat = Math.round(Number(o.value) * 1e8);
          if (sat < 1) continue;  // metadata output: narration or stealth
          valueOut += sat;
          const spk = o.scriptPubKey || {};
          // An anon output's script starts OP_RETURN OP_ANON_MARKER.
          const isPrivate = tx.version === 1000 && /^6ab9/i.test(spk.hex || '');
          outputs.push({
            output_source_address: isPrivate ? PRIVATE : (spk.addresses || [''])[0],
            output_value:          formatAmount(sat),
          });
        }
        const out = {
          transaction_hash:          tx.txid || txid,
          transaction_size:          tx.hex ? tx.hex.length / 2 : '',
          transaction_rcv_time:      tx.time ? formatDateTime(tx.time * 1000) : '',
          transaction_mined_time:    tx.blocktime ? formatDateTime(tx.blocktime * 1000) : '',
          transaction_block_hash:    tx.blockhash || '',
          transaction_reward:        formatAmount(valueOut - valueIn),
          transaction_confirmations: tx.confirmations != null ? tx.confirmations : '',
          transaction_value:         formatAmount(valueOut),
          transaction_inputs:        inputs,
          transaction_outputs:       outputs,
          error_msg: '',
        };
        dispatch('bridge', 'txnDetailsResult', out);
      } catch (e) {
        logRpcError('getrawtransaction', e);
        dispatch('bridge', 'txnDetailsResult', { error_msg: (e && e.message) || String(e) });
      }
    },

    // --- validation / signing ---
    validateAddress: async function (address) {
      try {
        const r = await rpc('validateaddress', [address]);
        dispatch('bridge', 'validateAddressResult', !!(r && r.isvalid), address);
      } catch (e) {
        logRpcError('validateaddress', e);
        dispatch('bridge', 'validateAddressResult', false, address);
      }
    },
    // UI expects { error_msg, signed_signature } returned directly — see
    // spectre.js signMessage(). The shim returns a Promise; the UI side has
    // been patched to await it.
    signMessage: async function (address, message) {
      try {
        const sig = await withUnlock(() => rpc('signmessage', [address, message]));
        dispatch('bridge', 'signMessageResult', true, sig);
        return { error_msg: '', signed_signature: sig };
      } catch (e) {
        logRpcError('signmessage', e);
        dispatch('bridge', 'signMessageResult', false, e.message || String(e));
        return { error_msg: e.message || String(e), signed_signature: '' };
      }
    },
    // UI signature is verifyMessage(address, message, signature) — note the
    // arg order (msg then sig), see spectre.js verifyMessage(). Daemon RPC
    // is `verifymessage <address> <signature> <message>`.
    verifyMessage: async function (address, message, signature) {
      try {
        const ok = await rpc('verifymessage', [address, signature, message]);
        dispatch('bridge', 'verifyMessageResult', !!ok);
        return { error_msg: ok ? '' : 'Signature did not verify.' };
      } catch (e) {
        logRpcError('verifymessage', e);
        dispatch('bridge', 'verifyMessageResult', false);
        return { error_msg: e.message || String(e) };
      }
    },
    // TransactionDesc::toHTML of the row, as 4.4.1 showed it; the id is the
    // row's "txid-idx".
    transactionDetails: async function (id) {
      try {
        const r = await rpc('gettransactiondesc', [id]);
        dispatch('bridge', 'transactionDetailsResult', (r && r.html) || '');
      } catch (e) {
        logRpcError('gettransactiondesc', e);
        const esc = String((e && e.message) || e).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
        dispatch('bridge', 'transactionDetailsResult', '<div class="tx-desc-error">Error loading transaction: ' + esc + '</div>');
      }
    },

    // --- send flow, as 4.4.1's SpectreBridge: addRecipient queues,
    // sendCoins confirms and sends them all as one transaction through the
    // daemon's sendcoins, which makes 4.4.1's checks and gives its messages.
    //   txnType 0 public->public, 1 public->private,
    //           2 private->private, 3 private->public
    addRecipient: function (address, label, narration, amount, txnType) {
      pendingRecipients.push({
        address, label: label || '', narration: narration || '',
        amount: Math.round(Number(amount) || 0), txnType: Number(txnType) || 0,
      });
      dispatch('bridge', 'addRecipientResult', true);
    },
    sendCoins: async function (useCoinControl, changeAddress) {
      const queue = pendingRecipients.splice(0);
      if (queue.length === 0) { dispatch('bridge', 'sendCoinsResult', false); return; }
      const fail = async (message) => {
        if (message) await showSendError(message);
        dispatch('bridge', 'sendCoinsResult', false);
      };
      // GetRingSizeMinMax(): since fork V3 the only ring size is 10.
      const RING_SIZE = 10;
      const fromPrivate = (r) => r.txnType === 2 || r.txnType === 3;
      if (queue.some((r) => fromPrivate(r) !== fromPrivate(queue[0])))
        return fail('Input types must match for all recipients.');

      const amt = (r) => formatAmount(r.amount) + ' ALIAS';
      const lines = queue.map((r) => {
        const dest = `${r.label} (${r.address})`;
        switch (r.txnType) {
          case 1: return `${amt(r)} from public to private, using address ${dest}`;
          case 2: return `${amt(r)} from your private balance, ring size ${RING_SIZE}, to ${dest}`;
          case 3: return `${amt(r)} from private to public, ring size ${RING_SIZE}, using address ${dest}`;
          default: return `${amt(r)} from your public balance to ${dest}`;
        }
      });
      const isConversion = queue.length === 1 && (queue[0].txnType === 1 || queue[0].txnType === 3);
      const message = (isConversion ? 'Are you sure you want to convert ' : 'Are you sure you want to send ')
        + lines.join(' and ') + '?';
      if (!await confirmDialog('Confirm send coins', message, { queue })) return fail();

      let coinControl = null;
      if (useCoinControl) {
        const state = await window.aliasBridge.coinControlGet();
        coinControl = { inputs: state.selected, change: changeAddress || '' };
      }
      const recipients = queue.map((r) => ({
        address: r.address, amount: r.amount / 1e8, narration: r.narration, type: r.txnType,
      }));
      try {
        await withUnlock(async () => {
          let maxfee = 0;
          for (;;) {
            const r = await rpc('sendcoins', [recipients, coinControl, { maxfee }]);
            if (!r || r.needfee === undefined) return r;
            // SpectreGUI::askFee: only a fee above the one set in Options.
            const ask = 'To process this transaction, a fee of ' + formatAmount(r.needfee) +
              ' ALIAS will be charged to support the network. Do you want to submit the transaction?';
            if (!await confirmDialog('Confirm transaction fee', ask, { fee: r.needfee })) throw new Error('cancelled');
            maxfee = r.needfee;
          }
        });
      } catch (e) {
        logRpcError('sendcoins', e);
        return fail(e && e.message === 'cancelled' ? '' : String((e && e.message) || e));
      }
      // As 4.4.1: the labels typed go to the address book, the coin
      // selection is used up, and success is announced. Not setaccount:
      // relabelling an address with it can create a new own address.
      for (const r of queue) {
        if (!r.label) continue;
        try { await rpc('addressbook', ['label', r.address, r.label]); }
        catch (e) { logRpcError('addressbook label', e); }
      }
      if (window.aliasBridge.coinControlSelect) {
        await window.aliasBridge.coinControlSelect([]);
        await window.aliasBridge.coinControlPay([]);
      }
      await showMessage('Send Coins', 'Transaction successfully created.');
      dispatch('bridge', 'sendCoinsResult', true);
    },

    // --- generic catch-all ---
    //
    // Four observed shapes:
    //   userAction("aboutClicked")              — string action name
    //   userAction(["clearRecipients"])         — array, first element is action name
    //   userAction({command: ["foo", arg1, ..]}) — explicit RPC pass-through
    //
    // The named string/array actions are UI-side directives. A few of them
    // map to the original Qt's AskPassphraseDialog — handle those by opening
    // our passphrase modal. Everything else is a noop (the UI handles its own
    // state in the Electron port).
    userAction: async function (action) {
      const name = typeof action === 'string' ? action
                 : Array.isArray(action) ? action[0]
                 : null;
      if (name === 'encryptWallet')     return await actionEncryptWallet();
      if (name === 'changePassphrase')  return await actionChangePassphrase();
      if (name === 'toggleLock')        return await actionToggleLock();
      if (name === 'aboutClicked')      { if (window.aliasBridge && window.aliasBridge.openAbout) window.aliasBridge.openAbout(); return; }
      if (name === 'aboutQtClicked')    return;  // Qt-specific; no equivalent on Electron
      if (name === 'backupWallet')      { if (window.aliasBridge && window.aliasBridge.backupWallet) window.aliasBridge.backupWallet(); return; }
      if (name === 'debugClicked')      { if (window.aliasBridge && window.aliasBridge.openDebug) window.aliasBridge.openDebug(); return; }
      if (name === 'clearRecipients')   { pendingRecipients.length = 0; return; }
      // The UI's Options save flow calls userAction({optionsChanged: {...}}).
      // Full persistence (daemon-side RPCs + electron-store) is a TODO;
      // for now stash the changes on bridge.info.options so the values
      // round-trip within the session, and acknowledge the call cleanly.
      if (action && typeof action === 'object' && action.optionsChanged) {
        if ('RowsPerPage' in action.optionsChanged) {
          action.optionsChanged.RowsPerPage = rowsPerPage(action.optionsChanged.RowsPerPage);
        }
        const langChanged = Object.prototype.hasOwnProperty.call(action.optionsChanged, 'Language');
        bridge.info.options = Object.assign(bridge.info.options || {}, action.optionsChanged);
        try {
          if (window.aliasBridge && window.aliasBridge.setOptions) {
            await window.aliasBridge.setOptions(action.optionsChanged);
          }
        } catch (_) {}
        if (typeof bridge.getOptions === 'function') bridge.getOptions();
        if (langChanged) {
          // Matches the original Qt's QMessageBox::warning when the locale
          // changes — strings are baked in at startup.
          if (window.aliasBridge && window.aliasBridge.showAlert) {
            window.aliasBridge.showAlert('Please restart wallet', 'The used language has changed.\nPlease restart the wallet!');
          } else {
            window.alert('Please restart wallet\n\nThe used language has changed.\nPlease restart the wallet!');
          }
        }
        return;
      }
      if (typeof action === 'string') return;
      if (Array.isArray(action)) return;
      if (action && Array.isArray(action.command)) {
        const [method, ...params] = action.command;
        return await rpc(method, params);
      }
      console.warn('[shim] userAction: unsupported action shape', action);
    },

    // --- mnemonic / extkey: the daemon's walletmanagement command returns
    // the same maps 4.4.1's SpectreBridge emitted, error_msg included.
    // The setters also return that map, which the page awaits.
    getNewMnemonic: function (passphrase, language) {
      return walletManagement('getNewMnemonicResult', ['newmnemonic', passphrase || '', parseInt(language, 10) || 1]);
    },
    importFromMnemonic: function (mnemonic, passphrase, label, bip44, scanFromTime) {
      return walletManagement('importFromMnemonicResult',
        ['importmnemonic', mnemonic || '', passphrase || '', label || '', !!bip44, Number(scanFromTime) || 0], true);
    },
    extKeyAccList: function () { return walletManagement('extKeyAccListResult', ['accountlist']); },
    extKeyList:    function () { return walletManagement('extKeyListResult', ['keylist']); },
    extKeySetDefault: function (id) { return walletManagement('extKeySetDefaultResult', ['setdefault', id || '']); },
    extKeySetMaster:  function (id) { return walletManagement('extKeySetMasterResult', ['setmaster', id || '']); },
    extKeySetActive:  function (id, active) {
      return walletManagement('extKeySetActiveResult', ['setactive', id || '', String(active)]);
    },

    // --- Open the standalone Coin Control window (Send page button calls
    // bridge.openCoinControl() directly).
    openCoinControl: function () {
      if (window.aliasBridge && window.aliasBridge.openCoinControl) window.aliasBridge.openCoinControl();
    },

    // The Send page's total, for the Coin Control fee and change labels
    // (CoinControlDialog::payAmounts).
    updateCoinControlAmount: async function (amount) {
      await window.aliasBridge.coinControlPay([Math.round(Number(amount) || 0)]);
      updateCoinControlLabels();
    },
  };

  // ---------- optionsModel / walletModel ----------
  //
  // Original Qt exposed these as separate channel.objects.*. The UI subscribes
  // to their signals (displayUnitChanged, balanceChanged, etc.). For now they
  // are signal-only — emit on the proxy and the UI will pick up.

  const optionsModel = {
    // UI may read these synchronously; provide safe defaults.
    displayUnit:        0,    // 0 = ALIAS (full coin)
    reserveBalance:     0,
    rowsPerPage:        10,
    visibleTransactions: [],
  };

  const walletModel = {
    encryptionStatus: 0,  // 0 = Unencrypted (see WalletModel::EncryptionStatus)
    balance:          0,
  };

  // ---------- channel object registry & dispatch ----------

  const proxies = {
    bridge:       withSignalProxy(bridge),
    optionsModel: withSignalProxy(optionsModel),
    walletModel:  withSignalProxy(walletModel),
  };

  // dispatch('bridge', 'emitTransactions', ...args)
  function dispatch(objName, signalName /*, ...args */) {
    const proxy = proxies[objName];
    if (!proxy) return;
    const args = Array.prototype.slice.call(arguments, 2);
    const sig = proxy[signalName];
    if (sig && typeof sig._emit === 'function') sig._emit.apply(null, args);
  }

  // Expose for the bridge methods to call (or for the Electron main process
  // to push signals into the renderer via a future ipcRenderer.on hook).
  // Tests can also stub askPassphraseOverride / confirmSendOverride here.
  window.__aliasShim = {
    dispatch, proxies,
    translations: null,           // { 'English text': 'Translated text', ... }
  };

  // The Send page's Coin Control labels, as CoinControlDialog::updateLabels
  // sent them: on every selection change and every amount change.
  async function updateCoinControlLabels() {
    try {
      const state = await window.aliasBridge.coinControlGet();
      const l = await rpc('coincontrol', ['labels', state.selected, state.payAmounts]);
      dispatch('bridge', 'emitCoinControlUpdate', l.quantity, l.amount, l.fee, l.afterfee,
        l.bytes, l.priority, l.low, l.change);
    } catch (e) { logRpcError('coincontrol labels', e); }
  }
  if (window.aliasBridge && window.aliasBridge.onCoinControlChanged)
    window.aliasBridge.onCoinControlChanged(updateCoinControlLabels);

  // ---------- QWebChannel API surface ----------

  function QWebChannel(transport, callback) {
    const channel = { objects: proxies };
    setTimeout(function () {
      try { callback(channel); }
      catch (e) { console.error('[shim] QWebChannel callback threw', e); }
    }, 0);
  }

  window.QWebChannel = QWebChannel;
  // Some UI code references qt.webChannelTransport — make it harmless.
  window.qt = window.qt || { webChannelTransport: { send: function () {}, onmessage: null } };

  // ---------- WebSocket interception ----------
  //
  // The original UI does:
  //
  //     var socket = new WebSocket("ws://127.0.0.1:52471/?token=...");
  //     socket.onopen = function () { new QWebChannel(socket, cb); };
  //
  // ...because the C++ side ran a QtWebChannel WebSocket server. Electron
  // doesn't run one, so the connection would never open. Intercept WebSocket
  // calls to ws://127.0.0.1 and return a stub that fires onopen immediately.
  // QWebChannel's transport is ignored by our shim anyway.

  const OrigWebSocket = window.WebSocket;
  window.WebSocket = function FakeWebSocket(url) {
    const isLoopback = typeof url === 'string' && /^ws:\/\/127\.0\.0\.1[:/]/.test(url);
    if (!isLoopback) return new OrigWebSocket(url);
    // Some libraries (Pace.js) wrap WebSocket and call .addEventListener on
    // the returned instance — provide a full minimal API surface. Also note:
    // Pace.js loads AFTER this shim and wraps window.WebSocket, so its
    // wrapper sees our FakeWebSocket as the "real" one.
    const listeners = { open: [], close: [], error: [], message: [] };
    const self = {
      url: url,
      readyState: 0,
      onopen: null, onclose: null, onerror: null, onmessage: null,
      send:  function () {},
      close: function () {
        self.readyState = 3;
        const ev = { code: 1000, reason: 'shim' };
        if (self.onclose) self.onclose(ev);
        listeners.close.forEach((fn) => { try { fn(ev); } catch (e) { console.error(e); } });
      },
      addEventListener:    function (type, fn) { if (listeners[type]) listeners[type].push(fn); },
      removeEventListener: function (type, fn) { if (listeners[type]) { const i = listeners[type].indexOf(fn); if (i >= 0) listeners[type].splice(i, 1); } },
      dispatchEvent:       function () { return true; },
    };
    setTimeout(function () {
      self.readyState = 1;
      const ev = {};
      if (self.onopen) self.onopen(ev);
      listeners.open.forEach((fn) => { try { fn(ev); } catch (e) { console.error(e); } });
    }, 0);
    return self;
  };

  // ---------- background pollers ----------
  //
  // Replace Qt's C++ side which polled the daemon and emit'd signals into JS.
  // Three loops: connections and sync progress every SYNC_MS, getinfo for
  // balances, lock and staking every STATUS_MS, and transactions + addresses
  // every POLL_MS. A new block at the tip also runs the other two at once.
  // SYNC_MS matches 4.4.x's MODEL_UPDATE_DELAY (guiconstants.h); its calls
  // skip the daemon's main lock, so polling them this often is cheap.

  const SYNC_MS = 500;
  const STATUS_MS = 5000;
  const POLL_MS = 8000;

  // One row of the transaction table, from the daemon's
  // listtransactionrecords, which ports 4.4.1's TransactionRecord and
  // TransactionTableModel; these are the fields TransactionModel::
  // addTransaction sent to the UI.
  function recordRow(r) {
    return {
      id:      r.id,
      tt:      r.tooltip,
      c:       r.depth,
      s:       r.decoration,
      s_i:     r.status,
      d:       r.time,
      d_s:     r.time ? formatDateTime(r.time * 1000) : '',
      t:       r.type_short,
      t_i:     r.type,
      t_l:     r.type_label,
      ad_c:    r.address_color,
      ad:      r.address,
      ad_l:    rebrandLabel(r.label || ''),
      ad_d:    rebrandLabel(r.address_display || ''),
      n:       r.narration || '',
      am_c:    r.amount_color,
      am:      r.amount,
      am_d:    r.amount_display,
      am_curr: r.currency,
      am_unit: 0,
    };
  }


  // Map getinfo.unlocked_until → WalletModel::EncryptionStatus enum.
  //   0 = Unencrypted, 1 = Unlocked, 2 = Locked
  function encStatusFromInfo(info) {
    if (info == null || info.unlocked_until === undefined) return 0;
    return info.unlocked_until > 0 ? 1 : 2;
  }

  // Port of SpectreGUI::updateStakingIcon (spectregui.cpp:1090-1140).
  //
  // ACTIVE state (fIsStaking && nWeight): rich tooltip with weight, network
  // weight, and the estimated time to the next reward.
  //
  // INACTIVE state: 7-level priority chain (we skip thin-mode since we run
  // full-node only):
  //   1. !enabled            -> "Not staking, staking is disabled"
  //   2. wallet locked       -> "Not staking because wallet is locked"
  //   3. no peers            -> "Not staking because wallet is offline"
  //   4. initial block dl    -> "Not staking because wallet is syncing"
  //   5. !fIsStaking         -> "Initializing staking..."
  //   6. !nWeight            -> "Not staking because you don't have mature coins"
  //   7. otherwise           -> "Not staking"
  //
  // stakingInfo: result of `getstakinginfo` (may be null on early/transient).
  // syncedToTip: true when the chain is at the peer tip (proxy for !IBD).
  function formatEta(secs) {
    if (secs < 60)            return secs + ' second(s)';
    if (secs < 60 * 60)       return Math.floor(secs / 60) + ' minute(s), ' + (secs % 60) + ' second(s)';
    if (secs < 24 * 60 * 60)  return Math.floor(secs / 3600) + ' hour(s), ' + Math.floor((secs % 3600) / 60) + ' minute(s)';
    return Math.floor(secs / 86400) + ' day(s), ' + Math.floor((secs % 86400) / 3600) + ' hour(s)';
  }
  function applyStakingStateToDOM(info, encStatus, stakingInfo, syncedToTip) {
    const $icon = $('#stakingIcon');
    if (!$icon.length || !info) return;

    const enabled    = stakingInfo ? !!stakingInfo.enabled : true;
    const staking    = stakingInfo ? !!stakingInfo.staking : false;
    const weight     = stakingInfo ? (Number(stakingInfo.weight) || 0)
                                   : (Number(info.stakeweight) || 0);
    const netWeight  = stakingInfo ? (Number(stakingInfo.netstakeweight) || 0) : 0;
    const expEtaRaw  = stakingInfo ? (Number(stakingInfo.expectedtime) || 0) : 0;

    if (staking && weight > 0) {
      $icon.removeClass('not-staking').addClass('staking');
      // Original divides weight & netWeight by COIN before display.
      const w  = Math.floor(weight     / 1e8);
      const nw = Math.floor(netWeight  / 1e8);
      // Original formula: nEstimateTime = GetTargetSpacing * netWeight / weight.
      // Daemon already returns `expectedtime` in seconds, so use that directly.
      const eta = expEtaRaw > 0 ? formatEta(expEtaRaw) : 'unknown';
      $icon.attr('data-title',
        'Staking.<br/>' +
        'Your weight is ' + w + '<br/>' +
        'Network weight is ' + nw + '<br/>' +
        'Average time between rewards is ' + eta);
      return;
    }

    $icon.addClass('not-staking').removeClass('staking');
    let why;
    if      (!enabled)                                 why = 'Not staking, staking is disabled';
    else if (encStatus === 2)                          why = 'Not staking because wallet is locked';
    else if ((Number(info.connections) || 0) === 0)    why = 'Not staking because wallet is offline';
    else if (!syncedToTip)                             why = 'Not staking because wallet is syncing';
    else if (!staking)                                 why = 'Initializing staking...';
    else if (weight === 0)                             why = 'Not staking because you don\'t have mature coins';
    else                                               why = 'Not staking';
    $icon.attr('data-title', why);
  }

  // Port of SpectreGUI::setNumConnections. Updates the connections icon
  // (uses one of assets/svg/connection-N.svg up to N=12), the overlay text
  // count, and the "Checking wallet state with network" syncing spinner.
  function applyConnectionStateToDOM(connections) {
    const $icon = $('#connectionsIcon');
    const $txt  = $('#connectionsIconText');
    if (!$icon.length) return;
    const actual = Number(connections) || 0;
    const svgIdx = Math.max(0, Math.min(12, actual));
    $icon.attr('src', 'assets/svg/connection-' + svgIdx + '.svg');
    $icon.attr('data-title', actual + ' active connection(s) to ALIAS network');
    if (connections > 0) {
      $icon.removeClass('fa-spin');
      $txt.text(String(connections)).removeClass('none');
    } else {
      $icon.addClass('fa-spin');
      $txt.addClass('none');
    }
  }
  // Port of SpectreGUI::setNumBlocks (spectregui.cpp:565-679):
  //   "Up to date" / synced.svg ONLY when ALL three hold:
  //     1. count >= nTotalBlocks         (our blocks >= peer-reported tip)
  //     2. secs < 30*60                  (last block age < 30 minutes)
  //     3. nNodeState != NS_GET_FILTERED_BLOCKS  (we ignore — full node)
  //   Otherwise: spinner + percentage label.
  // GetNumBlocksOfPeers() in original (main.cpp:2031-2034):
  //   return max(cPeerBlockCounts.median(), Checkpoints::GetTotalBlocksEstimate())
  // where cPeerBlockCounts is a rolling median (size 5) of peers' nChainHeight
  // (exposed via getpeerinfo as "chainheight"), and the checkpoint estimate is
  // the highest hardcoded checkpoint height from checkpoints.cpp.
  const CHECKPOINT_ESTIMATE = 1245000; // checkpoints.cpp mainnet last entry
  let lastPeerHeight = 0;
  let lastTipBlockTime = 0;  // unix seconds of our current chain tip
  let lastTipKnownHash = '';
  let lastTipHeight = -1;    // block count when the tip time was last read
  let lastCaughtUp = false;  // last applySyncStateToDOM: at the peers' height

  function medianOf(arr) {
    if (!arr.length) return 0;
    const s = arr.slice().sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : Math.floor((s[m - 1] + s[m]) / 2);
  }

  // getblock waits for the daemon's main lock, which a sync holds for long
  // stretches. Not awaited by the sync icon, so the block count keeps moving;
  // the "last block" age catches up when this returns.
  let tipTimePending = false;
  async function refreshTipBlockTime() {
    if (tipTimePending) return;
    tipTimePending = true;
    try {
      const tipHash = await rpc('getbestblockhash', []);
      if (tipHash && tipHash !== lastTipKnownHash) {
        const blk = await rpc('getblock', [String(tipHash)]);
        if (blk && Number(blk.time)) {
          lastTipKnownHash = tipHash;
          lastTipBlockTime = Number(blk.time);
        }
      }
    } catch (_) { /* tolerate */ }
    finally { tipTimePending = false; }
  }

  // Returns the syncedToTip flag so callers (staking icon) can use the same
  // judgement without re-deriving it.
  function ageText(secs) {
    if (secs <= 0)            return '';
    if (secs < 60)            return secs + ' second(s) ago';
    if (secs < 60 * 60)       return Math.floor(secs / 60) + ' minute(s) ago';
    if (secs < 24 * 60 * 60)  return Math.floor(secs / 3600) + ' hour(s) ago';
    return Math.floor(secs / 86400) + ' day(s) ago';
  }
  // Returns null while there are no peers: the state is unknown then.
  async function applySyncStateToDOM(info) {
    const $sync = $('#syncingIcon');
    const $syncTxt = $('#syncingIconText');
    if (!$sync.length) return false;
    const blocks = Number(info && info.blocks) || 0;
    const peers  = Number(info && info.connections) || 0;

    // spectregui.cpp:571-577: without peers the icon is hidden. Showing it
    // judged the tip against the checkpoint alone and put up "Up to date".
    if (peers === 0) {
      $sync.addClass('none');
      $syncTxt.addClass('none');
      return null;
    }
    $sync.removeClass('none');

    // Discover peer tip (= nTotalBlocks in original). Match
    // main.cpp:2031-2034: median of peer chain heights, floored at the
    // hardcoded checkpoint estimate. peerMedian recomputes each tick so
    // the % falls if peers really do report a lower tip.
    let peerMedian = 0;
    if (peers > 0) {
      try {
        const peerList = await rpc('getpeerinfo', []);
        if (Array.isArray(peerList) && peerList.length > 0) {
          // rpcnet.cpp:93 emits "chainheight" — fall back to legacy field
          // names for forks that renamed it.
          const heights = peerList
            .map(p => Number(p.chainheight) || Number(p.startingheight) || Number(p.synced_headers) || 0)
            .filter(h => h > 0);
          peerMedian = medianOf(heights);
        }
      } catch (_) {}
    }
    const nTotalBlocks = Math.max(peerMedian, CHECKPOINT_ESTIMATE);
    // lastPeerHeight is a high-water mark used only as a fallback when
    // peers temporarily drop to 0; the live nTotalBlocks drives the %.
    if (nTotalBlocks > lastPeerHeight) lastPeerHeight = nTotalBlocks;
    // Refresh our tip block time (= clientModel->getLastBlockDate()).
    // Only a new block changes the tip time; getbestblockhash waits for the
    // main lock, so it is not asked on every tick.
    if (!tipTimePending && (blocks !== lastTipHeight || !lastTipBlockTime)) {
      lastTipHeight = blocks;
      refreshTipBlockTime();
    }

    const denom    = nTotalBlocks > 0 ? nTotalBlocks : lastPeerHeight;
    const haveTip  = denom > 0;
    // "Up to date" predicate (spectregui.cpp:667-668): caught up AND last
    // block age < 30 min.
    const caughtUp = haveTip && blocks >= denom;
    lastCaughtUp = caughtUp;
    const nowSecs  = Math.floor(Date.now() / 1000);
    const secsSinceTip = lastTipBlockTime > 0 ? Math.max(0, nowSecs - lastTipBlockTime) : Infinity;
    const recent   = secsSinceTip < 30 * 60;

    const synced = caughtUp && recent;

    // Build the rich multi-line tooltip exactly as the original does
    // (spectregui.cpp:603-733). Header is "Up to date" or "Catching up..."
    // followed by the descriptive body.
    // At or past the peers' height there is nothing left to count, so 4.4.x
    // shows the plain block count (and a spinner while the tip is old)
    // instead of "~0 remaining" and over 100% done.
    let tooltip;
    if (synced) {
      tooltip = 'Up to date<br>Downloaded ' + blocks + ' block(s) of transaction history.';
    } else if (caughtUp) {
      tooltip = 'Catching up...<br>Downloaded ' + blocks + ' block(s) of transaction history.';
    } else {
      const remaining   = Math.max(0, denom - blocks);
      const pctForLabel = denom > 0 ? (blocks / (denom * 0.01)) : 0;
      tooltip = 'Catching up...<br>'
              + 'Synchronizing with network...<br>'
              + '~' + remaining + ' block(s) remaining<br>'
              + 'Downloaded ' + blocks + ' of ' + denom
              + ' blocks of transaction history (' + pctForLabel.toFixed(3) + '% done).';
    }
    if (secsSinceTip > 0 && Number.isFinite(secsSinceTip)) {
      tooltip += '<br>Last received block was generated ' + ageText(secsSinceTip) + '.';
    }

    if (synced) {
      $sync.attr('src', 'assets/svg/synced.svg').removeClass('fa-spin syncing');
      $syncTxt.removeClass('syncing').addClass('none').text('');
      $sync.attr('data-title', tooltip);
    } else if (haveTip && !caughtUp) {
      // Verbatim from SpectreGUI::setNumBlocks (spectregui.cpp:691-710):
      //   build a data-URI SVG with a 30%-opacity background ring + an
      //   orange progress arc. stroke-dasharray length = pct * 2πr / 100
      //   with r=29 (=> 182.2124). Clamp pct to [2.5, 95] so the arc is
      //   visible at extremes.
      // Verbatim from spectregui.cpp:606 — nPercentageDone = count / (nTotalBlocks * 0.01f)
      const pctRaw  = Math.max(0, Math.min(100, blocks / (denom * 0.01)));
      const svgPct  = pctRaw < 2.5 ? 2.5 : pctRaw > 95 ? 95 : pctRaw;
      const dashLen = (svgPct * 182.2124 / 100).toFixed(4);
      const svgRaw =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">'
        +   '<circle cx="32" cy="32" r="29" fill="none" stroke="#F38220" stroke-opacity="0.3" stroke-width="5"/>'
        +   '<circle cx="32" cy="32" r="29" fill="none" stroke="#F38220" stroke-width="5" '
        +     'stroke-dasharray="' + dashLen + ' 182.2124" transform="rotate(-90 32 32)" />'
        + '</svg>';
      const svg = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgRaw);
      $sync.attr('src', svg).removeClass('fa-spin').addClass('syncing');
      // Label: <10 → one decimal place ("0.5%"), else floor integer.
      const pctText = (pctRaw < 10 ? (Math.floor(pctRaw * 10) / 10).toFixed(1)
                                   : String(Math.min(99, Math.floor(pctRaw)))) + '%';
      $syncTxt.text(pctText).removeClass('none').addClass('syncing');
      $sync.attr('data-title', tooltip);
    } else {
      // No tip estimate yet, or caught up with an old tip: spinner, no %.
      $sync.attr('src', 'assets/svg/spinner.svg').addClass('fa-spin').removeClass('syncing');
      $syncTxt.removeClass('syncing').addClass('none').text('');
      $sync.attr('data-title', haveTip ? tooltip : 'Synchronizing with network...');
    }
    return synced;
  }

  // Port of SpectreGUI::setEncryptionStatus — directly manipulates DOM
  // classes that the original C++ side touched via Qt's WebElement helper.
  // Drives the top-right encryption icon + sidebar menu visibility.
  function applyEncryptionStateToDOM(status, stakingOnly) {
    const $icon          = $('#encryptionIcon');
    const $encryptBtn    = $('#encryptWallet');
    const $encryptMenu   = $('.encryptWallet');
    const $changePass    = $('#changePassphrase');
    const $toggleLock    = $('#toggleLock');
    const $toggleLockIco = $('#toggleLockIcon');
    if (!$icon.length) return;

    if (status === 0) {                      // Unencrypted
      $icon.addClass('none');
      $changePass.addClass('none');
      $toggleLock.addClass('none');
      $encryptMenu.removeClass('none');
      return;
    }
    if (status === 1) {                      // Unlocked
      $encryptMenu.addClass('none');
      $icon.removeClass('none').removeClass('encryption');
      $toggleLockIco.removeClass('fa-unlock').removeClass('fa-unlock-alt').addClass('fa-lock');
      if (stakingOnly) {
        $icon.attr('data-title', 'Wallet is <b>encrypted</b> and currently <b>unlocked</b> for staking only')
             .removeClass('no-encryption').addClass('encryption-stake');
      } else {
        $icon.attr('data-title', 'Wallet is <b>encrypted</b> and currently <b>unlocked</b>')
             .removeClass('encryption-stake').addClass('no-encryption');
      }
      $encryptBtn.addClass('none');
      $changePass.removeClass('none');
      $toggleLock.removeClass('none');
      return;
    }
    if (status === 2) {                      // Locked
      $icon.removeClass('none').removeClass('no-encryption').removeClass('encryption-stake').addClass('encryption');
      $toggleLockIco.removeClass('fa-lock').addClass('fa-unlock-alt');
      $icon.attr('data-title', 'Wallet is <b>encrypted</b> and currently <b>locked</b>');
      $encryptBtn.addClass('none');
      $encryptMenu.addClass('none');
      $changePass.removeClass('none');
      $toggleLock.removeClass('none');
    }
  }

  // Load a translation map if a non-English locale is selected. Looks at
  // bridge.info.options.Language (set by Options page) or navigator.language.
  async function maybeLoadTranslations() {
    if (!window.aliasBridge || !window.aliasBridge.loadTranslation) return;
    const fromOpts = (bridge.info.options && bridge.info.options.Language) || '';
    const fromNav  = (navigator.language || '').replace('-', '_');
    const locale = fromOpts || fromNav;
    if (!locale || locale === 'en' || locale.startsWith('en_')) return;
    try {
      const map = await window.aliasBridge.loadTranslation(locale);
      if (map) {
        window.__aliasShim.translations = map;
        // Re-run translateStrings if the UI defined it (will dispatch updateElement
        // for each .translate element it iterates).
        if (typeof translateStrings === 'function') translateStrings();
      }
    } catch (_) {}
  }
  setTimeout(maybeLoadTranslations, 500);

  // alias: URI handling — mirrors SpectreGUI::handleURI. Parses
  // alias:<address>?amount=X&label=Y&narration=Z and dispatches
  // emitReceipient so the UI navigates to Send and pre-fills the first
  // recipient row.
  function parseAliasUri(uri) {
    if (typeof uri !== 'string' || !uri.startsWith('alias:')) return null;
    const rest = uri.slice(6).replace(/^\/\//, '');
    const qIdx = rest.indexOf('?');
    const address = qIdx === -1 ? rest : rest.slice(0, qIdx);
    const query   = qIdx === -1 ? '' : rest.slice(qIdx + 1);
    const params = {};
    for (const pair of query.split('&')) {
      if (!pair) continue;
      const [k, v] = pair.split('=');
      params[decodeURIComponent(k)] = v == null ? '' : decodeURIComponent(v.replace(/\+/g, ' '));
    }
    if (!address) return null;
    return {
      address,
      label:     params.label     || '',
      narration: params.narration || params.message || '',
      amount:    parseFloat(params.amount || '0') || 0,
    };
  }
  function handleAliasUri(uri) {
    const r = parseAliasUri(uri);
    if (!r) return;
    // Original ALIAS passed amount as int64 satoshis (CAmount). The UI's
    // send.js divides by 1E8 to display. Convert from ALIAS units in the
    // URI accordingly.
    const amountSats = Math.round(r.amount * 1e8);
    dispatch('bridge', 'emitReceipient', r.address, r.label, r.narration, amountSats);
    dispatch('bridge', 'triggerElement', '#navitems a[href=#send]', 'click');
  }
  if (window.aliasBridge && window.aliasBridge.onUriOpen) {
    window.aliasBridge.onUriOpen(handleAliasUri);
  }
  // Drag-drop onto the renderer DOM — accept text/uri-list of alias: URIs.
  window.addEventListener('dragover', (e) => { e.preventDefault(); });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    const dt = e.dataTransfer;
    if (!dt) return;
    const text = dt.getData('text/uri-list') || dt.getData('text/plain') || '';
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith('alias:')) handleAliasUri(line.trim());
    }
  });
  // Expose for tests.
  window.__aliasShim = window.__aliasShim || {};
  window.__aliasShim.handleAliasUri = handleAliasUri;
  window.__aliasShim.parseAliasUri  = parseAliasUri;

  // Start polling on bridge-ready (proper path) OR a 1.5 s fallback —
  // whichever fires first. The UI's connectSignals() calls many .connect()
  // methods on page objects; if any one throws, jsReady() never runs and
  // bridge-ready never fires. The fallback ensures the status icons,
  // balance, address book, and tx list still update even when the
  // upstream UI's init chain is broken. It counts from the load event: on a
  // slow first start the page's scripts took longer than 1.5 s, and addresses
  // sent before connectSignals() were lost and never sent again.
  let pollStarted = false;
  function ensurePollStarted(reason) {
    if (pollStarted) return;
    pollStarted = true;
    console.log('[shim] starting poll loop (' + reason + ')');
    onBridgeReady();
  }
  window.addEventListener('alias:bridge-ready', function () { ensurePollStarted('bridge-ready'); });
  window.addEventListener('load', function () {
    setTimeout(function () { ensurePollStarted('fallback-timeout'); }, 1500);
  });

  function onBridgeReady() {
    const seenTxids = new Set();
    // address -> { pubkey } from validateaddress, asked once per address.
    const addressInfo = new Map();
    // The first poll loads the whole history, as 4.4.x listed it. Later polls
    // take only the newest entries: that covers every status still changing
    // (a stake matures after 450 blocks, about 12 h), and the UI's merge
    // compares each new entry with every stored one, so resending a 12k
    // history every poll would stall it.
    let historyLoaded = false;
    const TX_ALL = 1000000000;
    const TX_RECENT = 200;
    // 4.4.x re-read every row's status on each block. A poll reads only the
    // newest rows, so it reads as far back as the oldest row whose status can
    // still change (unconfirmed, confirming, immature), or a stake would
    // freeze at "Immature" once newer rows pushed it out of the window.
    const PENDING_STATUS = new Set([4, 5, 7]);
    const pendingIds = new Set();
    let txWindow = TX_RECENT;
    let lastEncStatus = '';  // encryption status, plus 's' when unlocked for staking only

    // Blank the RESERVED balance row at startup. The UI's formatValue clears
    // a cell when value === 0 and showZero is false, so dispatching
    // reserveBalanceChanged(0) once removes the static "0.00" placeholder
    // text from the HTML. The original v4.4.0 wallet did this implicitly via
    // optionsModel init.
    dispatch('optionsModel', 'reserveBalanceChanged', 0);

    // On a large wallet one poll can outlast POLL_MS; overlapping polls would
    // pile up RPC calls and renderer work. Addresses and transactions poll
    // apart, so a slow history does not keep the address list empty.
    function oneAtATime(fn) {
      let busy = false;
      return async function () {
        if (busy) return;
        busy = true;
        try { await fn(); } finally { busy = false; }
      };
    }
    const pollAddresses = oneAtATime(addressesOnce);
    const pollTransactions = oneAtATime(transactionsOnce);
    function poll() { pollAddresses(); pollTransactions(); }

    // Balances and the top-right icons run on their own loop. Inside the
    // poll they waited for the transaction and address calls, which are slow
    // while the daemon syncs, so the sync progress stood still for minutes.
    let statusBusy = false;
    async function status() {
      if (statusBusy) return;
      statusBusy = true;
      try { await statusOnce(); } finally { statusBusy = false; }
    }

    async function statusOnce() {
      let info = null;
      try { info = await rpc('getinfo', []); }
      catch (_) {
        // Daemon RPC is down (e.g. mid-restart right after encryptwallet
        // returns to the wizard). Retry soon so the status icons pick up the
        // current state as soon as the daemon comes back up.
        setTimeout(status, 1500);
        return;
      }

      if (info) {
        if (info.version) bridge.info.build = info.version;
        walletModel.balance = info.balance;
        // updateBalance(balance, spectreBal, stake, spectreStake,
        //               unconfirmed, spectreUnconfirmed,
        //               immature, spectreImmature)
        // Daemon returns ALIAS-float; UI's unit.format expects satoshis (int64).
        const sat = (v) => Math.round((Number(v) || 0) * 1e8);
        dispatch('walletModel', 'balanceChanged',
          sat(info.balance_public),         sat(info.balance_private),
          sat(info.stake_public),           sat(info.stake_private),
          sat(info.unconfirmedbalance_public), sat(info.unconfirmedbalance_private),
          0, 0  // immature: not exposed in getinfo
        );
        const enc = encStatusFromInfo(info);
        const stakingOnly = enc === 1 && await isUnlockedForStakingOnly();
        const encKey = enc + (stakingOnly ? 's' : '');
        if (encKey !== lastEncStatus) {
          walletModel.encryptionStatus = enc;
          if (enc !== parseInt(lastEncStatus, 10)) dispatch('walletModel', 'encryptionStatusChanged', enc);
          applyEncryptionStateToDOM(enc, stakingOnly);
          lastEncStatus = encKey;
        }
        // getstakinginfo gives us the full priority chain + rich "Staking"
        // tooltip data. Tolerate failure — staking icon falls back to the
        // getinfo.stakeweight proxy if stakingInfo is null.
        let stakingInfo = null;
        try { stakingInfo = await rpc('getstakinginfo', []); } catch (_) {}
        applyStakingStateToDOM(info, enc, stakingInfo, syncedToTip);
        // Daemon's status-bar warning (chain warnings, version warnings, etc.)
        // is surfaced in #network-alert via networkAlert(text).
        dispatch('bridge', 'networkAlert', info.errors || '');
      }
    }

    // Connections and sync progress, every SYNC_MS. getblockcount,
    // getconnectioncount and getpeerinfo skip the daemon's main lock (5.1.0
    // daemons from Build76), so they answer while a sync holds it; getinfo
    // waits for it and for the whole wallet balance.
    let syncedToTip = null;
    let syncBusy = false;
    let lastBlocks = -1;
    async function syncTick() {
      if (syncBusy) return;
      syncBusy = true;
      try {
        const [connections, blocks] = await Promise.all([
          rpc('getconnectioncount', []), rpc('getblockcount', [])]);
        applyConnectionStateToDOM(connections);
        syncedToTip = await applySyncStateToDOM({ connections, blocks });
        // SpectreGUI::setNumBlocks (spectregui.cpp:678-684) hides the
        // .outofsync ribbons inside the "Up to date" branch.
        if (syncedToTip === true) $('.outofsync').hide();
        else if (syncedToTip === false) $('.outofsync').show();
        // 4.4.x updated balances and transactions on each new block. Only at
        // the tip: during a sync blocks arrive faster than these calls run.
        if (lastBlocks >= 0 && blocks !== lastBlocks && lastCaughtUp) { status(); poll(); }
        lastBlocks = blocks;
      } catch (_) { /* daemon down: status() retries and reports it */ }
      finally { syncBusy = false; }
    }

    async function addressesOnce() {
      // Populate the Receive + Address Book tabs by dispatching emitAddresses.
      // `addressbook list` is 4.4.1's AddressTableModel: own addresses go to
      // the Receive tab (type R), everyone else's to the Address Book (S),
      // private (stealth) ones included. A fresh wallet gets the two default
      // addresses, as the wizard of 4.4.x made them.
      try {
        // A failed call (e.g. a 30 s timeout while the daemon is busy after
        // an update) is not an empty wallet: creating the defaults then added
        // a second "Default Public/Private" to wallets that had them.
        let book = await rpc('addressbook', ['list']).catch(() => null);
        if (!Array.isArray(book)) throw new Error('no address list');
        let created = false;
        if (!book.some((r) => r.ismine && !r.stealth)) {
          try { await rpc('getnewaddress', ['Default Public']); created = true; } catch (_) {}
        }
        if (!book.some((r) => r.ismine && r.stealth)) {
          try { await rpc('getnewprivateaddress', ['Default Private']); created = true; } catch (_) {}
        }
        for (const r of book) {
          const renamed = r.ismine && DEFAULT_LABEL_RENAMES[r.label];
          if (!renamed) continue;
          try { await rpc('addressbook', ['label', r.address, renamed]); created = true; }
          catch (e) { logRpcError('addressbook label', e); }
        }
        if (created) book = await rpc('addressbook', ['list']);
        addressLabels.clear();
        for (const r of book) if (r.address) addressLabels.set(r.address, r.label || '');
        const rows = book.filter((r) => r.address && !HIDDEN_LABELS.includes(r.label || '') && !isMappingLabel(r.label || ''));

        // The public key column, for own public addresses (4.4.1 pubkeyForAddress).
        const unknown = rows.filter((r) => r.ismine && !r.stealth && !addressInfo.has(r.address));
        // 4 at a time: each takes an RPC thread, and more would leave none
        // for the status calls.
        for (let i = 0; i < unknown.length; i += 4) {
          await Promise.all(unknown.slice(i, i + 4).map(async (r) => {
            try {
              const v = await rpc('validateaddress', [r.address]);
              if (v && v.isvalid) addressInfo.set(r.address, { pubkey: pubkeyBase58(v.pubkey) });
            } catch (_) { /* asked again next poll */ }
          }));
        }
        const items = [];
        for (const r of rows) {
          const lbl = rebrandLabel(r.label || '');
          const info = addressInfo.get(r.address);
          items.push({
            address:     r.address,
            label:       lbl || '(no label)',
            label_value: lbl,
            pubkey:      r.stealth ? 'Stealth Address' : info ? info.pubkey : 'n/a',
            type:        r.ismine ? 'R' : 'S',
            at:          r.stealth ? 2 : 1,
          });
        }

        // Only new or changed entries go to the UI. Resending the full list
        // every poll kept a large wallet's renderer busy without a break.
        const changed = items.filter((it) => {
          const key = [it.label, it.label_value, it.pubkey, it.type].join('\n');
          if (sentAddresses.get(it.address) === key) return false;
          sentAddresses.set(it.address, key);
          return true;
        });
        if (changed.length > 0) dispatch('bridge', 'emitAddresses', changed);
      } catch (e) { /* best-effort */ }
    }

    async function transactionsOnce() {
      let txs = null;
      try { txs = await rpc('listtransactionrecords', [historyLoaded ? txWindow : TX_ALL, 0]); } catch (_) {}
      if (Array.isArray(txs)) {
        const translated = txs.map(recordRow);
        const listed = new Set(translated.map((t) => t.id));
        // Missing pending rows: read further back next time.
        const missing = [...pendingIds].some((id) => !listed.has(id));
        pendingIds.clear();
        let deepest = -1;
        translated.forEach((t, i) => { if (PENDING_STATUS.has(t.s_i)) { pendingIds.add(t.id); deepest = i; } });
        txWindow = missing ? txWindow * 2 : Math.max(TX_RECENT, deepest + 1 + 50);
        // First poll replaces the table with the whole history; later ones
        // merge the newest entries into it.
        dispatch('bridge', 'emitTransactions', translated, !historyLoaded);
        historyLoaded = true;
        // A row not seen before also goes to the overview's recent list and,
        // as SpectreGUI::incomingTransaction, to an OS notification when its
        // type is in the Notifications option -- but not while catching up.
        if (seenTxids.size > 0) {
          const notifications = (bridge.info.options && bridge.info.options.Notifications) || ['*'];
          for (const tx of translated) {
            if (seenTxids.has(tx.id)) continue;
            dispatch('bridge', 'transactionTableChanged', tx);
            if (!lastCaughtUp || !window.aliasBridge || !window.aliasBridge.notify) continue;
            if (notifications[0] !== '*' && !notifications.includes(tx.t_l)) continue;
            const sign = tx.am > 0 ? '+' : '';
            window.aliasBridge.notify(sign + formatAmount(tx.am) + ' ' + tx.t_l,
              'Address: ' + tx.ad_d + '\n' + (tx.n ? 'Note: ' + tx.n + '\n' : ''));
          }
        }
        for (const tx of translated) seenTxids.add(tx.id);
      }
    }

    syncTick();
    setInterval(syncTick, SYNC_MS);
    status();
    setInterval(status, STATUS_MS);
    poll();
    setInterval(poll, POLL_MS);
  }
})();
