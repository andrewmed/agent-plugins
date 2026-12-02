# /// script
# requires-python = ">=3.10"
# dependencies = ["telethon==1.45.0", "qrcode==8.2"]
# ///
import asyncio
import contextlib
import datetime
import io
import json
import os
import sqlite3
import stat
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import tg  # noqa: E402
from telethon import errors, helpers, utils  # noqa: E402
from telethon.tl import types  # noqa: E402
from telethon.tl.types import auth  # noqa: E402

ANN = SimpleNamespace(id=7, is_user=True, name="Ann‮", input_entity="peer of Ann",
                      entity=SimpleNamespace(is_self=False, bot=False, username="ann"))


NEWS = types.Channel(id=9, title="News", photo=types.ChatPhotoEmpty(), date=None, username="news", broadcast=True)
ENTITIES = {1: types.User(id=1, first_name="Bob\u200e"), utils.get_peer_id(NEWS): NEWS}
CLIENT = tg.new_client(1, "hash")
PHOTO, NO_DATA = (types.Photo(number, 2, b"", None, [types.PhotoSize("x", 1, 1, 4)], 1) for number in (1, 2))
LIVE = types.Photo(3, 2, b"", None, PHOTO.sizes, 1, video_sizes=[types.VideoSize("v", 1, 1, 4)])


def document(mime):
    return types.MessageMediaDocument(document=types.Document(1, 2, b"", None, mime, 4, 1, []))


def message(day, text="", **fields):
    built = types.Message(id=day * 10, peer_id=types.PeerChannel(5), message=text,
                          date=datetime.datetime(2026, 1, day, 12).astimezone(), **fields)
    built._finish_init(CLIENT, ENTITIES, None)
    return built


class Client:
    def __init__(self, error=None, dialogs=(ANN,), messages=(), left_out=(), fails_at=0):
        self.error, self.dialogs, self.sent, self.state_at_send = error, dialogs, [], None
        self.messages, self.history, self.left_out, self.fails_at = messages, [], left_out, fails_at

    async def get_dialogs(self):
        return list(self.dialogs)

    async def iter_messages(self, target, **options):
        self.history.append((target, options))
        for item in self.messages:
            if item.id > options.get("min_id", 0) and item.date >= options.get("offset_date", item.date):
                yield item
        if self.error:
            raise self.error

    async def get_messages(self, target, ids):
        self.history.append((target, ids))
        if self.error and len(self.history) == self.fails_at:
            raise self.error
        hits = [next((item for item in self.messages if item.id == number), None) for number in reversed(ids)]
        return [hit for hit, number in zip(hits, reversed(ids)) if hit or number not in self.left_out]

    async def download_media(self, item, file):
        file.write(b"data")
        if self.error:
            raise self.error
        return file if item.photo is not NO_DATA else None

    async def send_message(self, target, text, **options):
        with sqlite3.connect(tg.state_path("drafts.db")) as other:
            self.state_at_send = other.execute("SELECT state FROM drafts").fetchone()[0]
        self.sent.append((target, text, options))
        if self.error:
            raise self.error
        return SimpleNamespace(id=99)


class TgTest(unittest.TestCase):
    def setUp(self):
        tg.STATE_DIR = os.path.join(tempfile.mkdtemp(), "telegram")
        self.db = tg.open_db()
        self.n = tg.make_draft(self.db, ANN, "line 1\nline 2")

    def send(self, client):
        asyncio.run(tg.send_draft(self.db, self.n, client))
        return tg.get_draft(self.db, self.n)

    def test_session_file(self):
        os.chmod(tg.STATE_DIR, 0o755)
        tg.save_secret("1:hash:old")
        tg.save_secret("1:hash:session")
        self.assertEqual(tg.read_secret(), "1:hash:session")
        self.assertEqual(stat.S_IMODE(os.stat(tg.state_path("session")).st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(os.stat(tg.STATE_DIR).st_mode), 0o700)
        self.assertEqual(sorted(os.listdir(tg.STATE_DIR)), ["drafts.db", "session"])

    def test_text(self):
        self.assertEqual(tg.check_text("a\tb\r\nc \n\n"), "a\tb\nc")
        for bad in ("", " \n", "a\x00b", "a\x1bb", "a‮b", "a⁦b", "a\u200bb", "a\u200fb", "a\u061cb",
                    "a\u2060b", "a\u206ab", "a\ufeffb"):
            with self.assertRaises(SystemExit):
                tg.check_text(bad)
        self.assertEqual(tg.check_text("👨\u200d👩"), "👨\u200d👩")

    def test_output_has_no_control_characters(self):
        self.assertEqual(tg.title(ANN), "Ann")
        message = SimpleNamespace(out=False, sender=types.User(id=1, first_name="Bob\x1b[31m\u200e"),
                                  fwd_from=None, action=None, media=None, text="a\x1b[2Jb‮\nc\td")
        self.assertEqual((tg.sender(message), tg.content(message)), ("Bob[31m", "a[2Jb\nc\td"))

    def test_record(self):
        full = message(
            2, "see site and a.example/x\x1b", from_id=types.PeerUser(1),
            entities=[types.MessageEntityTextUrl(4, 4, "https://a.example/1"), types.MessageEntityUrl(13, 11)],
            media=types.MessageMediaWebPage(types.WebPage(1, "https://a.example/page", "a.example", 0)),
            reply_markup=types.ReplyInlineMarkup([types.KeyboardInlineButtonRow([
                types.KeyboardInlineButton("open", types.InlineButtonTypeUrl("https://a.example/button")),
                types.KeyboardInlineButton("no url", types.InlineButtonTypeCallback(b"1")),
                types.KeyboardInlineButton("again", types.InlineButtonTypeUrl("https://a.example/1"))])]),
            reply_to=types.MessageReplyHeader(reply_to_msg_id=3),
            fwd_from=types.MessageFwdHeader(date=None, from_id=types.PeerChannel(9), channel_post=44))
        self.assertEqual(tg.record(full), {
            "id": 20, "date": full.date.isoformat(timespec="seconds"), "sender_id": 1, "sender": "Bob",
            "post_author": None, "reply_to": 3,
            "forward": {"id": utils.get_peer_id(NEWS), "name": "News", "username": "news", "post": 44},
            "action": None, "media": None, "text": "see [site](https://a.example/1) and a.example/x",
            "urls": ["https://a.example/1", "a.example/x", "https://a.example/page", "https://a.example/button"],
            "reactions": []})
        counts = [types.ReactionCount(types.ReactionEmoji("👍‎"), 12),
                  types.ReactionCount(types.ReactionCustomEmoji(2 ** 62 + 1), 3),
                  types.ReactionCount(types.ReactionPaid(), 2)]
        for built in (message(6, reactions=types.MessageReactions(counts)),
                      types.MessageService(60, types.PeerChannel(5), None, types.MessageActionPinMessage(),
                                           reactions=types.MessageReactions(counts))):
            self.assertEqual(tg.reactions(built), [{"emoji": "👍", "count": 12},
                                                   {"emoji": str(2 ** 62 + 1), "count": 3},
                                                   {"emoji": "paid", "count": 2}])
        self.assertEqual(tg.record(message(7, reactions=types.MessageReactions([])))["reactions"], [])
        hidden = tg.record(message(3, "a", fwd_from=types.MessageFwdHeader(date=None, from_name="Eve")))
        self.assertEqual(hidden["forward"], {"id": None, "name": "Eve", "username": None, "post": None})
        keyboard = types.ReplyKeyboardMarkup([types.KeyboardButtonRow([
            types.KeyboardButton("plain", types.ButtonTypeDefault()),
            types.KeyboardButton("app", types.ButtonTypeSimpleWebView("https://a.example/app"))])])
        anonymous = tg.record(message(4, post_author="Owner", media=types.MessageMediaPhoto(),
                                      action=types.MessageActionPinMessage(), reply_markup=keyboard))
        self.assertEqual([anonymous[key] for key in ("sender_id", "sender", "post_author", "action", "media", "text",
                                                      "urls", "forward")],
                         [None, None, "Owner", "PinMessage", "photo", "", ["https://a.example/app"], None])
        self.assertEqual(tg.urls(message(5, reply_markup=types.ReplyKeyboardHide())), [])

    def export(self, client, **options):
        args = SimpleNamespace(**{"chat": "ann", "since": None, "after": None, "ids": None, "before": None,
                                  "output": self.out, **options})
        printed = io.StringIO()
        try:
            with contextlib.redirect_stdout(printed):
                asyncio.run(tg.cmd_export(client, args))
        finally:
            self.printed = printed.getvalue().splitlines()
        return self.exported()

    def exported(self):
        with open(self.out, encoding="utf-8") as file:
            return [json.loads(line)["id"] for line in file]

    def test_export(self):
        self.out = os.path.join(tempfile.mkdtemp(), "chat.jsonl")
        messages = [message(day, f"text {day}") for day in (1, 2, 3, 4, 5)]
        client = Client(messages=messages)
        self.assertEqual(self.export(client, since="2026-01-02", before="2026-01-04"), [20, 30])
        self.assertEqual(client.history, [("peer of Ann", {"reverse": True, "offset_date": tg.day("2026-01-02")})])
        self.assertEqual(self.printed, ["== Ann (user, 7)", f"2 message(s) to {self.out}, the last is #30"])
        self.assertEqual(stat.S_IMODE(os.stat(self.out).st_mode), 0o600)

        with self.assertRaises(SystemExit):
            self.export(client, since="2026-01-01")
        os.chmod(self.out, 0o644)
        with self.assertRaises(errors.FloodWaitError):
            self.export(Client(errors.FloodWaitError(None, 300), messages=messages[:4]), after=30)
        self.assertEqual(self.printed[-1], f"1 message(s) to {self.out}, the last is #40")
        self.assertEqual(self.export(client, after=40), [20, 30, 40, 50])
        self.assertEqual(client.history[-1], ("peer of Ann", {"reverse": True, "min_id": 40}))
        self.assertEqual(stat.S_IMODE(os.stat(self.out).st_mode), 0o600)

        self.assertEqual(self.export(client, after=50), [20, 30, 40, 50])
        self.assertEqual(self.printed[-1], f"0 message(s) to {self.out}, the last is #50")
        self.out = os.path.join(tempfile.mkdtemp(), "all.jsonl")
        self.assertEqual(self.export(client, after=0), [10, 20, 30, 40, 50])

    def ids_file(self, text):
        path = os.path.join(tempfile.mkdtemp(), "ids")
        with open(path, "w", encoding="utf-8") as file:
            file.write(text)
        return path

    @mock.patch.multiple(tg, CHUNK=2, IDS_PAUSE=0)
    def test_export_ids(self):
        self.out = os.path.join(tempfile.mkdtemp(), "ids.jsonl")
        messages = [message(day, f"text {day}") for day in (1, 2, 3, 4, 5)]
        # The second request gets no messages, and the requests after it must go out.
        client = Client(messages=messages, left_out=[35, 36])
        ids = self.ids_file("40\n20\n\n35\n36\n999\n20\n10\n50\n")
        self.assertEqual(self.export(client, ids=ids), [10, 20, 40, 50])
        self.assertEqual(client.history, [("peer of Ann", [10, 20]), ("peer of Ann", [35, 36]),
                                          ("peer of Ann", [40, 50]), ("peer of Ann", [999])])
        self.assertEqual(self.printed, [
            "== Ann (user, 7)", f"4 message(s) to {self.out}, the last is #50", "#35 skipped: no message with this ID",
            "#36 skipped: no message with this ID", "#999 skipped: no message with this ID"])
        self.assertEqual(stat.S_IMODE(os.stat(self.out).st_mode), 0o600)

        for options in ({"ids": self.ids_file("20\n")}, {"ids": self.ids_file("20\n"), "before": "2026-01-04"},
                        {"ids": ""}):
            with self.assertRaises(SystemExit):
                self.export(client, **options)
        self.assertEqual(len(client.history), 4)

        self.out = os.path.join(tempfile.mkdtemp(), "stopped.jsonl")
        stops = Client(errors.FloodWaitError(None, 300), messages=messages, fails_at=2)
        with self.assertRaises(errors.FloodWaitError):
            self.export(stops, ids=self.ids_file("5\n30\n40\n45\n"))
        self.assertEqual(self.printed, ["== Ann (user, 7)", f"1 message(s) to {self.out}, the last is #30",
                                        "#5 skipped: no message with this ID"])
        self.assertEqual(self.exported(), [30])

    def test_ids_pause(self):
        waits = []

        async def sleep(seconds):
            waits.append(seconds)

        async def run(count):
            client = Client()
            found = [item.id async for item in tg.named(client, "peer", list(range(1, count + 1)))]
            return [len(ids) for target, ids in client.history]

        with mock.patch.object(tg.asyncio, "sleep", sleep):
            self.assertEqual(asyncio.run(run(300)), [100, 100, 100])
            self.assertEqual(asyncio.run(run(301)), [100, 100, 100, 1])
        self.assertEqual(waits, [0, 0, 10, 10, 10])

    def test_read_ids(self):
        self.assertEqual(tg.read_ids(self.ids_file("3\n1\n 2 \n\n3\n")), [1, 2, 3])
        self.assertEqual(tg.read_ids(self.ids_file(str(2 ** 31 - 1))), [2 ** 31 - 1])
        for bad in ("", "\n", "1\nx\n", "-1", "0", "01", "1.5", "#7", "٣", str(2 ** 31), "1,2", "1 2"):
            with self.assertRaises(SystemExit):
                tg.read_ids(self.ids_file(bad))
        for path in (os.path.join(tempfile.mkdtemp(), "none"), ""):
            with self.assertRaises(SystemExit):
                tg.read_ids(path)

    def media(self, client, ids):
        args = SimpleNamespace(chat="ann", id=ids, output=self.out)
        printed = io.StringIO()
        try:
            with contextlib.redirect_stdout(printed):
                asyncio.run(tg.cmd_media(client, args))
        finally:
            self.printed = printed.getvalue().splitlines()

    def test_media(self):
        tg.PAUSE = 0
        self.out = os.path.join(tempfile.mkdtemp(), "media")
        page = types.WebPage(1, "https://a.example/page", "a.example", 0, photo=PHOTO)
        client = Client(messages=[
            message(1, media=types.MessageMediaPhoto(photo=PHOTO)), message(2, media=document("image/png")),
            message(3, media=document("video/mp4")), message(4, media=types.MessageMediaPhoto(photo=PHOTO, ttl_seconds=5)),
            message(5, "text"), message(6, media=types.MessageMediaPhoto(photo=NO_DATA)),
            message(7, media=types.MessageMediaPhoto()), message(8, media=types.MessageMediaWebPage(page)),
            message(9, media=document("image/x-not-known")), message(11, media=types.MessageMediaPhoto(photo=LIVE))])
        self.media(client, [999, 10, 20, 30, 40, 50, 60, 70, 80, 90, 110])
        self.assertEqual(client.history, [("peer of Ann", [999, 10, 20, 30, 40, 50, 60, 70, 80, 90, 110])])
        self.assertEqual(self.printed, [
            "== Ann (user, 7)", "#999 skipped: no message with this ID",
            f"#10 {self.out}/10.jpg", f"#20 {self.out}/20.png", "#30 skipped: file video/mp4",
            "#40 skipped: media that deletes itself", "#50 skipped: no media", "#60 skipped: the photo has no data",
            "#70 skipped: the photo has no data", "#80 skipped: no media", f"#90 {self.out}/90",
            "#110 skipped: a photo with video"])
        self.assertEqual(sorted(os.listdir(self.out)), ["10.jpg", "20.png", "90"])
        self.assertEqual(stat.S_IMODE(os.stat(self.out).st_mode), 0o700)
        for name in os.listdir(self.out):
            path = os.path.join(self.out, name)
            with open(path, "rb") as file:
                self.assertEqual((file.read(), stat.S_IMODE(os.stat(path).st_mode)), (b"data", 0o600))

        os.remove(os.path.join(self.out, "20.png"))
        client.error = errors.FloodWaitError(None, 300)
        with self.assertRaises(errors.FloodWaitError):
            self.media(client, [50, 20, 10])
        self.assertEqual(self.printed, ["== Ann (user, 7)", "#50 skipped: no media"])
        self.assertEqual(sorted(os.listdir(self.out)), ["10.jpg", "90"])

    def test_draft_is_fixed(self):
        draft = tg.get_draft(self.db, self.n)
        self.assertEqual(draft["label"], "Ann (user, @ann, 7)")
        self.assertEqual(tg.draft_lines(draft)[:2], [f"draft {self.n}: draft", "to: Ann (user, @ann, 7)"])
        for column in ("chat", "label", "text"):
            with self.assertRaises(sqlite3.DatabaseError):
                self.db.execute(f"UPDATE drafts SET {column} = 1")

    def test_sent(self):
        client = Client()
        draft = self.send(client)
        self.assertEqual((draft["state"], draft["message_id"], draft["error"]), ("sent", 99, None))
        self.assertEqual(client.sent, [("peer of Ann", "line 1\nline 2", {"parse_mode": None, "link_preview": False})])
        self.assertEqual(client.state_at_send, "unknown")

    def test_no_second_send(self):
        for error in (None, errors.ChatWriteForbiddenError(None), ConnectionError("lost")):
            with self.subTest(error=error):
                self.n = tg.make_draft(self.db, ANN, "text")
                self.send(Client(error))
                again = Client()
                with self.assertRaises(SystemExit):
                    self.send(again)
                self.assertEqual(again.sent, [])

    def test_failed(self):
        for error in (errors.ChatWriteForbiddenError(None), errors.FloodWaitError(None, 30)):
            with self.subTest(error=error):
                self.n = tg.make_draft(self.db, ANN, "text")
                self.assertEqual(self.send(Client(error))["state"], "failed")

    def test_unknown(self):
        for error in (errors.RandomIdDuplicateError(None), ConnectionError("lost"), asyncio.CancelledError()):
            with self.subTest(error=error):
                self.n = tg.make_draft(self.db, ANN, "text")
                draft = self.send(Client(error))
                self.assertEqual(draft["state"], "unknown")
                self.assertTrue(draft["error"])

    def test_chat_not_in_list(self):
        client = Client(dialogs=())
        with self.assertRaises(SystemExit):
            self.send(client)
        self.assertEqual((client.sent, tg.get_draft(self.db, self.n)["state"]), ([], "draft"))

    def test_sign_in_asks_for_the_next_kind_of_code(self):
        calls, answers = [], iter(["+1 555", "", "", "000", "123"])

        class Login:
            async def send_code_request(self, phone):
                calls.append(("code", phone))
                first = len(calls) == 1
                return auth.SentCode(auth.SentCodeTypeApp(5) if first else auth.SentCodeTypeSms(5), "hash",
                                     next_type=auth.CodeTypeSms() if first else None)

            async def sign_in(self, phone=None, code=None, password=None):
                calls.append(("sign in", phone, code, password))
                if code == "000":
                    raise errors.PhoneCodeInvalidError(None)
                if code:
                    raise errors.SessionPasswordNeededError(None)
                if password == "bad":
                    raise errors.PasswordHashInvalidError(None)
                return "me"

        prompts, passwords = [], iter(["bad", "2fa"])
        me = asyncio.run(tg.sign_in(Login(), lambda prompt: prompts.append(prompt) or next(answers),
                                    lambda prompt: next(passwords)))
        self.assertEqual(me, "me")
        self.assertEqual(calls, [("code", "+1 555"), ("code", "+1 555"), ("sign in", "+1 555", "000", None),
                                 ("sign in", "+1 555", "123", None), ("sign in", None, None, "bad"),
                                 ("sign in", None, None, "2fa")])
        self.assertEqual(prompts[1:], ["code, or nothing to get a new code by Sms: ", "code: ", "code: ", "code: "])

    def test_qr_sign_in(self):
        calls, shown = [], []

        class Qr:
            url = "tg://login?token=1"

            async def wait(self):
                calls.append("wait")
                raise asyncio.TimeoutError() if calls.count("wait") == 1 else errors.SessionPasswordNeededError(None)

            async def recreate(self):
                calls.append("recreate")
                self.url = "tg://login?token=2"

        class Login:
            async def qr_login(self):
                return Qr()

            async def sign_in(self, password=None):
                calls.append(password)
                return "me"

        me = asyncio.run(tg.sign_in(Login(), lambda prompt: "", lambda prompt: "2fa", shown.append))
        self.assertEqual((me, calls), ("me", ["wait", "recreate", "wait", "2fa"]))
        self.assertEqual(shown, ["tg://login?token=1", "tg://login?token=2"])
        self.assertTrue(tg.new_client(1, "hash")._no_updates)
        self.assertFalse(tg.new_client(1, "hash", receive_updates=True)._no_updates)

    def test_send_has_one_attempt(self):
        client = tg.new_client(1, "hash", **tg.ONE_ATTEMPT)
        self.assertEqual(list(helpers.retry_range(client._request_retries)), [1])
        self.assertEqual((client._auto_reconnect, client.flood_sleep_threshold), (False, 0))


if __name__ == "__main__":
    unittest.main()
