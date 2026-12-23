'use strict';

const fs = require('node:fs');
const path = require('node:path');

/* "Mi cuenta" stays signed in between runs.  The session the portal issued
   (never the password) is kept in the profile folder, encrypted with the
   operating system's per-user key (DPAPI on Windows) through Electron's
   safeStorage.  Without real encryption nothing is written and the session
   lasts until the app closes.  A file that cannot be decrypted (another PC or
   another Windows user) is discarded and the app starts signed out.

   account: { snapshot(), restore(saved), onChange(listener), setRemembered(on) }
   Resolves with { restored, settled() }: whether a saved session was restored,
   and a promise for the writes still in progress. */
const WAIT_MS = 5000;   // the app must start even if the OS key store hangs

function within(promise, ms) {
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

async function rememberAccount(account, safeStorage, folder) {
  const file = path.join(folder, 'account-session.bin');
  const discard = () => {
    for (const name of [file, file + '.tmp']) { try { fs.rmSync(name, { force: true }); } catch { /* nothing to remove */ } }
  };
  let queue = Promise.resolve();
  const outcome = (restored) => ({ restored, settled: () => queue });

  let secure = false;
  try {
    secure = (await within(safeStorage.isAsyncEncryptionAvailable(), WAIT_MS)) === true &&
      !(process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text');
  } catch { secure = false; }
  account.setRemembered(secure);
  if (!secure) { discard(); return outcome(false); }

  let restored = false;
  try {
    if (fs.existsSync(file)) {
      const decrypted = await within(safeStorage.decryptStringAsync(fs.readFileSync(file)), WAIT_MS);
      restored = account.restore(JSON.parse(decrypted.result)) === true;
      if (!restored) discard();
    }
  } catch { restored = false; discard(); }

  /* One write at a time, in the order the changes happened: a sign-out right
     after a login must not be overtaken by the login's slower write. */
  account.onChange(() => {
    const snapshot = account.snapshot();
    queue = queue.then(async () => {
      if (!snapshot) return discard();
      try {
        const data = await within(safeStorage.encryptStringAsync(JSON.stringify(snapshot)), WAIT_MS);
        const temp = file + '.tmp';
        fs.writeFileSync(temp, data, { mode: 0o600 });
        fs.renameSync(temp, file);
      } catch {
        // Not stored: say so in "Mi cuenta" instead of promising it.
        account.setRemembered(false);
        discard();
      }
    });
  });
  return outcome(restored);
}

module.exports = { rememberAccount };
