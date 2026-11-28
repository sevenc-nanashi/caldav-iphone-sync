import ICAL from "ical.js";
import * as v from "valibot";
import { etag, hash, HttpError } from "./common.js";
import type { Calendar, Resource } from "./store.js";

const CalendarText = v.pipe(
  v.string(),
  v.regex(/^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]*$/u),
);

function parse(text: string): ICAL.Component[] {
  try {
    const parsed = ICAL.parse(v.parse(CalendarText, text).trim());
    const calendars = (typeof parsed[0] === "string" ? [parsed] : parsed).map(
      (data: ConstructorParameters<typeof ICAL.Component>[0]) => new ICAL.Component(data),
    );
    if (!calendars.length) throw new Error();
    for (const calendar of calendars) {
      if (calendar.name !== "vcalendar" || calendar.getFirstPropertyValue("version") !== "2.0")
        throw new Error();
      if (calendar.getFirstProperty("method")) throw new Error();
    }
    return calendars;
  } catch {
    throw new HttpError(400, "Expected iCalendar 2.0 VCALENDAR without METHOD");
  }
}

const CalendarMetadata = v.object({
  name: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(256),
    v.regex(/^[^\x00-\x1f\x7f\ufffe\uffff]+$/u),
  ),
  color: v.optional(
    v.pipe(v.string(), v.regex(/^#(?:[\da-fA-F]{3}|[\da-fA-F]{6}|[\da-fA-F]{8})$/)),
  ),
});

export function importCalendars(chunks: string[]): Calendar[] {
  const calendars: Calendar[] = [];
  const sources = chunks.flatMap(parse);
  const recurring = new Set<string>();
  for (const source of sources) {
    for (const event of source.getAllSubcomponents("vevent")) {
      if (["rrule", "rdate", "recurrence-id"].some((name) => event.hasProperty(name)))
        recurring.add(
          JSON.stringify([
            source.getFirstPropertyValue("x-wr-calname"),
            event.getFirstPropertyValue("uid"),
          ]),
        );
    }
  }
  const groups = new Map<
    string,
    {
      calendar: Calendar;
      root: ICAL.Component;
      events: Map<string, ICAL.Component>;
      zones: Map<string, string>;
    }
  >();
  for (const source of sources) {
    const metadata = v.parse(CalendarMetadata, {
      name: source.getFirstPropertyValue("x-wr-calname"),
      color: source.getFirstPropertyValue("x-apple-calendar-color") ?? undefined,
    });
    if (metadata.color?.length === 4)
      metadata.color =
        "#" +
        metadata.color
          .slice(1)
          .split("")
          .map((digit) => digit.repeat(2))
          .join("");
    let calendar = calendars.find((item) => item.name === metadata.name);
    if (!calendar) {
      if (calendars.length >= 100) throw new HttpError(413, "Too many calendars");
      calendar = { id: hash(metadata.name), ...metadata, resources: [] };
      calendars.push(calendar);
    } else if (calendar.color === undefined && metadata.color !== undefined) {
      calendar.color = metadata.color;
    }
    const zones = source.getAllSubcomponents("vtimezone");
    for (const component of source.getAllSubcomponents()) {
      if (component.name !== "vevent" && component.name !== "vtimezone")
        throw new HttpError(400, "Only VEVENT calendars are supported");
    }
    for (const event of source.getAllSubcomponents("vevent")) {
      const uid = event.getFirstPropertyValue("uid");
      if (
        typeof uid !== "string" ||
        !uid ||
        !event.getFirstProperty("dtstart") ||
        !event.getFirstProperty("dtstamp")
      )
        throw new HttpError(400, "VEVENT requires UID, DTSTART and DTSTAMP");
      try {
        for (const property of event.getAllProperties()) {
          property.getValues();
          const tzid = property.getParameter("tzid");
          if (tzid && !source.getTimeZoneByID(String(tzid)))
            throw new HttpError(400, "TZID requires a matching VTIMEZONE");
        }
        const parsed = new ICAL.Event(event);
        if (parsed.endDate.compare(parsed.startDate) < 0) throw new Error();
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(400, "Invalid event date or property");
      }
      // Separate exported occurrences need distinct UIDs for CalDAV clients too.
      if (!recurring.has(JSON.stringify([metadata.name, uid])))
        event.updatePropertyWithValue(
          "uid",
          `${hash(JSON.stringify([uid, event.getFirstProperty("dtstart")!.toICALString()]))}@caldav-iphone-sync`,
        );
      const groupKey = `${calendar.id}/${hash(String(event.getFirstPropertyValue("uid")))}`;
      let group = groups.get(groupKey);
      if (!group) {
        const root = new ICAL.Component("vcalendar");
        for (const property of source.getAllProperties())
          root.addProperty(new ICAL.Property(property.toJSON()));
        group = { calendar, root, events: new Map(), zones: new Map() };
        groups.set(groupKey, group);
      }
      for (const zone of zones) {
        const tzid = zone.getFirstPropertyValue("tzid");
        if (typeof tzid !== "string" || !tzid) throw new HttpError(400, "VTIMEZONE requires TZID");
        const previous = group.zones.get(tzid);
        if (previous !== undefined && previous !== zone.toString())
          throw new HttpError(409, "Conflicting timezone definitions");
        group.zones.set(tzid, zone.toString());
      }
      const recurrenceId = event.getFirstProperty("recurrence-id");
      const identity = recurrenceId ? recurrenceId.toICALString() : "master";
      const previous = group.events.get(identity);
      if (previous && previous.toString() !== event.toString()) {
        throw new HttpError(409, "Conflicting events with the same UID and RECURRENCE-ID");
      }
      group.events.set(identity, event);
    }
  }
  let serializedBytes = 0;
  for (const [groupKey, group] of groups) {
    for (const [, zone] of [...group.zones].sort(([a], [b]) => a.localeCompare(b)))
      group.root.addSubcomponent(new ICAL.Component(ICAL.parse(zone)));
    for (const [, event] of [...group.events].sort(([a], [b]) => a.localeCompare(b)))
      group.root.addSubcomponent(event);
    const first = group.events.values().next().value!;
    const uid = String(first.getFirstPropertyValue("uid"));
    const ics = group.root.toString() + "\r\n";
    serializedBytes += Buffer.byteLength(ics);
    if (serializedBytes > 64 * 1024 * 1024)
      throw new HttpError(413, "Expanded calendar storage exceeds 64 MiB");
    group.calendar.resources.push({
      id: groupKey.split("/")[1]!,
      uid,
      ics,
      etag: etag(ics),
    });
  }
  for (const calendar of calendars) calendar.resources.sort((a, b) => a.id.localeCompare(b.id));
  return calendars;
}

export interface Range {
  start: number;
  end: number;
}
export interface Budget {
  remaining: number;
}
function timestamp(time: ICAL.Time) {
  // shortcut: floating and DATE ranges use UTC; add calendar-timezone support when local-day queries are needed.
  if (time.zone === ICAL.Timezone.localTimezone) {
    const utc = time.clone();
    utc.zone = ICAL.Timezone.utcTimezone;
    return utc.toUnixTime();
  }
  return time.toUnixTime();
}
const overlaps = (start: ICAL.Time, end: ICAL.Time, range: Range) => {
  const a = timestamp(start),
    b = timestamp(end);
  return a === b ? a >= range.start && a < range.end : a < range.end && b > range.start;
};

export function matchesRange(resource: Resource, range: Range, budget: Budget): boolean {
  const [root] = parse(resource.ics);
  const events = root!.getAllSubcomponents("vevent").map((component) => new ICAL.Event(component));
  const master = events.find((event) => !event.isRecurrenceException());
  const exceptions = events.filter((event) => event.isRecurrenceException());
  if (!master) return exceptions.some((event) => overlaps(event.startDate, event.endDate, range));
  for (const exception of exceptions) master.relateException(exception);
  if (!master.isRecurring()) return overlaps(master.startDate, master.endDate, range);
  // Include moved exceptions even when their original occurrence is outside the query.
  if (exceptions.some((event) => overlaps(event.startDate, event.endDate, range))) return true;
  const iterator = master.iterator();
  let time: ICAL.Time | null;
  let maxBackwardShift = 0;
  for (const exception of exceptions)
    maxBackwardShift = Math.max(
      maxBackwardShift,
      timestamp(exception.recurrenceId) - timestamp(exception.startDate),
    );
  while (true) {
    if (--budget.remaining < 0)
      throw new HttpError(507, "Recurrence query exceeds processing limit; narrow the query");
    time = iterator.next();
    if (!time || timestamp(time) >= range.end + maxBackwardShift) return false;
    const occurrence = master.getOccurrenceDetails(time);
    if (overlaps(occurrence.startDate, occurrence.endDate, range)) return true;
  }
}
