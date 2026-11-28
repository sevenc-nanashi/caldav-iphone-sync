import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { HttpError } from "./common.js";
import { importCalendars } from "./ical.js";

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
  chunks: string[];
  bytes: number;
  committing: boolean;
}

export class Store {
  snapshot: Snapshot = { version: 1, calendars: [] };
  private session?: Session;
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

  begin() {
    if (
      this.session &&
      (this.session.committing || Date.now() - this.session.started < 30 * 60 * 1000)
    ) {
      throw new HttpError(409, "A sync is already in progress");
    }
    this.session = {
      id: randomUUID(),
      started: Date.now(),
      chunks: [],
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

  append(id: string, text: string) {
    const session = this.current(id);
    if (session.bytes + Buffer.byteLength(text) > 32 * 1024 * 1024)
      throw new HttpError(413, "Sync exceeds 32 MiB");
    if (session.chunks.length >= 10000) throw new HttpError(413, "Too many chunks");
    importCalendars([text]);
    session.chunks.push(text);
    session.bytes += Buffer.byteLength(text);
  }

  async end(id: string) {
    const session = this.current(id);
    const next: Snapshot = {
      version: 1,
      calendars: importCalendars(session.chunks),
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
