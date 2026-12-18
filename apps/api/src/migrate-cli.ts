import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { seedDemoUsers } from './db/demo-users.js';
import { migrate } from './db/migrate.js';

const url = process.env.OWNER_DATABASE_URL;
if (!url) {
  console.error('OWNER_DATABASE_URL is required');
  process.exit(2);
}
const dir =
  process.env.MIGRATIONS_DIR ?? resolve(fileURLToPath(import.meta.url), '../../migrations');
const applied = await migrate(url, dir);
await seedDemoUsers(url);
console.log(JSON.stringify({ msg: 'migrations applied', applied }));
