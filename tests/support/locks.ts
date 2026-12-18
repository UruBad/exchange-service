import type { Pool } from 'pg';

/** Waits until at least `count` application connections are blocked by a lock the test holds. */
export async function applicationIsBlocked(ownerDb: Pool, count = 1) {
  const end = Date.now() + 4000;
  for (;;) {
    const { rows } = await ownerDb.query(
      `SELECT 1 FROM pg_stat_activity WHERE usename = 'app_runtime' AND wait_event_type = 'Lock'`,
    );
    if (rows.length >= count) return;
    if (Date.now() > end) throw new Error(`blocked connections: ${rows.length}, want ${count}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
