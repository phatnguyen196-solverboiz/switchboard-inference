import { performance } from "node:perf_hooks";

export const catalog = [
  {
    words: ["opening", "hours"],
    answer: "The workshop opens Monday to Friday, 09:00–17:00.",
  },
  {
    words: ["refund", "window"],
    answer: "Unused products can be returned within 14 days.",
  },
  {
    words: ["delivery", "time"],
    answer: "Standard delivery takes three business days.",
  },
];
const synonyms = {
  operating: "opening",
  business: "opening",
  returns: "refund",
  return: "refund",
  period: "window",
  shipping: "delivery",
  times: "time",
};
const stop = new Set(
  "what are is the your our standard policy please tell me about for of does take how long".split(
    " ",
  ),
);
function vector(text) {
  return [
    ...new Set(
      (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [])
        .filter((w) => !stop.has(w))
        .map((w) => synonyms[w] || w),
    ),
  ];
}
export function topic(text) {
  const words = vector(text);
  // Exact cosine agreement in the approved FAQ vocabulary keeps qualifiers out of the cache.
  return catalog.find(
    (c) =>
      words.length === c.words.length &&
      c.words.every((w) => words.includes(w)),
  );
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export function fixture(name) {
  return async function* (text) {
    await sleep(name === "small" ? 3 : 10);
    const answer =
      topic(text)?.answer ||
      (name === "large" && /compare/i.test(text)
        ? "Refunds have a 14-day window. Standard delivery takes three business days."
        : "This workshop fixture has no answer for that request.");
    for (const chunk of answer.match(/.{1,16}/gu)) yield { text: chunk };
    yield {
      usage: {
        prompt_tokens: Math.ceil(text.length / 4),
        completion_tokens: Math.ceil(answer.length / 4),
      },
    };
  };
}

export function compatible(base, model, key, system) {
  return async function* (text, signal) {
    const res = await fetch(base.replace(/\/$/, "") + "/chat/completions", {
      method: "POST",
      signal,
      headers: {
        "Content-Type": "application/json",
        ...(key && { Authorization: "Bearer " + key }),
      },
      body: JSON.stringify({
        model,
        messages: [
          ...(system ? [{ role: "system", content: system }] : []),
          { role: "user", content: text },
        ],
        stream: true,
        stream_options: { include_usage: true },
      }),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw Error("Provider returned " + res.status);
    }
    let buffer = "";
    for await (const part of res.body.pipeThrough(new TextDecoderStream())) {
      buffer += part;
      let end;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end).trimEnd();
        buffer = buffer.slice(end + 1);
        if (!line.startsWith("data:")) continue;
        const value = line.slice(5).trim();
        if (value === "[DONE]") return;
        const obj = JSON.parse(value);
        if (obj.error) throw Error("Provider stream error");
        if (obj.choices?.[0]?.delta?.content)
          yield { text: obj.choices[0].delta.content };
        if (obj.usage) yield { usage: obj.usage };
      }
    }
    throw Error("Incomplete provider stream");
  };
}

export class Gateway {
  constructor(
    providers,
    {
      ttl = 60_000,
      now = Date.now,
      prices = { small: [0.2, 0.6], large: [2, 6] },
    } = {},
  ) {
    this.providers = providers;
    this.ttl = ttl;
    this.now = now;
    this.prices = prices;
    this.cache = new Map();
    this.stats = {
      requests: 0,
      completed: 0,
      hits: 0,
      errors: 0,
      provider_errors: 0,
      fallbacks: 0,
      usage_missing: 0,
      estimated_usd: 0,
      latency_ms_sum: 0,
    };
  }
  async *run(
    text,
    { baseline = false, signal = AbortSignal.timeout(30000) } = {},
  ) {
    const start = performance.now();
    this.stats.requests++;
    const entry = topic(text);
    const route = !baseline && entry ? "small" : "large";
    const cached = !baseline && entry && this.cache.get(entry);
    try {
      signal.throwIfAborted();
      if (cached && cached.expires > this.now()) {
        this.stats.hits++;
        this.stats.completed++;
        yield { text: cached.answer };
        yield { route: "cache", cost: 0 };
        return;
      }
      const routes = baseline
        ? [route]
        : [route, route === "small" ? "large" : "small"];
      for (const [index, name] of routes.entries()) {
        let answer = "",
          usage;
        try {
          for await (const event of this.providers[name](text, signal)) {
            signal.throwIfAborted();
            if (event.text) {
              answer += event.text;
              yield { text: event.text };
            }
            if (event.usage) usage = event.usage;
          }
          signal.throwIfAborted();
          if (!answer) throw Error("Empty completion");
        } catch (error) {
          this.stats.provider_errors++;
          if (signal.aborted || answer || index + 1 === routes.length)
            throw error;
          this.stats.fallbacks++;
          continue;
        }
        const [input, output] = this.prices[name];
        const cost =
          Number.isFinite(usage?.prompt_tokens) &&
          Number.isFinite(usage?.completion_tokens)
            ? (usage.prompt_tokens * input + usage.completion_tokens * output) /
              1e6
            : null;
        if (cost === null) this.stats.usage_missing++;
        else this.stats.estimated_usd += cost;
        if (!baseline && entry)
          this.cache.set(entry, { answer, expires: this.now() + this.ttl });
        this.stats.completed++;
        yield { route: name, cost };
        return;
      }
    } catch (error) {
      this.stats.errors++;
      throw error;
    } finally {
      this.stats.latency_ms_sum += performance.now() - start;
    }
  }
}
