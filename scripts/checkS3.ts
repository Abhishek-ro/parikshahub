import { randomUUID } from 'node:crypto';
import { S3ObjectStore, s3SettingsFromEnv } from '../src/common/objectStore.js';

async function main(): Promise<void> {
  const store = new S3ObjectStore(s3SettingsFromEnv());
  await store.ensureReady();
  const key = `selfcheck/${randomUUID()}.pdf`;
  const body = Buffer.from('%PDF-1.4 selfcheck');
  await store.put(key, body, 'application/pdf');
  await store.put(key, body, 'application/pdf');
  const back = await store.get(key);
  if (!back || !back.equals(body)) {
    throw new Error('object store returned different bytes');
  }
  const missing = await store.get(`selfcheck/${randomUUID()}.pdf`);
  if (missing !== null) {
    throw new Error('a missing key should read as null');
  }
  process.stdout.write('object store ok: put, overwrite, get, missing key\n');
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
