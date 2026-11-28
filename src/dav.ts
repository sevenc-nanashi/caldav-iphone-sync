import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import type { HttpBindings } from "@hono/node-server";
import type { Context } from "hono";
import type { StatusCode } from "hono/utils/http-status";
import Koa, { type Context as KoaContext } from "koa";
import caldavAdapter from "caldav-adapter";
import { etag, HttpError } from "./common.js";
import { filterRange, queryResources } from "./dav-query.js";
import type { Range } from "./ical.js";
import type { Resource, Snapshot } from "./store.js";
import { CAL, DAV, child, is, parseXml, tag } from "./xml.js";

const HOME = "/calendars/iphone/";
const PRINCIPAL = "/principals/iphone/";
const ALLOW = "OPTIONS, PROPFIND, REPORT, GET, HEAD";
const koa = new Koa();
const defaultProperties = [
  "resourcetype",
  "displayname",
  "current-user-principal",
  "current-user-privilege-set",
  "getetag",
  "getcontenttype",
];

export async function serveDav(
  c: Context<{ Bindings: HttpBindings }>,
  path: string,
  body: string,
  snapshot: Snapshot,
  publicUrl: URL,
) {
  c.header("DAV", "1, calendar-access");
  c.header("Allow", ALLOW);
  // Keep Koa's response isolated; only Hono writes to the client connection.
  const response = new ServerResponse(c.env.incoming);
  const ctx = koa.createContext(c.env.incoming, response);
  await handleDav(ctx, path, body, snapshot, publicUrl);
  const headers = new Headers();
  for (const [name, value] of Object.entries(response.getHeaders())) {
    for (const item of Array.isArray(value) ? value : [String(value)]) headers.append(name, item);
  }
  return c.newResponse(
    c.req.method === "HEAD" || ctx.status === 204 || ctx.status === 304
      ? null
      : (ctx.body as string),
    { status: ctx.status as StatusCode, headers },
  );
}

async function handleDav(
  ctx: KoaContext,
  path: string,
  body: string,
  snapshot: Snapshot,
  publicUrl: URL,
) {
  ctx.set("DAV", "1, calendar-access");
  ctx.set("Allow", ALLOW);
  if (path === "/.well-known/caldav") {
    ctx.redirect(new URL("/", publicUrl).href);
    ctx.status = 301;
    return;
  }
  if (ctx.method === "OPTIONS") {
    ctx.status = 204;
    return;
  }
  if (!["PROPFIND", "REPORT", "GET", "HEAD"].includes(ctx.method))
    throw new HttpError(405, "Read-only CalDAV");

  const calendars = snapshot.calendars.map((calendar) => ({
    ...calendar,
    color: calendar.color?.length === 7 ? calendar.color + "FF" : calendar.color,
    readonly: true,
    has_vevent: true,
    has_vtodo: false,
    synctoken: `urn:sha256:${etag(calendar.resources.map((r) => r.id + r.etag).join("\n")).slice(1, -1)}`,
  }));
  const calendar = calendars.find((item) => path.startsWith(`${HOME}${item.id}/`));
  const calendarUrl = calendar && `${HOME}${calendar.id}/`;
  const resource = calendar?.resources.find((item) => path === `${calendarUrl}${item.id}.ics`);
  if (!["/", PRINCIPAL, HOME].includes(path) && path !== calendarUrl && !resource)
    throw new HttpError(404, "Not found");
  if (["GET", "HEAD"].includes(ctx.method) && !resource)
    throw new HttpError(405, "Use PROPFIND to list calendars");

  let root = body.trim() ? parseXml(body) : undefined;
  if (ctx.method === "PROPFIND") {
    if (!["0", "1"].includes(ctx.get("Depth"))) {
      ctx.status = 403;
      ctx.type = "application/xml";
      ctx.body = '<d:error xmlns:d="DAV:"><d:propfind-finite-depth/></d:error>';
      return;
    }
    if (root && (!is(root, DAV, "propfind") || root.children.length !== 1))
      throw new HttpError(400, "Expected DAV:propfind with one selection");
    const mode = root?.children[0];
    if (mode && !is(mode, DAV, "prop") && !is(mode, DAV, "allprop"))
      throw new HttpError(403, "Unsupported PROPFIND selection");
    if (!mode || is(mode, DAV, "allprop")) {
      body = `<d:propfind xmlns:d="DAV:"><d:prop>${defaultProperties.map((name) => `<d:${name}/>`).join("")}</d:prop></d:propfind>`;
      root = parseXml(body);
    }
  }

  let range: Range | undefined;
  if (ctx.method === "REPORT") {
    if (!calendar || path !== calendarUrl)
      throw new HttpError(403, "REPORT requires a calendar URL");
    if (!root) throw new HttpError(400, "Missing XML document");
    if (is(root, CAL, "calendar-query")) {
      if (root.children.some((node) => !is(node, DAV, "prop") && !is(node, CAL, "filter")))
        throw new HttpError(403, "Unsupported query element");
      const filters = root.children.filter((node) => is(node, CAL, "filter"));
      if (filters.length !== 1) throw new HttpError(400, "calendar-query requires one filter");
      range = filterRange(filters[0]!);
    } else if (is(root, CAL, "calendar-multiget")) {
      if (root.children.some((node) => !is(node, DAV, "prop") && !is(node, DAV, "href")))
        throw new HttpError(403, "Unsupported report element");
      for (const href of root.children.filter((node) => is(node, DAV, "href"))) {
        let url: URL;
        try {
          url = new URL(href.text, publicUrl);
        } catch {
          throw new HttpError(400, "Invalid href");
        }
        if (
          url.origin !== publicUrl.origin ||
          url.search ||
          url.hash ||
          !url.pathname.startsWith(calendarUrl!) ||
          url.pathname.slice(calendarUrl!.length).includes("/")
        )
          throw new HttpError(403, "href must belong to this calendar");
      }
    } else if (is(root, DAV, "sync-collection")) {
      if (
        root.children.some(
          (node) => node.uri !== DAV || !["prop", "sync-token", "sync-level"].includes(node.name),
        )
      )
        throw new HttpError(403, "Unsupported sync element");
      if (child(root, DAV, "sync-level")?.text !== "1")
        throw new HttpError(400, "sync-level must be 1");
      const token = child(root, DAV, "sync-token");
      if (!token) throw new HttpError(400, "Missing sync-token");
      // shortcut: no change history; changed snapshots require a full client resync.
      if (token.text && token.text !== calendar.synctoken) {
        ctx.status = 403;
        ctx.type = "application/xml";
        ctx.body = '<d:error xmlns:d="DAV:"><d:valid-sync-token/></d:error>';
        return;
      }
    } else {
      throw new HttpError(403, "Unsupported report");
    }
    if (root.children.filter((node) => is(node, DAV, "prop")).length !== 1)
      throw new HttpError(400, "REPORT requires one DAV:prop");
  }
  for (const prop of root ? (child(root, DAV, "prop")?.children ?? []) : []) {
    if (
      is(prop, CAL, "calendar-data") &&
      (prop.children.length ||
        Object.keys(prop.attributes).some((name) => !["content-type", "version"].includes(name)) ||
        (prop.attributes["content-type"] !== undefined &&
          prop.attributes["content-type"] !== "text/calendar") ||
        (prop.attributes.version !== undefined && prop.attributes.version !== "2.0"))
    )
      throw new HttpError(403, "Partial or expanded calendar-data is not supported");
  }

  const getCalendar = (id: string) => {
    const found = calendars.find((item) => item.id === id);
    if (!found) throw new HttpError(404, "Calendar not found");
    return found;
  };
  const event = (item: Resource) => ({ ...item, eventId: item.id });
  const middleware = caldavAdapter({
    calendarRoot: "calendars",
    principalRoot: "principals",
    // Credentials were checked by the shared authentication middleware.
    authenticate: (_ctx, credentials) =>
      credentials.principalId && credentials.principalId !== "iphone"
        ? false
        : { principalId: "iphone", principalName: "iPhone Calendar" },
    data: {
      getCalendarsForPrincipal: () => calendars,
      getCalendar: (_ctx, lookup) => getCalendar(lookup.calendarId),
      getCalendarId: (_ctx, item) => item.id,
      getEventsForCalendar: (_ctx, lookup) =>
        lookup.syncToken ? [] : getCalendar(lookup.calendarId).resources.map(event),
      getEventsByDate: async (_ctx, lookup) => {
        if (!range) throw new HttpError(400, "Missing validated time range");
        return (await queryResources(getCalendar(lookup.calendarId).resources, range)).map(event);
      },
      getEvent: (_ctx, lookup) => {
        const item = getCalendar(lookup.calendarId).resources.find(
          (item) => item.id === lookup.eventId.replace(/\.ics$/, ""),
        );
        return item && event(item);
      },
      getETag: (_ctx, item) => item.etag,
      buildICS: (_ctx, item) => item.ics,
    },
  });

  // The adapter reads req itself; replay only the bounded, validated body.
  const request = ctx.req;
  const replay = new IncomingMessage(new Socket());
  replay.headers = { ...request.headers, "content-type": "application/xml" };
  replay.url = request.url;
  replay.method = request.method === "HEAD" ? "GET" : request.method;
  if (resource && ctx.method === "PROPFIND") {
    replay.method = "REPORT";
    replay.url = calendarUrl;
    body = `<c:calendar-multiget xmlns:c="${CAL}" xmlns:d="DAV:"><d:prop>${child(
      root!,
      DAV,
      "prop",
    )!
      .children.map((prop) => tag(prop))
      .join("")}</d:prop><d:href>${path}</d:href></c:calendar-multiget>`;
  }
  replay.headers["content-length"] = String(Buffer.byteLength(body));
  delete replay.headers["transfer-encoding"];
  replay.push(Buffer.from(body));
  replay.push(null);
  ctx.req = ctx.request.req = replay;
  try {
    await middleware(ctx, async () => {
      throw new HttpError(404, "Not found");
    });
  } finally {
    ctx.req = ctx.request.req = request;
    ctx.set("DAV", "1, calendar-access");
    ctx.set("Allow", ALLOW);
  }
  if (resource && ["GET", "HEAD"].includes(ctx.method)) {
    ctx.length = Buffer.byteLength(resource.ics);
    const condition = ctx.get("If-None-Match");
    if (
      condition === "*" ||
      condition.split(",").some((value) => value.trim().replace(/^W\//, "") === resource.etag)
    )
      ctx.status = 304;
  }
}
