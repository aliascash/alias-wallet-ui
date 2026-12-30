'use strict';

// Private change goes to a private address of the default account. Wizards from
// 3676a4d on left "Wizard Account" without one, so every private send failed
// with "GetAnonChangeAddress() change failed". Needs an unlocked wallet.
//
// Returns true when the wallet's older addresses belong to an account that the
// 24 seed words do not restore, so the user must be told to back up wallet.dat.
async function addMissingPrivateAddress(rpc) {
  const list = await rpc('extkey', ['list']);
  const accounts = Array.isArray(list) ? list.filter((e) => e.type === 'Account') : [];
  const current = accounts.find((a) => a.default_account === 'true');
  if (!current || Number(current.num_derives_stealth_h) !== 0) return false;
  await rpc('getnewprivateaddress', ['Default Private 2']);
  return current.label === 'Wizard Account'
    && accounts.some((a) => a !== current && Number(a.num_derives_stealth_h) > 0);
}

module.exports = { addMissingPrivateAddress };
