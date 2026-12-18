import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../src', import.meta.url));
const removed = [
  'auth/account-lockout.guard.ts',
  'auth/brute-force.guard.ts',
  'auth/brute-force.guard.spec.ts',
  'auth/refresh-token-reuse.guard.ts',
  'auth/jwt-expiry.config.ts',
  'common/pagination.ts',
  'common/stellar-network.ts',
  'common/correlation-id.middleware.ts',
  'dispute/dispute-classification-confidence.ts',
  'disputes/dispute-actions.constants.ts',
  'documents/idempotency.interceptor.ts',
  'documents/idempotency.interceptor.spec.ts',
  'documents/idempotency-key.util.ts',
  'documents/malware-scan.guard.ts',
  'documents/documents-gateway-auth.guard.ts',
  'documents/pipes/file-size-validation.pipe.ts',
  'documents/pipes/mime-type-validation.pipe.ts',
  'femaleotaku.spec.ts',
  'prismn.spec.ts',
  'health/health-status.ts',
  'queue/queue-duration-metric.util.ts',
  'stellar/network-passphrase.guard.ts',
  'users/user-soft-delete.util.ts',
  'verification/batch-verification-result.ts',
  'verification/verification-idempotency.interceptor.ts',
];

const found = removed.filter((file) => existsSync(join(root, file)));

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

const files = walk(root).filter((f) => f.endsWith('.ts'));
const prodFiles = files.filter((f) => !f.endsWith('.spec.ts'));
const prodText = prodFiles.map((f) => readFileSync(f, 'utf8')).join('
');

const unusedHelpers = [];
for (const f of prodFiles) {
  const rel = relative(root, f).replace(/\/g, '/');
  if (!/(\.util|\.helper|verify-result|verifier-client)\.ts$/.test(rel)) continue;
  const base = rel.replace(/\.ts$/, '');
  const name = base.split('/').pop();
  const imported = prodFiles.some((other) => {
    if (other === f) return false;
    const txt = readFileSync(other, 'utf8');
    return txt.includes(`/${name}`) || txt.includes(`./${name}`) || txt.includes(`'${name}'`);
  });
  if (!imported) unusedHelpers.push(rel);
}

let failed = false;
if (found.length > 0) {
  console.error('Removed helper paths must stay deleted:');
  for (const file of found) console.error(`  src/${file}`);
  failed = true;
}
if (unusedHelpers.length > 0) {
  console.error('Unused helper files (no production imports):');
  for (const file of unusedHelpers) console.error(`  src/${file}`);
  failed = true;
}
if (failed) process.exit(1);
console.log(`Dead helper check passed (${removed.length} removed paths absent, no unused helpers).`);
