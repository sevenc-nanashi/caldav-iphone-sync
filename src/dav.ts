import type { Context } from "hono";
import { Worker } from "node:worker_threads";
import * as v from "valibot";
import { etag, HttpError, xml } from "./common.js";
import type { Range } from "./ical.js";
import type { Calendar, Resource, Snapshot } from "./store.js";
import { APPLE, CAL, CS, DAV, child, is, key, parseXml, tag, type Element } from "./xml.js";

const HOME = "/calendars/";
const PRINCIPAL = "/principals/iphone/";
let querying = false;

async function queryResources(resources: Resource[], range: Range): Promise<Resource[]> {
  if (querying) throw new HttpError(503, "A range query is already in progress; retry later");
  querying = true;
  let worker: Worker | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    worker = new Worker(new URL("./range-worker.js", import.meta.url), {
      workerData: { resources, range },
    });
    const ids = await new Promise<string[]>((resolve, reject) => {
      timer = setTimeout(() => reject(new HttpError(507, "Range query exceeded 3 seconds")), 3000);
      worker!.once("message", (result: { ids: string[] } | { status: number; message: string }) => {
        if ("ids" in result) resolve(result.ids);
        else reject(new HttpError(result.status, result.message));
      });
      worker!.once("error", reject);
      worker!.once("exit", () => reject(new HttpError(500, "Range query worker exited")));
    });
    const selected = new Set(ids);
    return resources.filter((resource) => selected.has(resource.id));
  } finally {
    clearTimeout(timer);
    await worker?.terminate();
    querying = false;
  }
}
const calendarPath = (calendar: Calendar) => `${HOME}${calendar.id}/`;
const resourcePath = (calendar: Calendar, resource: Resource) =>
  `${calendarPath(calendar)}${resource.id}.ics`;
interface Target {
  path: string;
  kind: "root" | "principal" | "home" | "calendar" | "resource";
  calendar?: Calendar;
  resource?: Resource;
}
const ref = (path: string) => `<d:href>${xml(path)}</d:href>`;
const report = (name: string) =>
  `<d:supported-report><d:report><c:${name}/></d:report></d:supported-report>`;
const standard = (name: string, uri = DAV): Element => ({
  uri,
  name,
  attributes: {},
  children: [],
  text: "",
});
const defaultProps = [
  "resourcetype",
  "displayname",
  "current-user-principal",
  "current-user-privilege-set",
  "getetag",
  "getcontenttype",
  "getcontentlength",
].map((name) => standard(name));

function resolve(path: string, snapshot: Snapshot): Target {
  if (path === "/") return { path, kind: "root" };
  if (path === PRINCIPAL) return { path, kind: "principal" };
  if (path === HOME) return { path, kind: "home" };
  for (const calendar of snapshot.calendars) {
    if (path === calendarPath(calendar)) return { path, kind: "calendar", calendar };
    const resource = calendar.resources.find(
      (resource) => path === resourcePath(calendar, resource),
    );
    if (resource) return { path, kind: "resource", calendar, resource };
  }
  throw new HttpError(404, "Not found");
}

function properties(target: Target): Map<string, string> {
  const result = new Map<string, string>();
  const set = (uri: string, name: string, value: string) => result.set(`${uri}|${name}`, value);
  const collection = target.kind !== "resource";
  set(
    DAV,
    "resourcetype",
    `${collection ? "<d:collection/>" : ""}${target.kind === "principal" ? "<d:principal/>" : ""}${target.kind === "calendar" ? "<c:calendar/>" : ""}`,
  );
  set(DAV, "displayname", xml(target.calendar ? target.calendar.name : "iPhone Calendar"));
  set(DAV, "current-user-principal", ref(PRINCIPAL));
  set(DAV, "owner", ref(PRINCIPAL));
  set(DAV, "current-user-privilege-set", "<d:privilege><d:read/></d:privilege>");
  if (target.kind === "principal") {
    set(DAV, "principal-URL", ref(PRINCIPAL));
    set(CAL, "calendar-home-set", ref(HOME));
  }
  if (target.kind === "calendar") {
    const calendar = target.calendar!;
    set(CAL, "supported-calendar-component-set", '<c:comp name="VEVENT"/>');
    set(
      CAL,
      "supported-calendar-data",
      '<c:calendar-data content-type="text/calendar" version="2.0"/>',
    );
    set(DAV, "supported-report-set", report("calendar-query") + report("calendar-multiget"));
    set(
      CS,
      "getctag",
      xml(etag(calendar.resources.map((resource) => resource.id + resource.etag).join("\n"))),
    );
    if (calendar.color)
      set(
        APPLE,
        "calendar-color",
        xml(calendar.color.length === 7 ? calendar.color + "FF" : calendar.color),
      );
  }
  if (target.resource) {
    set(DAV, "getetag", xml(target.resource.etag));
    set(DAV, "getcontenttype", "text/calendar; charset=utf-8");
    set(DAV, "getcontentlength", String(Buffer.byteLength(target.resource.ics)));
    set(CAL, "calendar-data", xml(target.resource.ics));
  }
  return result;
}

function response(target: Target, requested: Element[], namesOnly = false) {
  const values = properties(target);
  const found: string[] = [],
    missing: string[] = [];
  for (const prop of requested) {
    if (
      is(prop, CAL, "calendar-data") &&
      (prop.children.length ||
        Object.keys(prop.attributes).some((name) => !["content-type", "version"].includes(name)) ||
        (prop.attributes["content-type"] !== undefined &&
          prop.attributes["content-type"] !== "text/calendar") ||
        (prop.attributes.version !== undefined && prop.attributes.version !== "2.0"))
    ) {
      throw new HttpError(403, "Partial or expanded calendar-data is not supported");
    }
    const value = values.get(key(prop));
    if (value === undefined) missing.push(tag(prop));
    else found.push(tag(prop, namesOnly ? "" : value));
  }
  const propstat = (items: string[], status: string) =>
    items.length || (status === "200 OK" && requested.length === 0)
      ? `<d:propstat><d:prop>${items.join("")}</d:prop><d:status>HTTP/1.1 ${status}</d:status></d:propstat>`
      : "";
  return `<d:response>${ref(target.path)}${propstat(found, "200 OK")}${propstat(missing, "404 Not Found")}</d:response>`;
}

function multistatus(c: Context, responses: string[]) {
  return c.body(
    `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:" xmlns:c="${CAL}">${responses.join("")}</d:multistatus>`,
    207,
    { "Content-Type": "application/xml; charset=utf-8" },
  );
}

const DateSchema = v.pipe(
  v.string(),
  v.regex(/^\d{8}T\d{6}Z$/),
  v.transform(
    (value) =>
      `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}T${value.slice(9, 11)}:${value.slice(11, 13)}:${value.slice(13, 15)}.000Z`,
  ),
  v.check((value) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value),
  v.transform((value) => Date.parse(value) / 1000),
);
function filterRange(filter: Element): Range | undefined {
  if (filter.children.length !== 1) throw new HttpError(403, "Unsupported calendar filter");
  const root = filter.children[0]!;
  if (
    !is(root, CAL, "comp-filter") ||
    root.attributes.name !== "VCALENDAR" ||
    Object.keys(root.attributes).length !== 1 ||
    root.children.length > 1
  )
    throw new HttpError(403, "Unsupported calendar filter");
  if (!root.children.length) return;
  const event = root.children[0]!;
  if (
    !is(event, CAL, "comp-filter") ||
    event.attributes.name !== "VEVENT" ||
    Object.keys(event.attributes).length !== 1 ||
    event.children.length > 1
  )
    throw new HttpError(403, "Unsupported event filter");
  if (!event.children.length) return;
  const range = event.children[0]!;
  if (
    !is(range, CAL, "time-range") ||
    range.children.length ||
    Object.keys(range.attributes).some((name) => name !== "start" && name !== "end") ||
    (!range.attributes.start && !range.attributes.end)
  )
    throw new HttpError(403, "Unsupported time range");
  const start =
    range.attributes.start === undefined ? -Infinity : v.parse(DateSchema, range.attributes.start);
  const end =
    range.attributes.end === undefined ? Infinity : v.parse(DateSchema, range.attributes.end);
  if (start >= end) throw new HttpError(400, "Invalid time range");
  return { start, end };
}

export async function serveDav(
  c: Context,
  path: string,
  body: string,
  snapshot: Snapshot,
  publicUrl: URL,
) {
  c.header("DAV", "1, calendar-access");
  c.header("Allow", "OPTIONS, PROPFIND, REPORT, GET, HEAD");
  if (path === "/.well-known/caldav") {
    return c.redirect(new URL("/", publicUrl).href, 301);
  }
  if (c.req.method === "OPTIONS") {
    return c.body(null, 204);
  }
  if (!["PROPFIND", "REPORT", "GET", "HEAD"].includes(c.req.method))
    throw new HttpError(405, "Read-only CalDAV");
  const target = resolve(path, snapshot);
  if (c.req.method === "GET" || c.req.method === "HEAD") {
    if (!target.resource) throw new HttpError(405, "Use PROPFIND to list calendars");
    const resource = target.resource;
    c.header("ETag", resource.etag);
    const condition = c.req.header("If-None-Match");
    if (
      condition &&
      (condition === "*" ||
        condition.split(",").some((value) => value.trim().replace(/^W\//, "") === resource.etag))
    ) {
      return c.body(null, 304);
    }
    return c.newResponse(c.req.method === "HEAD" ? null : resource.ics, 200, {
      "Content-Type": "text/calendar; charset=utf-8",
      "Content-Length": String(Buffer.byteLength(resource.ics)),
    });
  }
  if (c.req.method === "PROPFIND") {
    const root = body.trim()
      ? parseXml(body)
      : { ...standard("propfind"), children: [standard("allprop")] };
    if (!is(root, DAV, "propfind")) throw new HttpError(400, "Expected DAV:propfind");
    const mode = root.children[0];
    if (
      !mode ||
      root.children.length !== 1 ||
      mode.uri !== DAV ||
      !["prop", "allprop", "propname"].includes(mode.name)
    )
      throw new HttpError(400, "Unsupported PROPFIND selection");
    const depth = c.req.header("Depth");
    if (depth !== "0" && depth !== "1") {
      return c.body('<d:error xmlns:d="DAV:"><d:propfind-finite-depth/></d:error>', 403, {
        "Content-Type": "application/xml; charset=utf-8",
      });
    }
    const targets = [target];
    if (depth === "1") {
      if (target.kind === "root")
        targets.push(resolve(PRINCIPAL, snapshot), resolve(HOME, snapshot));
      if (target.kind === "home")
        targets.push(
          ...snapshot.calendars.map((calendar) => resolve(calendarPath(calendar), snapshot)),
        );
      if (target.kind === "calendar")
        targets.push(
          ...target.calendar!.resources.map((resource): Target => ({
            path: resourcePath(target.calendar!, resource),
            kind: "resource",
            calendar: target.calendar,
            resource,
          })),
        );
    }
    return multistatus(
      c,
      targets.map((item) => {
        const props =
          mode.name === "prop"
            ? mode.children
            : mode.name === "propname"
              ? [...properties(item).keys()].map((key) => {
                  const split = key.lastIndexOf("|");
                  return standard(key.slice(split + 1), key.slice(0, split));
                })
              : defaultProps;
        return response(item, props, mode.name === "propname");
      }),
    );
  }
  if (target.kind !== "calendar") throw new HttpError(403, "REPORT requires a calendar URL");
  const reportRoot = parseXml(body);
  if (
    reportRoot.uri !== CAL ||
    !["calendar-query", "calendar-multiget"].includes(reportRoot.name)
  ) {
    return c.body('<d:error xmlns:d="DAV:"><d:supported-report/></d:error>', 403, {
      "Content-Type": "application/xml; charset=utf-8",
    });
  }
  const prop = child(reportRoot, DAV, "prop");
  if (!prop || reportRoot.children.filter((node) => is(node, DAV, "prop")).length !== 1)
    throw new HttpError(400, "REPORT requires one DAV:prop");
  if (reportRoot.name === "calendar-multiget") {
    if (reportRoot.children.some((node) => !is(node, DAV, "prop") && !is(node, DAV, "href")))
      throw new HttpError(403, "Unsupported report element");
    const responses = reportRoot.children
      .filter((node) => is(node, DAV, "href"))
      .map((href) => {
        let url: URL;
        try {
          url = new URL(href.text, publicUrl);
        } catch {
          throw new HttpError(400, "Invalid href");
        }
        const resource = target.calendar!.resources.find(
          (item) =>
            url.origin === publicUrl.origin &&
            !url.search &&
            !url.hash &&
            resourcePath(target.calendar!, item) === url.pathname,
        );
        if (!resource)
          return `<d:response>${ref(href.text)}<d:status>HTTP/1.1 404 Not Found</d:status></d:response>`;
        return response(
          {
            path: url.pathname,
            kind: "resource",
            calendar: target.calendar,
            resource,
          },
          prop.children,
        );
      });
    return multistatus(c, responses);
  }
  if (reportRoot.children.some((node) => !is(node, DAV, "prop") && !is(node, CAL, "filter")))
    throw new HttpError(403, "Unsupported query element");
  const filters = reportRoot.children.filter((node) => is(node, CAL, "filter"));
  if (filters.length !== 1) throw new HttpError(400, "calendar-query requires one filter");
  const range = filterRange(filters[0]!);
  const resources = range
    ? await queryResources(target.calendar!.resources, range)
    : target.calendar!.resources;
  return multistatus(
    c,
    resources.map((resource) =>
      response(
        {
          path: resourcePath(target.calendar!, resource),
          kind: "resource",
          calendar: target.calendar,
          resource,
        },
        prop.children,
      ),
    ),
  );
}
