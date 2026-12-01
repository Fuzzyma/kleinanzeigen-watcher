import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
export function logger(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return (event: string, fields: Record<string, number | string> = {}) => {
    const date = new Date().toISOString();
    for (const file of readdirSync(directory))
      if (
        /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(file) &&
        Date.parse(file.slice(0, 10)) + 7 * 86_400_000 <= Date.now()
      )
        unlinkSync(join(directory, file));
    const path = join(directory, date.slice(0, 10) + ".jsonl");
    try {
      if (statSync(path).size > 10_000_000) return;
    } catch {
      /* first event today */
    }
    appendFileSync(
      path,
      JSON.stringify({ at: date, event, ...fields }) + "\n",
      { mode: 0o600 },
    );
  };
}
