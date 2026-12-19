import { listParked, replayParked } from '../src/common/parked.js';
import { createRedis } from '../src/common/redis.js';
import { redisUrl } from '../src/common/services.js';

const command = process.argv[2];
const group = process.argv[3];

if (command !== 'list' && command !== 'replay') {
  console.error('usage: npm run parked -- <list|replay> [group]');
  process.exit(1);
}

const redis = createRedis(redisUrl());

if (command === 'list') {
  const parked = await listParked(redis, group);
  if (parked.length === 0) {
    console.log('nothing is parked');
  }
  for (const item of parked) {
    console.log(
      `${item.group}: ${item.type} version ${item.version} (consumer knows ${item.knownVersion}) from ${item.sourceStream}, event ${item.eventId}`,
    );
  }
} else {
  const count = await replayParked(redis, group);
  console.log(`put ${count} parked events back on their streams`);
}

redis.disconnect();
