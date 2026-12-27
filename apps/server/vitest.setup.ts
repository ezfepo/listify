// Tests never hit the live Spotify API or the real app.db — see plan.md §6.
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.LISTIFY_DB_PATH = ':memory:';
// Disconnect deletes backup files, so tests must never point at the real data/backups.
process.env.LISTIFY_BACKUPS_DIR = join(tmpdir(), `listify-test-backups-${process.pid}`);
