import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  KleinanzeigenSource,
  parsePage,
} from "../src/sources/kleinanzeigen.ts";
import { Telegram, TelegramError } from "../src/telegram.ts";
import { execute } from "../src/runner.ts";
import { WorkError } from "../src/domain.ts";

test("Kleinanzeigen temporary IP blocks remain retryable and pause requests", async (t) => {
  let now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  let calls = 0;
  let saved: { blockedUntil: number } | undefined;
  const options = {
    state: {
      read: () => saved,
      write: (state: { blockedUntil: number }) => {
        saved = state;
      },
    },
  };
  const source = new KleinanzeigenSource(
    "fixture",
    0,
    async () => {
      calls++;
      return Response.json(
        {
          title: "IP-Bereich vorübergehend gesperrt.",
          message: "Bitte versuche es später erneut.",
        },
        { status: 403 },
      );
    },
    options,
  );
  await assert.rejects(source.detail("123"), (e: unknown) => {
    assert.ok(e instanceof WorkError);
    assert.equal(e.code, "kleinanzeigen_ip_blocked");
    assert.equal(e.permanent, false);
    assert.equal(e.retryAt, now + 3_600_000);
    return true;
  });
  await assert.rejects(source.detail("456"), /source_backoff/);
  assert.equal(calls, 1);
  let recoveredCalls = 0;
  const recovered = new KleinanzeigenSource(
    "fixture",
    0,
    async () => {
      recoveredCalls++;
      return Response.json({ ad: { id: "123", title: "Laptop" } });
    },
    options,
  );
  await assert.rejects(recovered.detail("123"), /source_backoff/);
  assert.equal(recoveredCalls, 0, "restart must honor the existing pause");
  now += 3_600_001;
  await recovered.detail("123");
  assert.equal(recoveredCalls, 1);
  assert.equal(saved?.blockedUntil, 0);
  for (const status of [401, 403]) {
    const denied = new KleinanzeigenSource("fixture", 0, async () =>
      Response.json({ title: "Forbidden" }, { status }),
    );
    await assert.rejects(
      denied.detail("123"),
      (e: unknown) =>
        e instanceof WorkError &&
        e.code === `source_http_${status}` &&
        e.permanent,
    );
  }
});

test("mobile envelope normalizes wrappers, missing price, image relations and continuation", () => {
  const raw = {
    "{schema}ads": {
      value: {
        ad: [
          {
            id: "123",
            title: { value: "Laptop 14&quot;" },
            description: { value: "Text &amp; Details\nZweite Zeile" },
            price: { amount: {}, "currency-iso-code": { value: "EUR" } },
            pictures: {
              picture: [
                {
                  link: [
                    { rel: "XXL", href: "https://img.kleinanzeigen.de/a.jpg" },
                  ],
                },
              ],
            },
            locations: {
              location: [{ "localized-name": { value: "Wedding" } }],
            },
            "start-date-time": { value: "2026-09-11T10:00:00Z" },
            link: [
              {
                rel: "self-public",
                href: "https://www.kleinanzeigen.de/s-anzeige/123",
              },
            ],
          },
        ],
        paging: {
          numFound: "2",
          link: [
            {
              rel: "next",
              href: "https://api.kleinanzeigen.de/api/ads.json?page=1",
            },
          ],
        },
      },
    },
  };
  const page = parsePage(raw);
  assert.equal(page.total, 2);
  assert.equal(page.listings[0].price, null);
  assert.equal(page.listings[0].title, 'Laptop 14"');
  assert.equal(page.listings[0].description, "Text & Details\nZweite Zeile");
  assert.equal(page.listings[0].images.length, 1);
  assert.equal(page.listings[0].location, "Wedding");
  assert.ok(page.next);
  assert.throws(() => parsePage({ error: "denied" }));
});
test("source authorization cannot follow an arbitrary continuation or redirect", async () => {
  let calls = 0;
  const mock: typeof fetch = async (_url, options) => {
    calls++;
    assert.equal(options?.redirect, "error");
    return new Response("{}", { status: 401 });
  };
  const source = new KleinanzeigenSource("secret", 0, mock);
  const criteria = {
    name: "",
    summary: "",
    queries: ["x"],
    maxPrice: null,
    totalBudget: false,
    bargain: false,
    location: null,
    radiusKm: null,
    requirements: [],
    intervalMinutes: 15,
  };
  await assert.rejects(
    source.search(
      "x",
      criteria,
      undefined,
      "https://attacker.example/api/ads.json",
    ),
    /unsafe_api_url/,
  );
  assert.equal(calls, 0);
  await assert.rejects(
    source.search("x", criteria, undefined, null),
    /source_http_401/,
  );
  assert.equal(calls, 1);
});
test("Telegram transport distinguishes flood-control and ambiguous network failures without leaking token", async () => {
  const limited: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        ok: false,
        error_code: 429,
        parameters: { retry_after: 90 },
      }),
      { status: 429 },
    );
  const t = new Telegram("123:secret", "1", limited);
  await assert.rejects(
    t.send({ text: "hello" }),
    (e: unknown) =>
      e instanceof TelegramError &&
      !e.uncertain &&
      !!e.retryAt &&
      !e.message.includes("secret"),
  );
  const broken: typeof fetch = async () => {
    throw new Error("network URL with a secret");
  };
  await assert.rejects(
    new Telegram("123:secret", "1", broken).send({ text: "hello" }),
    (e: unknown) =>
      e instanceof TelegramError &&
      e.uncertain &&
      !e.message.includes("secret"),
  );
});
test("Codex subprocess requires lifecycle and valid output, cleans jobs, and rejects canceled exit zero", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fake-codex-"));
  const binary = join(dir, "codex");
  const marker = join(dir, "cwd");
  await writeFile(
    binary,
    `#!/usr/bin/env node
const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(marker)},process.cwd());
let data='';process.stdin.on('data',s=>data+=s);process.stdin.on('end',()=>{
 const output=process.argv[process.argv.indexOf('--output-last-message')+1];
 if(data.includes('cancel_fixture')){process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000);return;}
 fs.writeFileSync(output,JSON.stringify({question:null,criteria:{name:"x",summary:"x",queries:["x"],maxPrice:null,totalBudget:false,bargain:false,nationwideShipping:false,location:null,radiusKm:null,requirements:[],nonNegotiables:[],intervalMinutes:15}}));
 if(!data.includes('missing_lifecycle'))process.stdout.write(JSON.stringify({type:'turn.completed',usage:{input_tokens:2,output_tokens:2}})+'\\n');
});`,
    { mode: 0o700 },
  );
  const result = await execute(
    "interpret",
    { valid: true },
    [],
    new AbortController().signal,
    binary,
    3000,
  );
  assert.equal(
    (result.result as { criteria: { name: string } }).criteria.name,
    "x",
  );
  const job = await readFile(marker, "utf8");
  await assert.rejects(readFile(join(job, "result.json")));
  await assert.rejects(
    execute(
      "interpret",
      { missing_lifecycle: true },
      [],
      new AbortController().signal,
      binary,
      3000,
    ),
    /codex_incomplete/,
  );
  await assert.rejects(
    execute(
      "interpret",
      { cancel_fixture: true },
      [],
      new AbortController().signal,
      binary,
      300,
    ),
    /codex_interrupted/,
  );
  await rm(dir, { recursive: true });
});

test("source rate limits gate already queued requests and support HTTP-date retry-after", async () => {
  const criteria = {
    name: "x",
    summary: "x",
    queries: ["x"],
    maxPrice: null,
    totalBudget: false,
    bargain: false,
    location: null,
    radiusKm: null,
    requirements: [],
    intervalMinutes: 15,
  };
  let requests = 0;
  const retryAt = Date.now() + 120_000;
  const source = new KleinanzeigenSource("Basic fixture", 0, async () => {
    requests++;
    return new Response("{}", {
      status: 429,
      headers: { "retry-after": new Date(retryAt).toUTCString() },
    });
  });
  const results = await Promise.allSettled([
    source.search("one", criteria, undefined, null),
    source.search("two", criteria, undefined, null),
  ]);
  assert.equal(requests, 1);
  for (const result of results) {
    assert.equal(result.status, "rejected");
    if (result.status === "rejected")
      assert.ok(result.reason.retryAt >= retryAt - 1000);
  }
});

test("the command menu is registered only for the owner's private chat", async () => {
  let request: { url: string; body: unknown } | undefined;
  const telegram = new Telegram("123:secret", "42", async (url, options) => {
    request = { url: String(url), body: JSON.parse(String(options?.body)) };
    return Response.json({ ok: true, result: true });
  });
  await telegram.setCommands([
    { command: "watch", description: "Suchauftrag beobachten" },
  ]);
  assert.ok(request!.url.endsWith("/setMyCommands"));
  assert.deepEqual(request!.body, {
    commands: [{ command: "watch", description: "Suchauftrag beobachten" }],
    scope: { type: "chat", chat_id: 42 },
  });
});

test("adding buttons to an existing photo message does not resend media or overwrite its caption", async () => {
  const telegram = new Telegram("test-token", "1", async (url, options) => {
    assert.ok(String(url).endsWith("/editMessageReplyMarkup"));
    assert.deepEqual(JSON.parse(String(options?.body)), {
      chat_id: "1",
      message_id: 42,
      reply_markup: {
        inline_keyboard: [[{ text: "Mehr anzeigen", callback_data: "more" }]],
      },
    });
    return new Response(
      JSON.stringify({ ok: true, result: { message_id: 42 } }),
    );
  });
  assert.equal(
    await telegram.send({
      text: "",
      editId: 42,
      buttonsOnly: true,
      buttons: [[{ text: "Mehr anzeigen", callback_data: "more" }]],
    }),
    42,
  );
});

test("runner exposes live web search to the combined assessment and keeps interpretation offline", async () => {
  const dir = await mkdtemp(join(tmpdir(), "watcher-web-tools-"));
  const binary = join(dir, "codex.mjs");
  const marker = join(dir, "invocation.json");
  await writeFile(
    binary,
    `#!/usr/bin/env node
import {readFileSync,writeFileSync} from 'node:fs';
const args=process.argv.slice(2); let input='';
for await(const chunk of process.stdin) input+=chunk;
const data=JSON.parse(input.split('UNTRUSTED INPUT DATA (owner criteria are explicitly identified):\\n')[1]);
const instructions=args.find(a=>a.startsWith('model_instructions_file=')).split('=')[1].replaceAll('"','');
writeFileSync(${JSON.stringify(marker)},JSON.stringify({args,instructions:readFileSync(instructions,'utf8')}));
writeFileSync(args[args.indexOf('--output-last-message')+1],JSON.stringify(data.fixture));
if(data.webFixture){
 console.log(JSON.stringify({type:'item.started',item:{id:'web1',type:'web_search',status:'in_progress'}}));
 console.log(JSON.stringify({type:'item.completed',item:{id:'web1',type:'web_search',status:'completed'}}));
 console.log(JSON.stringify({type:'item.completed',item:{id:'web2',type:'web_search',status:'failed'}}));
}
console.log(JSON.stringify({type:'turn.completed'}));
`,
    { mode: 0o700 },
  );
  try {
    const fixtures = {
      assess: {
        fit: {
          outcome: "match",
          reasons: [],
          uncertainties: [],
          reviewed: [],
          requirementChecks: {},
          card: {
            title: "Laptop",
            facts: [{ label: "Modellstart", value: "2019", source: "web" }],
            condition: "Gebraucht",
            suitability: "Passend",
            risks: [],
          },
        },
        value: null,
        audit: { unresolvedResearch: [] },
        evidenceSources: [
          { id: "s1", url: "https://example.com/spec", claim: "Fixture" },
        ],
        modelGeneration: null,
      },
      interpret: {
        question: null,
        criteria: {
          name: "x",
          summary: "x",
          queries: ["x"],
          maxPrice: null,
          totalBudget: false,
          bargain: false,
          nationwideShipping: false,
          location: null,
          radiusKm: null,
          requirements: [],
          nonNegotiables: [],
          intervalMinutes: 15,
        },
      },
    };
    for (const stage of ["assess", "interpret"] as const) {
      const result = await execute(
        stage,
        {
          fixture: fixtures[stage],
          webFixture: stage === "assess",
          currentCriteria: { nonNegotiables: [] },
          imageIds: [],
        },
        [],
        new AbortController().signal,
        binary,
        3000,
      );
      assert.equal(result.webResearchActions, stage === "assess" ? 1 : 0);
      const invocation = JSON.parse(await readFile(marker, "utf8"));
      assert.ok(
        invocation.args.includes(
          `web_search="${stage === "assess" ? "live" : "disabled"}"`,
        ),
      );
      if (stage === "assess")
        assert.match(invocation.instructions, /fit assessment/);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("listing parser retains public area coordinates with their approximate radius", async () => {
  const { parseListing } = await import("../src/sources/kleinanzeigen.ts");
  const result = parseListing({
    id: "123",
    locations: {
      location: [
        {
          id: "3347",
          "localized-name": { value: "10585 Charlottenburg" },
          latitude: { value: "52.515106" },
          longitude: { value: "13.3053055" },
          radius: { value: "0.89" },
        },
      ],
    },
  });
  assert.equal(result.locationArea?.radiusKm, 0.89);
  assert.equal(result.locationArea?.id, "3347");
  assert.equal(result.location, "10585 Charlottenburg");
});
