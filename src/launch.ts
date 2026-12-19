const ENTRYPOINTS = new Set([
  'services/registration/server',
  'services/registration/worker',
  'services/allocation/server',
  'services/allocation/worker',
  'services/allocation/cardWorker',
  'services/scoring/server',
  'services/scoring/worker',
  'services/scoring/scanWorker',
  'services/scoring/scoreWorker',
  'services/results/server',
  'services/results/worker',
  'services/notifications/server',
  'services/notifications/worker',
  'simulators/main',
]);

const requested = process.argv.slice(2);
if (requested.length === 0) {
  throw new Error(`name at least one entrypoint: ${[...ENTRYPOINTS].join(', ')}`);
}
for (const name of requested) {
  if (!ENTRYPOINTS.has(name)) {
    throw new Error(`unknown entrypoint ${name}`);
  }
}

await Promise.all(requested.map((name) => import(new URL(`./${name}.js`, import.meta.url).href)));
