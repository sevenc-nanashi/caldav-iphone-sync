import type { IncomingMessage } from "node:http";
import { serve, type HttpBindings } from "@hono/node-server";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import * as v from "valibot";
import { HttpError, secretEquals } from "./common.js";
import { serveDav } from "./dav.js";
import { BeginSchema, EndSchema, Store } from "./store.js";

const Required = v.pipe(v.string(), v.minLength(1));
const config = v.parse(
  v.object({
    PUSH_TOKEN: Required,
    CALDAV_USER: v.pipe(Required, v.regex(/^[^:\r\n]+$/)),
    CALDAV_PASSWORD: Required,
    PUBLIC_URL: v.pipe(
      v.string(),
      v.url(),
      v.transform((value) => new URL(value)),
      v.check(
        (url) =>
          ["https:", "http:"].includes(url.protocol) &&
          url.pathname === "/" &&
          !url.search &&
          !url.hash &&
          !url.username &&
          !url.password,
        "PUBLIC_URL must be an HTTP(S) origin",
      ),
    ),
    PORT: v.optional(
      v.pipe(
        v.string(),
        v.regex(/^\d+$/),
        v.transform(Number),
        v.integer(),
        v.minValue(1),
        v.maxValue(65535),
      ),
      "3000",
    ),
    DATA_DIR: v.optional(Required, "./data"),
  }),
  process.env,
);

const store = new Store(config.DATA_DIR);
await store.load();

async function readBody(req: IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > limit) {
      req.resume();
      throw new HttpError(413, "Request body is too large");
    }
    chunks.push(chunk);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new HttpError(400, "Request must be UTF-8");
  }
}
function json(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
}
const Index = v.pipe(v.string(), v.regex(/^(0|[1-9]\d{0,3})$/), v.transform(Number));

const app = new Hono<{ Bindings: HttpBindings }>();

app.use("/push-events/*", async (c, next) => {
  if (c.req.method !== "POST") throw new HttpError(405, "Use POST");
  const expected = `Bearer ${config.PUSH_TOKEN}`;
  if (!secretEquals(c.req.header("Authorization") ?? "", expected)) {
    throw new HttpError(401, "Unauthorized");
  }
  await next();
});

app.post("/push-events/begin", async (c) => {
  const body = await readBody(c.env.incoming, 8 * 1024 * 1024);
  return c.json({ id: store.begin(v.parse(BeginSchema, json(body))) });
});

app.post("/push-events/:id{[0-9a-f-]{36}}/append/:index", async (c) => {
  const body = await readBody(c.env.incoming, 8 * 1024 * 1024);
  store.append(c.req.param("id"), v.parse(Index, c.req.param("index")), body);
  return c.json({ ok: true });
});

app.post("/push-events/:id{[0-9a-f-]{36}}/end", async (c) => {
  const body = await readBody(c.env.incoming, 8 * 1024 * 1024);
  await store.end(c.req.param("id"), v.parse(EndSchema, json(body)).count);
  return c.json({ ok: true });
});

app.on("ALL", ["/", "/.well-known/caldav", "/principals/*", "/calendars/*"], async (c) => {
  const body = await readBody(c.env.incoming, 1024 * 1024);
  const expected = `Basic ${Buffer.from(`${config.CALDAV_USER}:${config.CALDAV_PASSWORD}`).toString("base64")}`;
  if (!secretEquals(c.req.header("Authorization") ?? "", expected)) {
    throw new HttpError(401, "Unauthorized");
  }

  return serveDav(c, c.req.path, body, store.snapshot, config.PUBLIC_URL);
});

app.notFound(() => {
  throw new HttpError(404, "Not found");
});

app.onError((error, c) => {
  const status = error instanceof HttpError ? error.status : v.isValiError(error) ? 400 : 500;
  const message =
    error instanceof HttpError
      ? error.message
      : status === 400
        ? "Invalid request"
        : "Internal server error";
  if (status === 500) console.error(JSON.stringify({ event: "request_failed", error: error.name }));
  return c.newResponse(message + "\n", {
    status: status as ContentfulStatusCode,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
});

const server = serve(
  {
    fetch: app.fetch,
    port: config.PORT,
    hostname: "0.0.0.0",
    serverOptions: { requestTimeout: 30000, headersTimeout: 10000 },
  },
  () => console.info(`Listening on port ${config.PORT}`),
);
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.on(signal, () => {
    server.close();
  });
