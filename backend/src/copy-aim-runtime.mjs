import { cpSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
// Production archives already include dist, not arbitrary backend-root files.
for (const name of ['aim', 'aim-signup.mjs', 'aim.config.json']) {
  cpSync(fileURLToPath(new URL(`../src/${name}`, import.meta.url)), fileURLToPath(new URL(`../dist/${name}`, import.meta.url)), { recursive: true });
}
