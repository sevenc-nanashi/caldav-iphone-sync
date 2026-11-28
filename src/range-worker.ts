import { parentPort, workerData } from "node:worker_threads";
import { HttpError } from "./common.js";
import { matchesRange, type Range } from "./ical.js";
import type { Resource } from "./store.js";

const { resources, range } = workerData as {
  resources: Resource[];
  range: Range;
};
try {
  const budget = { remaining: 100000 };
  const ids = resources
    .filter((resource) => matchesRange(resource, range, budget))
    .map((resource) => resource.id);
  parentPort!.postMessage({ ids });
} catch (error) {
  parentPort!.postMessage({
    status: error instanceof HttpError ? error.status : 400,
    message: error instanceof HttpError ? error.message : "Calendar recurrence cannot be evaluated",
  });
}
