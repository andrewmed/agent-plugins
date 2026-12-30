# /// script
# requires-python = ">=3.10"
# dependencies = ["google-auth[requests]==2.63.7", "tzdata==2026.6"]
# ///
"""Read and change the events of one Google calendar through a service account."""

import argparse
import datetime
import json
import pathlib
import re
import signal
import sys
import textwrap
import unicodedata
import urllib.parse
import zoneinfo

import requests
from google.auth.exceptions import GoogleAuthError
from google.auth.transport.requests import AuthorizedSession
from google.oauth2 import service_account

CONFIG = pathlib.Path.home() / ".config/calendar/.env"
SCOPE = "https://www.googleapis.com/auth/calendar.events"
URL = "https://www.googleapis.com/calendar/v3/calendars/{}/events"
DAY = datetime.timedelta(days=1)
HOUR = datetime.timedelta(hours=1)
UTC = datetime.timezone.utc


def clean(text, one_line=True):
    """Remove the control and format characters. U+200D stays, because emoji sequences use it."""
    text = "".join(c for c in str(text or "") if c in "\n\t\u200d" or unicodedata.category(c) not in ("Cc", "Cf"))
    return " ".join(text.split()) if one_line else text.strip()


def read_config():
    try:
        lines = CONFIG.read_text().splitlines()
    except FileNotFoundError:
        sys.exit(f"{CONFIG} is not there: the user must make it, see README.md of the plugin")
    values = dict(line.split("=", 1) for line in lines if "=" in line and not line.startswith("#"))
    for name in ("CALENDAR_ID", "CALENDAR_KEY"):
        if not values.get(name):
            sys.exit(f"{name} has no value in {CONFIG}")
    return values["CALENDAR_ID"].strip(), values["CALENDAR_KEY"]


class Calendar:
    def __init__(self, session, calendar_id, email):
        self.session = session
        self.url = URL.format(urllib.parse.quote(calendar_id, safe=""))
        self.email = email
        self.zone = zoneinfo.ZoneInfo(self.call("GET", params={"maxResults": 1, "fields": "timeZone"})["timeZone"])

    def call(self, method, event_id=None, params=None, body=None, etag=None):
        url = self.url if event_id is None else f"{self.url}/{urllib.parse.quote(event_id, safe='')}"
        if method != "GET":
            params = {"sendUpdates": "none"}
        try:
            answer = self.session.request(method, url, params=params, json=body, timeout=30,
                                          headers={"If-Match": etag} if etag else None)
        except (requests.RequestException, GoogleAuthError) as error:
            unknown = "" if method == "GET" else "; the change can be done or not: look with `list` before you try again"
            sys.exit(f"no answer from Google: {clean(error)}{unknown}")
        if answer.ok:
            return answer.json() if answer.content else None
        if answer.status_code == 412:
            sys.exit("the event changed after the script read it: nothing is done, look at it with `show`")
        if answer.status_code == 404:
            sys.exit(f"no event with the ID {event_id}" if event_id else
                     f"the calendar is not found: the user must share it with {self.email}, and CALENDAR_ID must be correct")
        try:
            reason = answer.json()["error"]["message"]
        except (ValueError, KeyError, TypeError):
            reason = answer.reason
        sys.exit(f"Google refused: {answer.status_code} {clean(reason)}")

    def get(self, event_id):
        event = self.call("GET", event_id)
        if event.get("status") == "cancelled":
            sys.exit(f"the event {event_id} is deleted")
        return event

    def get_own(self, event_id):
        """Return an event that the script may change: it must send no mail and touch one occurrence only."""
        event = self.get(event_id)
        if event.get("attendeesOmitted") or any(not guest.get("self") for guest in event.get("attendees", [])):
            sys.exit("the event has guests: the user must change it in Google Calendar")
        if not event.get("organizer", {}).get("self"):
            sys.exit("the event is not from this calendar: the user must change it in Google Calendar")
        if event.get("recurrence"):
            sys.exit("this ID is the full series: use the ID of one occurrence from `list`")
        return event


def parse_when(text, zone):
    """Return a date, or a datetime in the zone when the text has a time."""
    match = re.fullmatch(r"(today|tomorrow|yesterday|\d{4}-\d{2}-\d{2})(?:[ t](\d{1,2}):(\d{2}))?", text.strip().lower())
    if not match:
        sys.exit(f"bad date {text!r}: use 2026-09-01, '2026-09-01 14:30', today, tomorrow or yesterday")
    word, hour, minute = match.groups()
    offset = {"yesterday": -1, "today": 0, "tomorrow": 1}.get(word)
    try:
        day = datetime.date.fromisoformat(word) if offset is None else datetime.datetime.now(zone).date() + offset * DAY
        if hour is None:
            return day
        when = datetime.datetime.combine(day, datetime.time(int(hour), int(minute)), zone)
    except ValueError as error:
        sys.exit(f"bad date {text!r}: {error}")
    if when.astimezone(UTC).astimezone(zone) != when:
        sys.exit(f"bad date {text!r}: the clock change skips this time")
    return when


def parse_day(text, zone):
    day = parse_when(text, zone)
    if has_time(day):
        sys.exit(f"bad day {text!r}: give no time")
    return day


def has_time(when):
    return isinstance(when, datetime.datetime)


def span_of(event, zone):
    """Return the start and the end. The end of an all-day event is its last day, not the day after it as in Google."""
    start, end = event["start"], event["end"]
    if "date" in start:
        return datetime.date.fromisoformat(start["date"]), datetime.date.fromisoformat(end["date"]) - DAY
    return tuple(datetime.datetime.fromisoformat(point["dateTime"].replace("Z", "+00:00")).astimezone(zone)
                 for point in (start, end))


def later(when, length):
    if not has_time(when):
        return when + length
    return (when.astimezone(UTC) + length).astimezone(when.tzinfo)


def span_fields(start, end, zone):
    if has_time(start) != has_time(end):
        sys.exit("give a time in the start and in the end, or in none of them")
    # Python ignores a change of the UTC offset between two times with the same tzinfo, so compare them in UTC.
    if end.astimezone(UTC) <= start.astimezone(UTC) if has_time(start) else end < start:
        sys.exit("the end is not after the start")
    if has_time(start):
        return {name: {"dateTime": when.isoformat(), "timeZone": zone.key, "date": None}
                for name, when in (("start", start), ("end", end))}
    return {name: {"date": when.isoformat(), "dateTime": None, "timeZone": None}
            for name, when in (("start", start), ("end", end + DAY))}


def when_text(event, zone):
    start, end = span_of(event, zone)
    if not has_time(start):
        return f"{start:%a %Y-%m-%d} all day" if start == end else f"{start:%a %Y-%m-%d} - {end:%a %Y-%m-%d} all day"
    last = f"{end:%H:%M}" if start.date() == end.date() else f"{end:%a %Y-%m-%d %H:%M}"
    return f"{start:%a %Y-%m-%d %H:%M} - {last}"


def line(event, zone):
    parts = [f"{event['id']}  {when_text(event, zone)}  {clean(event.get('summary')) or '(no title)'}"]
    if event.get("location"):
        parts.append(f"at {clean(event['location'])}")
    guests = event.get("attendees", [])
    if any(not guest.get("self") for guest in guests):
        parts.append("has guests")
    parts += [f"answer of the user: {guest.get('responseStatus')}" for guest in guests
              if guest.get("self") and guest.get("responseStatus") != "accepted"]
    if event.get("recurringEventId") or event.get("recurrence"):
        parts.append("repeats")
    if event.get("transparency") == "transparent":
        parts.append("free")
    return " | ".join(parts)


def print_notes(event, title="notes"):
    if event.get("description"):
        print(f"{title}:\n{textwrap.indent(clean(event['description'], one_line=False), '    ')}")


def text_fields(args):
    notes = sys.stdin.read().strip() if args.notes == "-" else args.notes
    fields = {"summary": args.title, "location": args.location, "description": notes}
    return {name: value for name, value in fields.items() if value is not None}


def cmd_list(args, calendar):
    first = parse_day(args.first, calendar.zone)
    last = parse_day(args.to, calendar.zone) if args.to else first + 6 * DAY
    if last < first:
        sys.exit("--to is before --from")
    midnight = datetime.time(tzinfo=calendar.zone)
    params = {"singleEvents": "true", "orderBy": "startTime", "maxResults": 2500,
              "timeMin": datetime.datetime.combine(first, midnight).isoformat(),
              "timeMax": datetime.datetime.combine(last + DAY, midnight).isoformat()}
    if args.search:
        params["q"] = args.search
    events = []
    while True:
        page = calendar.call("GET", params=params)
        events += page.get("items", [])
        if not page.get("nextPageToken"):
            break
        params["pageToken"] = page["nextPageToken"]
    print(f"{len(events)} event(s) from {first} to {last}, {calendar.zone.key}")
    for event in events:
        print(line(event, calendar.zone))
        if args.notes:
            print_notes(event)


def cmd_show(args, calendar):
    event = calendar.get(args.id)
    print(line(event, calendar.zone))
    for name, value in (("organizer", event.get("organizer", {}).get("email")), ("meet", event.get("hangoutLink")),
                        ("link", event.get("htmlLink")), ("series", event.get("recurringEventId")),
                        ("repeat", " ".join(event.get("recurrence", [])))):
        if value:
            print(f"{name}: {clean(value)}")
    for guest in event.get("attendees", []):
        print(f"guest: {clean(guest.get('displayName'))} <{clean(guest.get('email'))}> {guest.get('responseStatus')}")
    print_notes(event)


def cmd_add(args, calendar):
    start = parse_when(args.start, calendar.zone)
    end = parse_when(args.end, calendar.zone) if args.end else later(start, HOUR) if has_time(start) else start
    body = {**text_fields(args), **span_fields(start, end, calendar.zone)}
    for name in ("start", "end"):
        body[name] = {key: value for key, value in body[name].items() if value is not None}
    print("added:", line(calendar.call("POST", body=body), calendar.zone))


def cmd_edit(args, calendar):
    body = text_fields(args)
    if not (body or args.start or args.end):
        sys.exit("nothing to change: give one option or more")
    event = calendar.get_own(args.id)
    if args.start or args.end:
        old_start, old_end = span_of(event, calendar.zone)
        start = parse_when(args.start, calendar.zone) if args.start else old_start
        if args.end:
            end = parse_when(args.end, calendar.zone)
        elif has_time(start) == has_time(old_start):
            length = old_end.astimezone(UTC) - old_start.astimezone(UTC) if has_time(start) else old_end - old_start
            end = later(start, length)
        else:
            end = later(start, HOUR) if has_time(start) else start
        body.update(span_fields(start, end, calendar.zone))
    changed = calendar.call("PATCH", args.id, body=body, etag=event["etag"])
    print("before: ", line(event, calendar.zone))
    print("changed:", line(changed, calendar.zone))
    if args.notes is not None:
        print_notes(event, "notes before")


def cmd_delete(args, calendar):
    event = calendar.get_own(args.id)
    calendar.call("DELETE", args.id, etag=event["etag"])
    print("deleted:", line(event, calendar.zone))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    when = "2026-09-01, '2026-09-01 14:30', today, tomorrow or 'tomorrow 9:00'"

    sub = commands.add_parser("list", help="the events of a range of days, earliest first")
    sub.add_argument("--from", dest="first", metavar="DAY", default="today", help="the first day, default today")
    sub.add_argument("--to", metavar="DAY", help="the last day, default 6 days after the first day")
    sub.add_argument("--search", help="words in the title, the notes, the location or the guests")
    sub.add_argument("--notes", action="store_true", help="also print the notes of each event")
    sub.set_defaults(run=cmd_list)

    sub = commands.add_parser("show", help="all fields of one event")
    sub.add_argument("id")
    sub.set_defaults(run=cmd_show)

    sub = commands.add_parser("add", help="make an event")
    sub.add_argument("title")
    sub.add_argument("--start", required=True, metavar="WHEN", help=f"{when}; with no time, the event is all-day")
    sub.add_argument("--end", metavar="WHEN", help="default 1 hour after the start; for an all-day event the last day")
    sub.add_argument("--location")
    sub.add_argument("--notes", help="the full notes, or - to read them from stdin")
    sub.set_defaults(run=cmd_add)

    sub = commands.add_parser("edit", help="change an event; an empty text removes --location or --notes")
    sub.add_argument("id")
    sub.add_argument("--title")
    sub.add_argument("--start", metavar="WHEN", help="without --end, the event keeps its length")
    sub.add_argument("--end", metavar="WHEN")
    sub.add_argument("--location")
    sub.add_argument("--notes", help="the full notes, or - to read them from stdin")
    sub.set_defaults(run=cmd_edit)

    sub = commands.add_parser("delete", help="delete an event")
    sub.add_argument("id")
    sub.set_defaults(run=cmd_delete)

    args = parser.parse_args()
    signal.signal(signal.SIGPIPE, signal.SIG_DFL)
    calendar_id, key = read_config()
    try:
        credentials = service_account.Credentials.from_service_account_info(json.loads(key), scopes=[SCOPE])
    except (ValueError, GoogleAuthError):
        # The message of the exception can show a part of the key.
        sys.exit(f"CALENDAR_KEY in {CONFIG} is not a service account key on one line")
    args.run(args, Calendar(AuthorizedSession(credentials), calendar_id, credentials.service_account_email))


if __name__ == "__main__":
    main()
