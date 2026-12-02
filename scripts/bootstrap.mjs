import { readFile, writeFile, mkdir, chmod, unlink } from "node:fs/promises";
import { randomBytes } from "node:crypto";

// No secrets in command arguments or output. Only dedicated bot setup reads.
// Usage: node scripts/bootstrap.mjs <prepare|pair> <user>
const [mode, user] = process.argv.slice(2);
if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(user ?? "")) {
  console.error("Name the user: lowercase letters, digits and dashes.");
  process.exit(1);
}
const dir = `secrets/users/${user}/`;
await mkdir(dir, { recursive: true, mode: 0o700 });
const write = async (path, text) => {
  await writeFile(path, text, { mode: 0o600 });
  await chmod(path, 0o600);
};
try {
  if (mode === "prepare") {
    const env = await readFile(dir + "setup.env", "utf8");
    const token = env
      .split("\n")
      .find((s) => s.startsWith("TELEGRAM_TOKEN="))
      ?.slice("TELEGRAM_TOKEN=".length)
      .trim();
    if (!token || !/^\d+:[\w-]+$/.test(token)) throw new Error("token");
    const response = await fetch(`https://api.telegram.org/bot${token}/getMe`, {
      signal: AbortSignal.timeout(20_000),
    });
    const body = await response.json();
    if (!body.ok || !body.result.is_bot) throw new Error("bot");
    await write(dir + "telegram-token", token);
    const challenge = randomBytes(16).toString("hex");
    await write(dir + "pairing-challenge", challenge);
    console.log(
      `Open https://t.me/${body.result.username}?start=${challenge} and tap Start.\nOr send exactly: /start ${challenge}`,
    );
  } else if (mode === "pair") {
    const token = (await readFile(dir + "telegram-token", "utf8")).trim();
    const challenge = (
      await readFile(dir + "pairing-challenge", "utf8")
    ).trim();
    const response = await fetch(
      `https://api.telegram.org/bot${token}/getUpdates`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ timeout: 0, allowed_updates: ["message"] }),
        signal: AbortSignal.timeout(20_000),
      },
    );
    const body = await response.json();
    if (!body.ok || !Array.isArray(body.result)) throw new Error("updates");
    const matches = body.result.filter(
      (u) =>
        u.message?.text === `/start ${challenge}` &&
        u.message.chat.type === "private" &&
        u.message.chat.id === u.message.from?.id,
    );
    const owners = [...new Set(matches.map((u) => String(u.message.from.id)))];
    if (owners.length !== 1) throw new Error("pairing");
    await write(dir + "telegram-owner", owners[0]);
    try {
      await readFile("secrets/runner-secret");
    } catch {
      await write("secrets/runner-secret", randomBytes(32).toString("hex"));
    }
    await unlink(dir + "pairing-challenge");
    await unlink(dir + "setup.env");
    console.log(`Bot for ${user} configured. Secret values were not printed.`);
  } else throw new Error("mode");
} catch {
  console.error(
    "Setup step failed. Check the token or send the exact pairing message and retry. No secret values logged.",
  );
  process.exitCode = 1;
}
