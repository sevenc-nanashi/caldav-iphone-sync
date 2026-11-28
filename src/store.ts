import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import * as v from "valibot";
import { HttpError } from "./common.js";
import { importCalendars } from "./ical.js";

const Name = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(256),
  v.regex(/^[^\x00-\x1f\x7f\ufffe\uffff]+$/u),
);
export const BeginSchema = v.strictObject({
  calendars: v.pipe(
    v.array(
      v.strictObject({
        name: Name,
        color: v.optional(v.pipe(v.string(), v.regex(/^#[\da-fA-F]{6}(?:[\da-fA-F]{2})?$/))),
      }),
    ),
    v.maxLength(100),
  ),
});
export const EndSchema = v.strictObject({
  count: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(10000)),
});
export type Manifest = v.InferOutput<typeof BeginSchema>;
export interface Resource {
  id: string;
  uid: string;
  ics: string;
  etag: string;
}
export interface Calendar {
  id: string;
  name: string;
  color?: string;
  resources: Resource[];
}
export interface Snapshot {
  version: 1;
  calendars: Calendar[];
}
interface Session {
  id: string;
  started: number;
  manifest: Manifest;
  chunks: Map<number, string>;
  bytes: number;
  committing: boolean;
}

export class Store {
  snapshot: Snapshot = { version: 1, calendars: [] };
  private session?: Session;
  private completed?: { id: string; count: number };
  constructor(private directory: string) {}

  async load() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    try {
      this.snapshot = JSON.parse(
        await readFile(join(this.directory, "snapshot.json"), "utf8"),
      ) as Snapshot;
      if (this.snapshot.version !== 1) throw new Error("Unsupported snapshot version");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  begin(manifest: Manifest) {
    if (
      this.session &&
      (this.session.committing || Date.now() - this.session.started < 30 * 60 * 1000)
    ) {
      throw new HttpError(409, "A sync is already in progress");
    }
    const names = new Set<string>();
    for (const calendar of manifest.calendars) {
      if (names.has(calendar.name)) throw new HttpError(400, "Duplicate manifest calendar name");
      names.add(calendar.name);
    }
    this.session = {
      id: randomUUID(),
      started: Date.now(),
      manifest,
      chunks: new Map(),
      bytes: 0,
      committing: false,
    };
    return this.session.id;
  }

  private current(id: string) {
    const session = this.session;
    if (!session || session.id !== id) throw new HttpError(404, "Unknown sync");
    if (session.committing) throw new HttpError(409, "Sync is being committed");
    if (Date.now() - session.started >= 30 * 60 * 1000) {
      this.session = undefined;
      throw new HttpError(410, "Sync expired; begin again");
    }
    return session;
  }

  append(id: string, index: number, text: string) {
    const session = this.current(id);
    const previous = session.chunks.get(index);
    if (previous !== undefined) {
      if (previous !== text) throw new HttpError(409, "Chunk number already has different content");
      return;
    }
    if (session.bytes + Buffer.byteLength(text) > 32 * 1024 * 1024)
      throw new HttpError(413, "Sync exceeds 32 MiB");
    importCalendars([text], session.manifest);
    session.chunks.set(index, text);
    session.bytes += Buffer.byteLength(text);
  }

  async end(id: string, count: number) {
    if (this.completed?.id === id) {
      if (this.completed.count !== count)
        throw new HttpError(409, "Completed sync has a different count");
      return;
    }
    const session = this.current(id);
    if (session.chunks.size !== count) throw new HttpError(409, "Chunk count mismatch");
    const chunks: string[] = [];
    for (let index = 0; index < count; index++) {
      const chunk = session.chunks.get(index);
      if (chunk === undefined) throw new HttpError(409, "Missing chunk");
      chunks.push(chunk);
    }
    const next: Snapshot = {
      version: 1,
      calendars: importCalendars(chunks, session.manifest),
    };
    session.committing = true;
    const temporary = join(this.directory, "snapshot.tmp");
    try {
      const file = await open(temporary, "w", 0o600);
      try {
        await file.writeFile(JSON.stringify(next));
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, join(this.directory, "snapshot.json"));
      this.snapshot = next;
      this.completed = { id, count };
      this.session = undefined;
      console.info(
        JSON.stringify({
          event: "sync_completed",
          calendars: next.calendars.length,
          resources: next.calendars.reduce((sum, c) => sum + c.resources.length, 0),
        }),
      );
    } finally {
      session.committing = false;
      await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  }
}
