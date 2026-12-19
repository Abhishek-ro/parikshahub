import { tx, type Client, type Pool } from './db.js';
import type { EventEnvelope } from './events.js';

export async function processOnce(
  pool: Pool,
  consumer: string,
  event: EventEnvelope,
  handler: (client: Client) => Promise<void>,
): Promise<boolean> {
  return tx(pool, async (client) => {
    const res = await client.query(
      `INSERT INTO inbox (consumer, event_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [consumer, event.eventId],
    );
    if (res.rowCount === 0) {
      return false;
    }
    await handler(client);
    return true;
  });
}
