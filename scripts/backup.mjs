import { DatabaseSync, backup } from "node:sqlite";
import { chmod } from "node:fs/promises";
import { join } from "node:path";
const [user, target] = process.argv.slice(2);
if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(user ?? "") || !target)
  throw new Error(
    "Usage: node scripts/backup.mjs <user> /absolute/backup.sqlite",
  );
const db = new DatabaseSync(
  join(process.env.STATE_DIR ?? "./state", "users", user, "watcher.sqlite"),
  { readOnly: true },
);
await backup(db, target);
await chmod(target, 0o600);
db.close();
console.log(
  "Consistent database backup written. Provider authentication is backed up separately.",
);
