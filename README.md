# Switchboard Inference

A local LLM gateway for a fictional workshop's support desk. One chat endpoint routes approved FAQs to a small model, sends open-ended prompts to a larger model, and streams results as server-sent events. Try the complete routing workflow without an API key using two deterministic provider fixtures.

## Run

Requires Node.js 22.13 or later. Run `npm start` and send this request from another terminal.

```sh
curl http://127.0.0.1:8787/v1/chat/completions -H "Content-Type: application/json" -d '{"messages":[{"role":"user","content":"What are your opening hours?"}],"stream":true}'
```

Repeat with “Operating hours” to get a cache hit. “Opening hours on Sunday?” goes to the large provider because the qualifier changes the question. Set `stream` to false to get a single JSON response. The response includes the route and estimated cost.

## Providers and routing

The compact semantic cache uses binary word vectors with curated support-domain synonyms. Only an exact concept-vector match to one of three public FAQ topics can populate or read a cache entry. Entries expire after 60 seconds. The API accepts one user message per request. Run the loopback service for a single workshop.

Configure each upstream independently with `SMALL_URL`, `SMALL_MODEL`, `SMALL_KEY` and their `LARGE_` equivalents. The URL is the OpenAI-compatible base ending in `/v1`. A running local server can omit its key. The first provider can fail over before it emits text. A failure after text starts is signaled to the client as an interrupted stream. Provider calls share the request deadline.

Set `SMALL_SYSTEM` and `LARGE_SYSTEM` to supply each model with the workshop policy. The [live CPU run](live-models.json) used Ollama to route requests to Qwen2.5 0.5B and 1.5B. The paraphrased FAQ returned an identical cached answer in 3 ms in this run. The complex prompt reached the larger model and produced an imprecise comparison. The [workflow](https://github.com/phatnguyen196-solverboiz/switchboard-inference/actions/runs/46883262389) checks routes and cache equality.

`/metrics` exposes Prometheus counters for requests, errors, completions, cache hits, fallback attempts, missing usage, cumulative latency and estimated USD. Configure `SMALL_INPUT_RATE`, `SMALL_OUTPUT_RATE`, `LARGE_INPUT_RATE` and `LARGE_OUTPUT_RATE` in USD per million tokens. Defaults are illustrative. Missing upstream token usage produces a null cost. Partial requests may incur provider charges outside this estimator.

## Evidence

Run `npm test` for the HTTP, SSE, routing, expiry and failure tests. Run `npm run benchmark` to compare an always-large policy against the routed policy on the same 40 synthetic requests. Exact agreement with the authored answers measures this fixture's behavior. Simulated token counts, tariffs and provider waits are local assumptions. See the [recorded benchmark](benchmark.json).
