import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
export function secret(name: string, required = true): string {
  const path = process.env[name + "_FILE"];
  const value = (
    path ? readFileSync(path, "utf8") : (process.env[name] ?? "")
  ).trim();
  if (required && !value) throw new Error(`Missing ${name} or ${name}_FILE`);
  return value;
}
export function numberSetting(
  name: string,
  fallback: number,
  min = 1,
  max = 1_000_000,
): number {
  const n = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(n) || n < min || n > max)
    throw new Error(`Invalid ${name}`);
  return n;
}
export interface UserConfig {
  name: string;
  token: string;
  /** The owner's Telegram user ID, which is also the private chat ID. */
  owner: string;
  state: string;
  logs: string;
}
/** Each user is a folder holding that user's own bot token and Telegram ID. */
export function users(dir: string, stateDir: string): UserConfig[] {
  let names: string[];
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    throw new Error("Missing USERS_DIR");
  }
  if (!names.length) throw new Error("No users configured in USERS_DIR");
  const read = (name: string, file: string) => {
    try {
      return readFileSync(join(dir, name, file), "utf8").trim();
    } catch {
      throw new Error(`Missing ${file} for user ${name}`);
    }
  };
  const result = names.map((name) => {
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(name))
      throw new Error(`Invalid user name ${name}`);
    const token = read(name, "telegram-token"),
      owner = read(name, "telegram-owner");
    if (!/^\d+:[\w-]+$/.test(token))
      throw new Error(`Invalid telegram-token for user ${name}`);
    if (!/^\d+$/.test(owner))
      throw new Error(`Invalid telegram-owner for user ${name}`);
    const home = join(stateDir, "users", name);
    return {
      name,
      token,
      owner,
      state: join(home, "watcher.sqlite"),
      logs: join(home, "logs"),
    };
  });
  if (new Set(result.map((u) => u.token)).size !== result.length)
    throw new Error("Each user needs a separate bot");
  return result;
}
export function config() {
  const runner = process.env.RUNNER_URL ?? "http://runner:8765";
  const url = new URL(runner);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password
  )
    throw new Error("Invalid RUNNER_URL");
  const stateDir = process.env.STATE_DIR ?? "./state";
  return {
    users: users(process.env.USERS_DIR ?? "./secrets/users", stateDir),
    authorization: secret("KLEINANZEIGEN_AUTHORIZATION"),
    runner,
    runnerSecret: secret("RUNNER_SECRET"),
    stateDir,
    concurrency: numberSetting("MODEL_CONCURRENCY", 10, 1, 16),
    dailyLimit: numberSetting("DAILY_MODEL_LIMIT", 30000),
    sourceDelay: numberSetting("SOURCE_DELAY_MS", 1000, 100),
    port: numberSetting("HEALTH_PORT", 8080, 1, 65535),
  };
}
