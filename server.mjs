import http from "node:http";
import { pathToFileURL } from "node:url";
import { Gateway, fixture, compatible } from "./gateway.mjs";

export function server(gateway) {
  return http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/metrics") {
      res.setHeader("Content-Type", "text/plain; version=0.0.4");
      return res.end(
        Object.entries(gateway.stats)
          .map(([key, value]) => "switchboard_" + key + " " + value + "\n")
          .join(""),
      );
    }
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
      res.writeHead(404);
      return res.end();
    }
    let input,
      size = 0;
    try {
      const chunks = [];
      for await (const block of req) {
        size += block.length;
        if (size > 32768) throw Error("Request too large");
        chunks.push(block);
      }
      input = JSON.parse(Buffer.concat(chunks));
      if (
        !Array.isArray(input?.messages) ||
        input.messages.length !== 1 ||
        input.messages[0]?.role !== "user" ||
        typeof input.messages[0].content !== "string" ||
        !input.messages[0].content.trim() ||
        ![undefined, true, false].includes(input.stream)
      )
        throw Error("Supply one user message");
    } catch {
      res.writeHead(400);
      return res.end("Invalid chat request");
    }
    const controller = new AbortController(),
      signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
    res.on("close", () => controller.abort());
    const sse = (x) => res.write("data: " + JSON.stringify(x) + "\n\n");
    try {
      let content = "",
        meta;
      for await (const event of gateway.run(input.messages[0].content, {
        signal,
      })) {
        if (event.text) {
          if (input.stream) {
            if (!res.headersSent)
              res.writeHead(200, {
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-cache",
              });
            sse({ choices: [{ index: 0, delta: { content: event.text } }] });
          } else content += event.text;
        } else meta = event;
      }
      if (input.stream) {
        sse({ choices: [], gateway: meta });
        res.end("data: [DONE]\n\n");
      } else {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content } }],
            gateway: meta,
          }),
        );
      }
    } catch {
      if (res.destroyed) return;
      if (res.headersSent) {
        sse({ error: { message: "Interrupted provider stream" } });
        res.end();
      } else {
        res.writeHead(502);
        res.end("Providers unavailable");
      }
    }
  });
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const providers = {},
    prices = {};
  for (const name of ["small", "large"]) {
    const prefix = name.toUpperCase(),
      env = process.env,
      url = env[prefix + "_URL"];
    if (url && !env[prefix + "_MODEL"])
      throw Error(prefix + "_MODEL is required");
    providers[name] = url
      ? compatible(
          url,
          env[prefix + "_MODEL"],
          env[prefix + "_KEY"],
          env[prefix + "_SYSTEM"],
        )
      : fixture(name);
    prices[name] = [
      Number(env[prefix + "_INPUT_RATE"] ?? (name === "small" ? 0.2 : 2)),
      Number(env[prefix + "_OUTPUT_RATE"] ?? (name === "small" ? 0.6 : 6)),
    ];
    if (!prices[name].every((x) => Number.isFinite(x) && x >= 0))
      throw Error("Invalid token prices");
  }
  const port = Number(process.env.PORT || 8787);
  server(new Gateway(providers, { prices })).listen(port, "127.0.0.1", () =>
    console.log("Gateway listening on http://127.0.0.1:" + port),
  );
}
