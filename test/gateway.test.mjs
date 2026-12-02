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
