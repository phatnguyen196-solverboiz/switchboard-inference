// Run against the gateway started by the optional live-model workflow.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
const trials = [
  ["What are your opening hours?", "small"],
  ["Operating hours", "cache"],
  [
    "Compare your workshop opening hours with delivery time, in one sentence.",
    "large",
  ],
];
const cases = [];
for (const [prompt, expectedRoute] of trials) {
  const started = performance.now();
  const res = await fetch("http://127.0.0.1:8787/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: prompt }] }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.gateway.route, expectedRoute);
  assert.ok(body.choices[0].message.content.trim());
  cases.push({
    prompt,
    route: body.gateway.route,
    answer: body.choices[0].message.content,
    elapsed_ms: Math.round(performance.now() - started),
  });
}
assert.equal(cases[0].answer, cases[1].answer);
const models = await (await fetch("http://127.0.0.1:11434/api/tags")).json();
const result = {
  method:
    "One local CPU smoke run. Route and cache equality are checked; generated prose is recorded.",
  models: models.models.map(({ name, digest }) => ({ name, digest })),
  cases,
};
await writeFile(process.argv[2], JSON.stringify(result, null, 2) + "\n");
console.log(JSON.stringify(result, null, 2));
