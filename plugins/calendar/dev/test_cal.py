# /// script
# requires-python = ">=3.10"
# dependencies = ["google-auth[requests]==2.63.7", "tzdata==2026.6"]
# ///
import contextlib
import io
import json
import os
import pathlib
import sys
import tempfile
import unittest
from unittest import mock

import requests

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import cal  # noqa: E402


def event(**fields):
    return {"id": "e1", "etag": '"7"', "summary": "Dentist", "organizer": {"self": True},
            "start": {"dateTime": "2026-03-10T10:00:00+01:00"}, "end": {"dateTime": "2026-03-10T11:30:00+01:00"}, **fields}


def answer(status, body=None):
    result = requests.Response()
    result.status_code = status
    result._content = b"" if body is None else json.dumps(body).encode()
    return result


class Session:
    """Answers the request for the time zone, then gives the prepared answers in order."""

    def __init__(self, *answers):
        self.answers = [answer(200, {"timeZone": "Europe/Madrid"}), *answers]
        self.calls = []

    def request(self, method, url, **options):
        self.calls.append((method, url, options))
        result = self.answers.pop(0)
        if isinstance(result, Exception):
            raise result
        return result


class CalTest(unittest.TestCase):
    def run_cal(self, *arguments, answers=()):
        """Return the output, the exit message and the calls after the request for the time zone."""
        session, output, message = Session(*answers), io.StringIO(), None
        with mock.patch.object(cal, "read_config", return_value=("a@b.c", "{}")), \
                mock.patch.object(cal.service_account.Credentials, "from_service_account_info",
                                  return_value=mock.Mock(service_account_email="robot@x")), \
                mock.patch.object(cal, "AuthorizedSession", return_value=session), \
                mock.patch.object(sys, "argv", ["cal.py", *arguments]), contextlib.redirect_stdout(output):
            try:
                cal.main()
            except SystemExit as error:
                message = error.code
        return output.getvalue(), message, session.calls[1:]

    def test_list_reads_all_pages_and_includes_the_last_day(self):
        pages = [answer(200, {"items": [event()], "nextPageToken": "p2"}),
                 answer(200, {"items": [event(id="e2", start={"date": "2026-03-28"}, end={"date": "2026-03-30"})]})]
        output, _, calls = self.run_cal("list", "--from", "2026-03-10", "--to", "2026-03-29", answers=pages)
        self.assertEqual(output.splitlines(), [
            "2 event(s) from 2026-03-10 to 2026-03-29, Europe/Madrid",
            "e1  Tue 2026-03-10 10:00 - 11:30  Dentist",
            "e2  Sat 2026-03-28 - Sun 2026-03-29 all day  Dentist"])
        params = calls[0][2]["params"]
        self.assertEqual((params["timeMin"], params["timeMax"]), ("2026-03-10T00:00:00+01:00", "2026-03-30T00:00:00+02:00"))
        self.assertEqual(calls[1][2]["params"]["pageToken"], "p2")

    def test_line_shows_a_declined_invitation_and_no_control_characters(self):
        item = event(summary="A\u202eB\nC", attendees=[{"self": True, "responseStatus": "declined"}, {"email": "x@y"}])
        output, _, _ = self.run_cal("list", answers=[answer(200, {"items": [item]})])
        self.assertIn("AB C | has guests | answer of the user: declined", output)

    def test_list_shows_the_notes_only_on_request(self):
        item = event(description="Floor 3\nhttps://x.y/?a=1&b=2", transparency="transparent")
        for options, lines in (((), []), (("--notes",), ["notes:", "    Floor 3", "    https://x.y/?a=1&b=2"])):
            output, _, _ = self.run_cal("list", *options, answers=[answer(200, {"items": [item]})])
            self.assertTrue(output.splitlines()[1].endswith("Dentist | free"))
            self.assertEqual(output.splitlines()[2:], lines)

    def test_edit_reads_the_notes_from_stdin_and_prints_the_old_notes(self):
        with mock.patch.object(sys, "stdin", io.StringIO("Carrer d'Aragó\n$5 `x`\n")):
            output, _, calls = self.run_cal("edit", "e1", "--notes", "-",
                                            answers=[answer(200, event(description="old")), answer(200, event())])
        self.assertEqual(calls[1][2]["json"], {"description": "Carrer d'Aragó\n$5 `x`"})
        self.assertTrue(output.endswith("notes before:\n    old\n"))

    def test_add_with_a_time_takes_one_hour(self):
        _, _, [(method, url, options)] = self.run_cal("add", "Call", "--start", "2026-07-01 9:00", answers=[answer(200, event())])
        self.assertEqual((method, url), ("POST", "https://www.googleapis.com/calendar/v3/calendars/a%40b.c/events"))
        self.assertEqual(options["params"], {"sendUpdates": "none"})
        self.assertEqual(options["json"], {
            "summary": "Call",
            "start": {"dateTime": "2026-07-01T09:00:00+02:00", "timeZone": "Europe/Madrid"},
            "end": {"dateTime": "2026-07-01T10:00:00+02:00", "timeZone": "Europe/Madrid"}})

    def test_add_all_day_sends_the_day_after_the_last_day(self):
        _, _, [(_, _, options)] = self.run_cal("add", "Trip", "--start", "2026-07-01", "--end", "2026-07-03",
                                               answers=[answer(200, event())])
        self.assertEqual((options["json"]["start"], options["json"]["end"]), ({"date": "2026-07-01"}, {"date": "2026-07-04"}))

    def test_a_bad_range_sends_nothing(self):
        for end in ("2026-07-01 9:00", "2026-07-01 8:00", "2026-07-02"):
            _, message, calls = self.run_cal("add", "X", "--start", "2026-07-01 9:00", "--end", end)
            self.assertTrue(message)
            self.assertEqual(calls, [])

    def test_add_at_the_clock_change(self):
        _, message, calls = self.run_cal("add", "X", "--start", "2026-03-29 2:30")
        self.assertIn("skips this time", message)
        self.assertEqual(calls, [])
        _, message, calls = self.run_cal("add", "X", "--start", "2026-10-25 2:30", answers=[answer(200, event())])
        self.assertIsNone(message)
        self.assertEqual((calls[0][2]["json"]["start"]["dateTime"], calls[0][2]["json"]["end"]["dateTime"]),
                         ("2026-10-25T02:30:00+02:00", "2026-10-25T02:30:00+01:00"))

    def test_edit_start_keeps_the_length_over_the_clock_change(self):
        _, _, calls = self.run_cal("edit", "e1", "--start", "2026-03-29 1:00", answers=[answer(200, event())] * 2)
        method, url, options = calls[1]
        self.assertEqual((method, url.rsplit("/", 1)[1], options["headers"]), ("PATCH", "e1", {"If-Match": '"7"'}))
        self.assertEqual(options["params"], {"sendUpdates": "none"})
        self.assertEqual((options["json"]["start"]["dateTime"], options["json"]["end"]["dateTime"]),
                         ("2026-03-29T01:00:00+01:00", "2026-03-29T03:30:00+02:00"))

    def test_edit_to_all_day_removes_the_time(self):
        _, _, calls = self.run_cal("edit", "e1", "--start", "2026-03-29", answers=[answer(200, event())] * 2)
        self.assertEqual(calls[1][2]["json"]["end"], {"date": "2026-03-30", "dateTime": None, "timeZone": None})

    def test_edit_changes_only_the_given_text(self):
        _, _, calls = self.run_cal("edit", "e1", "--notes", "", answers=[answer(200, event())] * 2)
        self.assertEqual(calls[1][2]["json"], {"description": ""})

    def test_edit_and_delete_refuse_an_event_that_is_not_simple(self):
        for fields in ({"attendees": [{"email": "x@y"}]}, {"attendeesOmitted": True}, {"organizer": {"email": "x@y"}},
                       {"recurrence": ["RRULE:FREQ=DAILY"]}, {"status": "cancelled"}):
            for command in (("edit", "e1", "--title", "X"), ("delete", "e1")):
                _, message, calls = self.run_cal(*command, answers=[answer(200, event(**fields))])
                self.assertTrue(message)
                self.assertEqual([call[0] for call in calls], ["GET"])

    def test_delete_one_occurrence(self):
        output, _, calls = self.run_cal("delete", "e1", answers=[answer(200, event(recurringEventId="s")), answer(204)])
        self.assertEqual((calls[1][0], calls[1][2]["headers"]), ("DELETE", {"If-Match": '"7"'}))
        self.assertIn("deleted: e1", output)

    def test_errors(self):
        for result, text in ((answer(412), "changed after"), (answer(404), "no event"),
                             (answer(403, {"error": {"message": "need writer access"}}), "need writer access"),
                             (requests.ConnectionError("cut"), "done or not")):
            _, message, _ = self.run_cal("delete", "e1", answers=[answer(200, event()), result])
            self.assertIn(text, message)

    def test_config(self):
        with tempfile.TemporaryDirectory() as folder:
            path = pathlib.Path(folder, "config")
            with mock.patch.object(cal, "CONFIG", path):
                self.assertRaisesRegex(SystemExit, "is not there", cal.read_config)
                path.write_text('CALENDAR_ID=a@b.c\nCALENDAR_KEY={"k":"a=b\\n"}\n')
                self.assertEqual(cal.read_config(), ("a@b.c", '{"k":"a=b\\n"}'))
                path.write_text("CALENDAR_ID=a@b.c\n")
                self.assertRaisesRegex(SystemExit, "CALENDAR_KEY has no value", cal.read_config)


if __name__ == "__main__":
    unittest.main()
