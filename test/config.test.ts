import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { users } from "../src/config.ts";

function folder(files: Record<string, Record<string, string>>) {
  const root = mkdtempSync(join(tmpdir(), "watcher-users-"));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(root, name));
    for (const [file, text] of Object.entries(content))
      writeFileSync(join(root, name, file), text + "\n");
  }
  return root;
}
const bot = (n: number, owner = String(n)) => ({
  "telegram-token": `${n}:token-${n}`,
  "telegram-owner": owner,
});

test("each user folder becomes a bot with its own state", () => {
  const root = folder({ brother: bot(2), me: bot(1) });
  try {
    assert.deepEqual(users(root, "/state"), [
      {
        name: "brother",
        token: "2:token-2",
        owner: "2",
        state: "/state/users/brother/watcher.sqlite",
        logs: "/state/users/brother/logs",
      },
      {
        name: "me",
        token: "1:token-1",
        owner: "1",
        state: "/state/users/me/watcher.sqlite",
        logs: "/state/users/me/logs",
      },
    ]);
  } finally {
    rmSync(root, { recursive: true });
  }
});

test("user folders are rejected when a bot is shared, missing or malformed", () => {
  const cases: [Record<string, Record<string, string>>, RegExp][] = [
    [{}, /No users configured/],
    [{ a: bot(1), b: bot(1, "2") }, /separate bot/],
    [{ a: { "telegram-token": "1:x" } }, /Missing telegram-owner for user a/],
    [{ a: bot(1, "@me") }, /Invalid telegram-owner for user a/],
    [{ a: { ...bot(1), "telegram-token": "nope" } }, /Invalid telegram-token/],
    [{ Me: bot(1) }, /Invalid user name Me/],
  ];
  for (const [files, error] of cases) {
    const root = folder(files);
    try {
      assert.throws(() => users(root, "/state"), error);
    } finally {
      rmSync(root, { recursive: true });
    }
  }
  assert.throws(() => users("/does/not/exist", "/state"), /Missing USERS_DIR/);
});
