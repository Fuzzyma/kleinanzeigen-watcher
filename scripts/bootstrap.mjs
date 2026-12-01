import { readFile, writeFile, mkdir, chmod, unlink } from "node:fs/promises";
import { randomBytes } from "node:crypto";

// No secrets in command arguments or output. Only dedicated bot setup reads.
await mkdir("secrets", { recursive: true, mode: 0o700 });
const mode = process.argv[2];
const write = async (name, text) => {
  await writeFile("secrets/" + name, text, { mode: 0o600 });
  await chmod("secrets/" + name, 0o600);
};
try {
  if (mode === "prepare") {
    const env = await readFile("secrets/setup.env", "utf8");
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
    await write("telegram-token", token);
    const challenge = randomBytes(16).toString("hex");
    await write("pairing-challenge", challenge);
    console.log(
      `Open https://t.me/${body.result.username}?start=${challenge} and tap Start.\nOr send exactly: /start ${challenge}`,
    );
  } else if (mode === "pair") {
    const token = (await readFile("secrets/telegram-token", "utf8")).trim();
    const challenge = (
      await readFile("secrets/pairing-challenge", "utf8")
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
    await write("telegram-owner", owners[0]);
    try {
      await readFile("secrets/runner-secret");
    } catch {
      await write("runner-secret", randomBytes(32).toString("hex"));
    }
    await unlink("secrets/pairing-challenge");
    await unlink("secrets/setup.env");
    console.log(
      "Dedicated bot and owner configured. Secret values were not printed.",
    );
  } else throw new Error("mode");
} catch {
  console.error(
    "Setup step failed. Check the token or send the exact pairing message and retry. No secret values logged.",
  );
  process.exitCode = 1;
}
