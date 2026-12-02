import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Gateway, compatible, fixture, topic } from "../gateway.mjs";
import { server } from "../server.mjs";
const collect = async (iter) => Array.fromAsync(iter);
const fixtures = () => ({ small: fixture("small"), large: fixture("large") });
async function listen(t, s) {
  await new Promise((resolve) => s.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        s.close(resolve);
        s.closeAllConnections();
      }),
  );
  return "http://127.0.0.1:" + s.address().port;
}
function chat(app, content, stream) {
  return fetch(app + "/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ messages: [{ role: "user", content }], stream }),
    signal: AbortSignal.timeout(4000),
  });
}
function frames(body) {
  return body
    .trim()
    .split("\n\n")
    .map((line) => {
      assert.ok(line.startsWith("data: "));
      const payload = line.slice(6);
      return payload === "[DONE]" ? payload : JSON.parse(payload);
    });
}
test("paraphrases reuse a warm FAQ only until expiry", async () => {
  let clock = 0;
  const g = new Gateway(fixtures(), { now: () => clock, ttl: 20 });
  const route = async (q) => (await collect(g.run(q))).at(-1).route;
  assert.equal(await route("Opening hours?"), "small");
  assert.equal(await route("Operating hours"), "cache");
  clock = 20;
  assert.equal(await route("Operating hours"), "small");
  assert.equal(await route("Opening hours on Sunday?"), "large");
  assert.equal(topic("refund window for order 104"), undefined);
});
test("a pre-token provider failure falls back once and counts usage", async () => {
  const g = new Gateway({
    ...fixtures(),
    small: async function* () {
      throw Error("quota");
    },
  });
  assert.equal((await collect(g.run("shipping time"))).at(-1).route, "large");
  assert.equal(g.stats.fallbacks, 1);
  assert.ok(g.stats.estimated_usd > 0);
});
test("partial failure never mixes answers or caches incomplete output", async () => {
  const g = new Gateway({
    ...fixtures(),
    small: async function* () {
      yield { text: "partial" };
      throw Error("closed");
    },
  });
  await assert.rejects(collect(g.run("refund window")), /closed/);
  assert.equal(g.cache.size, 0);
  assert.equal(g.stats.fallbacks, 0);
  assert.equal(g.stats.errors, 1);
});
test("HTTP gateway consumes split upstream SSE and serves JSON and streamed clients", async (t) => {
  let calls = 0;
  const url = await listen(
    t,
    http.createServer(async (req, res) => {
      calls++;
      let raw = "";
      for await (const chunk of req) raw += chunk;
      assert.equal(req.url, "/v1/chat/completions");
      assert.equal(JSON.parse(raw).model, "tiny");
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"delta":{"con');
      res.end(
        'tent":"Chào"}}]}\r\n\r\ndata: {"usage":{"prompt_tokens":2,"completion_tokens":1}}\n\ndata: [DONE]\n\n',
      );
    }),
  );
  const app = await listen(
    t,
    server(
      new Gateway({
        small: compatible(url + "/v1", "tiny"),
        large: fixture("large"),
      }),
    ),
  );
  const post = async (stream) =>
    fetch(app + "/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        stream,
        messages: [{ role: "user", content: "Opening hours?" }],
      }),
    });
  const body = await (await post(false)).json();
  assert.equal(body.choices[0].message.content, "Chào");
  assert.ok(body.gateway.cost > 0);
  assert.match(await (await post(true)).text(), /\[DONE\]/);
  assert.equal(calls, 1);
  assert.match(
    await (await fetch(app + "/metrics")).text(),
    /switchboard_hits 1/,
  );
  assert.equal(
    (await fetch(app + "/v1/chat/completions", { method: "POST", body: "{}" }))
      .status,
    400,
  );
});

test("a real upstream 429 falls back before streaming and emits one completion", async (t) => {
  let primaryCalls = 0;
  const primary = await listen(
    t,
    http.createServer((_req, res) => {
      primaryCalls++;
      res.writeHead(429).end();
    }),
  );
  const gate = new Gateway({
    small: compatible(primary, "tiny"),
    async *large() {
      yield { text: "first " };
      yield { text: "second" };
      yield { usage: { prompt_tokens: 3, completion_tokens: 2 } };
    },
  });
  const app = await listen(t, server(gate));
  const response = await chat(app, "Opening hours?", true);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^text\/event-stream/);
  assert.deepEqual(frames(await response.text()), [
    { choices: [{ index: 0, delta: { content: "first " } }] },
    { choices: [{ index: 0, delta: { content: "second" } }] },
    { choices: [], gateway: { route: "large", cost: 0.000018 } },
    "[DONE]",
  ]);
  const second = await (await chat(app, "Operating hours", false)).json();
  assert.equal(second.choices[0].message.content, "first second");
  assert.deepEqual(second.gateway, { route: "cache", cost: 0 });
  assert.equal(primaryCalls, 1);
  assert.equal(gate.stats.fallbacks, 1);
  assert.equal(gate.stats.completed, 2);
});

test("a truncated upstream stream is terminal after text and cannot prime the cache", async (t) => {
  let primaryCalls = 0;
  let backupCalls = 0;
  const primary = await listen(
    t,
    http.createServer((_req, res) => {
      primaryCalls++;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end('data: {"choices":[{"delta":{"content":"incomplete"}}]}\n\n');
    }),
  );
  const gate = new Gateway({
    small: compatible(primary, "tiny"),
    async *large() {
      backupCalls++;
      yield { text: "backup" };
    },
  });
  const app = await listen(t, server(gate));
  const streamed = await chat(app, "Refund window", true);
  assert.equal(streamed.status, 200);
  assert.deepEqual(frames(await streamed.text()), [
    { choices: [{ index: 0, delta: { content: "incomplete" } }] },
    { error: { message: "Interrupted provider stream" } },
  ]);
  const buffered = await chat(app, "Return period", false);
  assert.equal(buffered.status, 502);
  assert.equal(await buffered.text(), "Providers unavailable");
  assert.equal(primaryCalls, 2);
  assert.equal(backupCalls, 0);
  assert.equal(gate.stats.hits, 0);
  assert.equal(gate.stats.completed, 0);
  assert.equal(gate.stats.errors, 2);
});

test("qualified and different FAQ requests never read or replace a warm answer", async (t) => {
  const received = [];
  const provider = (name) =>
    async function* (text) {
      received.push([name, text]);
      yield { text: name + ": " + text };
    };
  const app = await listen(
    t,
    server(
      new Gateway({
        small: provider("small"),
        large: provider("large"),
      }),
    ),
  );
  const prompts = [
    ["Opening hours", "small", "small: Opening hours"],
    ["Opening hours on Sunday", "large", "large: Opening hours on Sunday"],
    ["Refund window", "small", "small: Refund window"],
    ["Operating hours", "cache", "small: Opening hours"],
    ["Return period", "cache", "small: Refund window"],
    ["Opening hours on Sunday", "large", "large: Opening hours on Sunday"],
  ];
  for (const [question, route, answer] of prompts) {
    const result = await (await chat(app, question, false)).json();
    assert.equal(result.gateway.route, route);
    assert.equal(result.choices[0].message.content, answer);
  }
  assert.deepEqual(
    received,
    prompts
      .filter(([, route]) => route !== "cache")
      .map(([question, route]) => [route, question]),
  );
});

test("validation rejects malformed message arrays and returns a bounded HTTP response", async (t) => {
  const gate = new Gateway(fixtures());
  const app = await listen(t, server(gate));
  for (const body of [
    "null",
    "{",
    JSON.stringify({
      messages: { length: 1, 0: { role: "user", content: "Opening hours" } },
    }),
    JSON.stringify({
      messages: [{ role: "user", content: "Opening hours" }],
      stream: 1,
    }),
    JSON.stringify({
      messages: [{ role: "user", content: "x".repeat(40000) }],
    }),
  ]) {
    const response = await fetch(app + "/v1/chat/completions", {
      method: "POST",
      body,
      signal: AbortSignal.timeout(4000),
    });
    assert.equal(response.status, 400, body.slice(0, 60));
    assert.equal(await response.text(), "Invalid chat request");
  }
  assert.equal(gate.stats.requests, 0);
});

test("cancelled work neither returns a cached answer nor caches a late provider result", async () => {
  const controller = new AbortController();
  let calls = 0;
  const gate = new Gateway({
    async *small() {
      calls++;
      yield { text: "one fragment" };
      if (calls === 2) controller.abort();
    },
    async *large() {
      assert.fail("Cancellation must not invoke the backup");
    },
  });
  await collect(gate.run("Opening hours"));
  const alreadyAborted = AbortSignal.abort();
  await assert.rejects(
    collect(gate.run("Operating hours", { signal: alreadyAborted })),
    { name: "AbortError" },
  );
  await assert.rejects(
    collect(gate.run("Return period", { signal: controller.signal })),
    { name: "AbortError" },
  );
  assert.equal(calls, 2);
  assert.equal(gate.stats.completed, 1);
  assert.equal(gate.stats.hits, 0);
  assert.equal(gate.cache.size, 1);
});

test("downstream cancellation closes an upstream that is still streaming", async (t) => {
  const closed = Promise.withResolvers();
  let backupCalls = 0;
  const primary = await listen(
    t,
    http.createServer((_req, res) => {
      res.once("close", closed.resolve);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write('data: {"choices":[{"delta":{"content":"live"}}]}\n\n');
    }),
  );
  const gate = new Gateway({
    small: compatible(primary, "tiny"),
    async *large() {
      backupCalls++;
      yield { text: "backup" };
    },
  });
  const app = await listen(t, server(gate));
  const cancelled = new AbortController();
  const reply = await fetch(app + "/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({
      messages: [{ role: "user", content: "Opening hours" }],
      stream: true,
    }),
    signal: AbortSignal.any([cancelled.signal, AbortSignal.timeout(4000)]),
  });
  const read = reply.body.getReader();
  assert.match(new TextDecoder().decode((await read.read()).value), /"live"/);
  cancelled.abort();
  const timeout = AbortSignal.timeout(4000);
  await Promise.race([
    closed.promise,
    new Promise((_, reject) =>
      timeout.addEventListener("abort", () => reject(timeout.reason), {
        once: true,
      }),
    ),
  ]);
  assert.equal(backupCalls, 0);
  assert.equal(gate.stats.completed, 0);
  assert.equal(gate.cache.size, 0);
});
