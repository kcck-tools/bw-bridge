// Store the Bitwarden master password encrypted with Windows DPAPI.
// Usage:  set BW_MASTER=<master password>; node set-secret.mjs
//   or:   node set-secret.mjs   (then paste the password and press Enter)
import readline from 'node:readline';
import { writeMasterPassword, hasSecret, SECRET_FILE } from './secret.mjs';

async function ask() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  return new Promise((resolve) => {
    rl.question('Bitwarden master password: ', (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

const fromEnv = process.env.BW_MASTER;
const pw = fromEnv && fromEnv.length ? fromEnv : await ask();
if (!pw || pw.length < 6) {
  console.error('empty password, nothing stored');
  process.exit(1);
}
await writeMasterPassword(pw);
console.log('stored DPAPI secret -> ' + SECRET_FILE + ' (had secret before: ' + hasSecret() + ')');
