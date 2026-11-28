import { Worker } from "node:worker_threads";
import * as v from "valibot";
import { HttpError } from "./common.js";
import type { Range } from "./ical.js";
import type { Resource } from "./store.js";
import { CAL, is, type Element } from "./xml.js";

let querying = false;

export async function queryResources(resources: Resource[], range: Range): Promise<Resource[]> {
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
export function filterRange(filter: Element): Range | undefined {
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
