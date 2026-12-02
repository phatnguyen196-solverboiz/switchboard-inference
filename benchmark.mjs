import { performance } from "node:perf_hooks";
import { writeFile } from "node:fs/promises";
import { Gateway, fixture } from "./gateway.mjs";

const cases = [
  [
    "What are your opening hours?",
    "The workshop opens Monday to Friday, 09:00–17:00.",
  ],
  ["Operating hours", "The workshop opens Monday to Friday, 09:00–17:00."],
  ["Refund window", "Unused products can be returned within 14 days."],
  ["Return period", "Unused products can be returned within 14 days."],
  ["Shipping time", "Standard delivery takes three business days."],
  [
    "Compare refund and shipping policies",
    "Refunds have a 14-day window. Standard delivery takes three business days.",
  ],
  [
    "Can you deliver to my private address?",
    "This workshop fixture has no answer for that request.",
  ],
  [
    "Are your opening hours different on Sunday?",
    "This workshop fixture has no answer for that request.",
  ],
];
const result = {
  fixture:
    "8 authored cases, repeated 5 times in order. Fixed provider responses and simulated waits.",
  runs: {},
};
for (const baseline of [true, false]) {
  const gateway = new Gateway({
    small: fixture("small"),
    large: fixture("large"),
  });
  const times = [];
  let correct = 0;
  for (let pass = 0; pass < 5; pass++)
    for (const [text, want] of cases) {
      const t = performance.now();
      let actual = "";
      for await (const event of gateway.run(text, { baseline }))
        actual += event.text || "";
      times.push(performance.now() - t);
      if (actual === want) correct++;
    }
  times.sort((a, b) => a - b);
  result.runs[baseline ? "always_large" : "routed"] = {
    correct,
    total: times.length,
    p95_ms: +times[Math.ceil(0.95 * times.length) - 1].toFixed(2),
    mean_ms: +(times.reduce((a, b) => a + b) / times.length).toFixed(2),
    estimated_usd: gateway.stats.estimated_usd,
    cache_hits: gateway.stats.hits,
  };
}
console.log(JSON.stringify(result, null, 2));
if (process.argv[2])
  await writeFile(process.argv[2], JSON.stringify(result, null, 2) + "\n");
if (Object.values(result.runs).some((r) => r.correct !== r.total))
  process.exitCode = 1;
