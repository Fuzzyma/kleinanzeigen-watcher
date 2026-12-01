import { DatabaseSync, backup } from "node:sqlite";
import { chmod } from "node:fs/promises";
const target = process.argv[2];
if (!target)
  throw new Error("Usage: node scripts/backup.mjs /absolute/backup.sqlite");
const db = new DatabaseSync(
  process.env.STATE_PATH ?? "./state/watcher.sqlite",
  { readOnly: true },
);
await backup(db, target);
await chmod(target, 0o600);
db.close();
console.log(
  "Consistent database backup written. Provider authentication is backed up separately.",
);
