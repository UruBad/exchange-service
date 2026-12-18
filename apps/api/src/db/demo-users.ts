import { Pool } from 'pg';
import { hashPassword } from '../auth/password.js';

// Demonstration accounts; the repository never holds real credentials.
const DEMO_PASSWORD = 'demo';
export const DEMO_USERS = [
  { login: 'anna', name: 'Анна Белова', role: 'initiator' },
  { login: 'boris', name: 'Борис Ким', role: 'initiator' },
  { login: 'olga', name: 'Ольга Орлова', role: 'operator' },
  { login: 'oleg', name: 'Олег Титов', role: 'operator' },
] as const;

/** Creates the demo users as the owner role; running it again changes nothing. */
export async function seedDemoUsers(ownerUrl: string): Promise<void> {
  const pool = new Pool({ connectionString: ownerUrl, max: 1 });
  try {
    for (const u of DEMO_USERS) {
      await pool.query(
        `INSERT INTO users (login, name, role, password_hash) VALUES ($1, $2, $3, $4)
         ON CONFLICT (login) DO NOTHING`,
        [u.login, u.name, u.role, await hashPassword(DEMO_PASSWORD)],
      );
    }
  } finally {
    await pool.end();
  }
}
