import { readFileSync } from "node:fs";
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
export function config() {
  const token = secret("TELEGRAM_TOKEN"),
    owner = secret("TELEGRAM_OWNER_ID"),
    chat = secret("TELEGRAM_CHAT_ID");
  if (!/^\d+$/.test(owner) || !/^\d+$/.test(chat) || owner !== chat)
    throw new Error("Configure the owner private chat");
  if (!/^\d+:[\w-]+$/.test(token))
    throw new Error("Invalid TELEGRAM_TOKEN format");
  const runner = process.env.RUNNER_URL ?? "http://runner:8765";
  const url = new URL(runner);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password
  )
    throw new Error("Invalid RUNNER_URL");
  return {
    token,
    owner,
    chat,
    authorization: secret("KLEINANZEIGEN_AUTHORIZATION"),
    runner,
    runnerSecret: secret("RUNNER_SECRET"),
    state: process.env.STATE_PATH ?? "./state/watcher.sqlite",
    concurrency: numberSetting("MODEL_CONCURRENCY", 10, 1, 16),
    dailyLimit: numberSetting("DAILY_MODEL_LIMIT", 30000),
    sourceDelay: numberSetting("SOURCE_DELAY_MS", 1000, 100),
    port: numberSetting("HEALTH_PORT", 8080, 1, 65535),
  };
}
