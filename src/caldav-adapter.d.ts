declare module "caldav-adapter" {
  import type { Context, Middleware } from "koa";

  interface Lookup {
    principalId: string;
    calendarId: string;
    eventId: string;
    syncToken?: string | null;
  }

  export default function caldavAdapter<Calendar, Event>(options: {
    calendarRoot: string;
    principalRoot: string;
    authenticate: (
      ctx: Context,
      credentials: { username: string; password: string; principalId?: string },
    ) => { principalId: string; principalName: string } | false;
    data: {
      getCalendarsForPrincipal: (ctx: Context) => Calendar[];
      getCalendar: (ctx: Context, lookup: Lookup) => Calendar;
      getCalendarId: (ctx: Context, calendar: Calendar) => string;
      getEventsForCalendar: (ctx: Context, lookup: Lookup) => Event[];
      getEventsByDate: (ctx: Context, lookup: Lookup) => Promise<Event[]>;
      getEvent: (ctx: Context, lookup: Lookup) => Event | undefined;
      getETag: (ctx: Context, event: Event) => string;
      buildICS: (ctx: Context, event: Event) => string;
    };
  }): Middleware;
}
