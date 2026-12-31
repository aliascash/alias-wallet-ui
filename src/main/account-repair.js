'use strict';

const HIDDEN_LABEL = 'Old address (hidden)';  // qwebchannel.js hides it

// Private change goes to a private address of the default account. Wizards from
// 3676a4d on left "Wizard Account" without one, so every private send failed
// with "GetAnonChangeAddress() change failed", and showed only the addresses
// the daemon made at first start, which the 24 seed words do not restore.
//
// Adds a public and a private address to "Wizard Account" and shows them in
// place of the old defaults. Until the swap is complete the new ones are named
// "... 2", so an interrupted repair is finished at the next start. Needs an
// unlocked wallet.
//
// Returns true when it did so: the user must then back up wallet.dat.
async function repairSeedAccount(rpc) {
  const current = (await rpc('extkey', ['list'])).find((e) => e.default_account === 'true');
  if (!current || current.label !== 'Wizard Account') return false;
  if (Number(current.num_derives_stealth_h) === 0) await rpc('getnewprivateaddress', ['Default Private 2']);
  let book = await rpc('addressbook', ['list']);
  if (!book.some((r) => r.ismine && r.label === 'Default Private 2')) return false;
  if (!book.some((r) => r.ismine && r.label === 'Default Public 2')) {
    await rpc('getnewaddress', ['Default Public 2']);
    book = await rpc('addressbook', ['list']);
  }
  // Private last: its "2" is what marks the repair as unfinished.
  await replaceDefault(rpc, book, 'Default Public');
  await replaceDefault(rpc, book, 'Default Private');
  return true;
}

async function replaceDefault(rpc, book, name) {
  const added = book.find((r) => r.ismine && r.label === name + ' 2');
  if (!added) return;
  for (const r of book) {
    if (r.ismine && (r.label === name || r.label === name + ' Address'))
      await rpc('addressbook', ['label', r.address, HIDDEN_LABEL]);
  }
  await rpc('addressbook', ['label', added.address, name]);
}

module.exports = { repairSeedAccount };
