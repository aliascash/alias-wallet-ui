// Coin Control, as 4.4.1's CoinControlDialog. The daemon's `coincontrol`
// command returns the coins (list) and the label numbers (labels), computed
// as 4.4.1 did; the selection is kept by the main process, so the Send page
// sees every change at once.
(function () {
  'use strict';
  const rowsEl = document.getElementById('rows');
  const menu = document.getElementById('menu');

  let groups = [];
  let selected = new Set();
  let payAmounts = [];
  let treeMode = true;
  let sort = { key: 'amount', desc: true };  // 4.4.1 opened sorted by amount, descending
  const expanded = new Set();

  const key = (o) => o.txid + ':' + o.vout;

  // BitcoinUnits::format: 8 decimals, trailing zeros trimmed down to two.
  function format(sat) {
    const n = Math.abs(Math.round(Number(sat) || 0));
    const frac = String(n % 1e8).padStart(8, '0').replace(/0+$/, '').padEnd(2, '0');
    return (sat < 0 ? '-' : '') + Math.floor(n / 1e8) + '.' + frac;
  }
  const withUnit = (sat) => format(sat) + ' ALIAS';

  function priorityLabel(p) {
    if (p > 576000) return p > 5760000000 ? 'highest' : p > 576000000 ? 'high' : p > 57600000 ? 'medium-high' : 'medium';
    return p > 5760 ? 'low-medium' : p > 58 ? 'low' : 'lowest';
  }

  function date(unix) {
    const d = new Date(unix * 1000);
    const p = (n) => String(n).padStart(2, '0');
    return p(d.getUTCFullYear() % 100) + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) +
      ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes());
  }

  function td(text, cls) {
    const c = document.createElement('td');
    c.textContent = text == null ? '' : String(text);
    if (cls) c.className = cls;
    return c;
  }

  function checkbox(state, disabled) {
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = state === true;
    cb.indeterminate = state === 'partial';
    cb.disabled = !!disabled;
    return cb;
  }

  function compare(a, b) {
    const va = a[sort.key], vb = b[sort.key];
    const r = typeof va === 'string' ? va.localeCompare(vb) : (va || 0) - (vb || 0);
    return sort.desc ? -r : r;
  }

  // The row values 4.4.1 showed, for both modes.
  function outputRow(o, group) {
    return {
      o, amount: o.amount, date: o.date, confirmations: o.confirmations, priority: o.priority,
      label: o.change ? '(change)' : treeMode ? '' : (o.label || '(no label)'),
      address: treeMode && o.address === group.address ? '' : o.address,
      tooltip: o.change ? 'change from ' + (group.label || '(no label)') + ' (' + group.address + ')' : '',
    };
  }

  function render() {
    rowsEl.replaceChildren();
    if (groups.length === 0) {
      const tr = document.createElement('tr');
      tr.appendChild(td('No unspent outputs.', 'loading')).colSpan = 7;
      rowsEl.appendChild(tr);
      return;
    }
    if (!treeMode) {
      const rows = groups.flatMap((g) => g.outputs.map((o) => outputRow(o, g))).sort(compare);
      rows.forEach((r) => rowsEl.appendChild(outputTr(r, false)));
      return;
    }
    const tops = groups.map((g) => {
      const amount = g.outputs.reduce((s, o) => s + o.amount, 0);
      const weighted = g.outputs.reduce((s, o) => s + o.amount * (o.confirmations + 1), 0);
      // Each output's priority is amount * (conf + 1) / (input size + 78).
      const sizes = g.outputs.reduce((s, o) => s + (o.priority > 0 ? o.amount * (o.confirmations + 1) / o.priority - 78 : 148), 0);
      return { g, amount, label: g.label || '(no label)', address: g.address, date: 0, confirmations: 0,
        priority: weighted / (sizes + 78) };
    }).sort(compare);
    for (const t of tops) {
      const enabled = t.g.outputs.filter((o) => !o.immature_stake);
      const n = enabled.filter((o) => selected.has(key(o))).length;
      const state = n === 0 ? false : n === enabled.length ? true : 'partial';
      if (state === 'partial') expanded.add(t.g.address);
      const tr = document.createElement('tr');
      tr.className = 'group-header';
      const first = document.createElement('td');
      first.className = 'c-check';
      const toggle = document.createElement('span');
      toggle.className = 'toggle';
      toggle.textContent = expanded.has(t.g.address) ? '▾' : '▸';
      toggle.onclick = () => {
        if (expanded.has(t.g.address)) expanded.delete(t.g.address); else expanded.add(t.g.address);
        render();
      };
      const cb = checkbox(state, enabled.length === 0);
      cb.onchange = () => {
        enabled.forEach((o) => (state === true ? selected.delete(key(o)) : selected.add(key(o))));
        changed();
      };
      first.append(toggle, cb, ' (' + t.g.outputs.length + ')');
      tr.append(first, td(format(t.amount)), td(t.label), td(t.address), td(''), td(''), td(priorityLabel(t.priority)));
      tr.dataset.address = t.g.address;
      tr.dataset.label = t.g.label || '';
      tr.dataset.amount = format(t.amount);
      rowsEl.appendChild(tr);
      if (!expanded.has(t.g.address)) continue;
      t.g.outputs.map((o) => outputRow(o, t.g)).sort(compare).forEach((r) => rowsEl.appendChild(outputTr(r, true)));
    }
  }

  function outputTr(r, child) {
    const o = r.o;
    const tr = document.createElement('tr');
    if (child) tr.className = 'group-child';
    const first = document.createElement('td');
    first.className = 'c-check';
    const cb = checkbox(selected.has(key(o)), o.immature_stake);
    cb.onchange = () => { if (cb.checked) selected.add(key(o)); else selected.delete(key(o)); changed(); };
    first.appendChild(cb);
    const label = td(r.label);
    if (r.tooltip) label.title = r.tooltip;
    const conf = td(o.confirmations);
    // An immature stake: red and not selectable, as 4.4.1.
    if (o.immature_stake) { conf.className = 'immature'; tr.classList.add('disabled'); }
    tr.append(first, td(format(o.amount)), label, td(r.address), td(date(o.date)), conf, td(o.priority_label));
    tr.dataset.address = o.address || '';
    tr.dataset.label = o.label || '';
    tr.dataset.amount = format(o.amount);
    tr.dataset.txid = o.txid;
    return tr;
  }

  async function updateLabels() {
    const sel = [...selected].map((k) => { const [txid, vout] = k.split(':'); return { txid, vout: Number(vout) }; });
    let l;
    try { l = await window.aliasBridge.rpc('coincontrol', ['labels', sel, payAmounts]); }
    catch (e) { console.error('coincontrol labels', e); return; }
    const pay = payAmounts.some((a) => a > 0);
    document.getElementById('l-quantity').textContent = l.quantity;
    document.getElementById('l-bytes').textContent = l.bytes;
    document.getElementById('l-amount').textContent = withUnit(l.amount);
    document.getElementById('l-priority').textContent = l.priority;
    document.getElementById('l-fee').textContent = withUnit(l.fee);
    document.getElementById('l-low').textContent = l.low;
    document.getElementById('l-afterfee').textContent = withUnit(l.afterfee);
    document.getElementById('l-change').textContent = withUnit(l.change);
    document.querySelectorAll('.pay').forEach((el) => el.classList.toggle('off', !pay));
  }

  function changed() {
    const sel = [...selected].map((k) => { const [txid, vout] = k.split(':'); return { txid, vout: Number(vout) }; });
    window.aliasBridge.coinControlSelect(sel);
    render();
    updateLabels();
  }

  document.querySelectorAll('input[name="viewmode"]').forEach((r) => {
    r.addEventListener('change', () => { treeMode = r.value === 'tree'; render(); });
  });
  document.querySelectorAll('th[data-sort]').forEach((th) => {
    th.addEventListener('click', () => {
      sort = sort.key === th.dataset.sort ? { key: sort.key, desc: !sort.desc } : { key: th.dataset.sort, desc: false };
      render();
    });
  });
  // As 4.4.1: if anything is selected, unselect all; otherwise select all.
  document.getElementById('btn-select-all').addEventListener('click', () => {
    const all = groups.flatMap((g) => g.outputs).filter((o) => !o.immature_stake);
    if (selected.size > 0) selected.clear(); else all.forEach((o) => selected.add(key(o)));
    changed();
  });
  document.getElementById('btn-ok').addEventListener('click', () => window.close());

  let menuRow = null;
  rowsEl.addEventListener('contextmenu', (e) => {
    const tr = e.target.closest('tr');
    if (!tr || !tr.dataset.amount) return;
    e.preventDefault();
    menuRow = tr;
    menu.querySelector('[data-copy="txid"]').classList.toggle('off', !tr.dataset.txid);
    menu.style.left = e.clientX + 'px';
    menu.style.top = e.clientY + 'px';
    menu.hidden = false;
  });
  document.addEventListener('click', () => { menu.hidden = true; });
  menu.addEventListener('click', (e) => {
    const what = e.target.dataset.copy;
    if (what && menuRow && menuRow.dataset[what]) navigator.clipboard.writeText(menuRow.dataset[what]).catch(() => {});
  });

  (async function init() {
    try {
      const state = await window.aliasBridge.coinControlGet();
      state.selected.forEach((o) => selected.add(key(o)));
      payAmounts = state.payAmounts;
      groups = await window.aliasBridge.rpc('coincontrol', ['list']);
      if (!Array.isArray(groups)) groups = [];
    } catch (e) {
      rowsEl.replaceChildren();
      const tr = document.createElement('tr');
      tr.appendChild(td('Could not list the coins: ' + (e.message || e), 'loading')).colSpan = 7;
      rowsEl.appendChild(tr);
      return;
    }
    // A selected coin that is gone (spent since) is dropped, as getOutputs did.
    const live = new Set(groups.flatMap((g) => g.outputs.map(key)));
    const before = selected.size;
    selected = new Set([...selected].filter((k) => live.has(k)));
    if (selected.size !== before) changed();
    else { render(); updateLabels(); }
  })();
})();
