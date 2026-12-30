# calendar

A plugin with one skill for Claude Code and pi. The skill reads and changes the events of one Google calendar with `cal.py`. It does not invite guests, and it sends no mail to guests.

`cal.py` needs [uv](https://docs.astral.sh/uv/). It uses a Google service account: an account for a program, with a key and no login in a browser. The account can use only the calendars that you share with it and public calendars. `cal.py` uses only the calendar in `CALENDAR_ID`.

## Configuration

Make one service account for each machine. Then you can stop the access of one machine and keep the others.

1. In the [Google Cloud Console](https://console.cloud.google.com), make a project and enable **Google Calendar API** in it.

2. Open **IAM & Admin > Service Accounts > Create service account**. Give it a name. It needs no role.

3. Open the account, then **Keys > Add key > Create new key > JSON**. The browser downloads the key file.

4. In the settings of your calendar in Google Calendar, share the calendar with the email address of the account. Select **Make changes and see event details**, or **See event details** for a machine that must only read.

5. Write the configuration on the machine. `CALENDAR_ID` is the ID from the calendar settings. For the main calendar, it is your Gmail address.

   ```sh
   mkdir -p ~/.config/calendar
   (umask 077; printf 'CALENDAR_ID=%s\nCALENDAR_KEY=%s\n' 'you@gmail.com' "$(jq -c . key.json)" > ~/.config/calendar/.env)
   ```

6. Delete the downloaded key file.

7. Do a test: `uv run <plugin folder>/cal.py list`.

The key does not expire by default. A person who has it can use the calendar as the service account can. To stop the access, delete the service account or remove it from the share settings of the calendar.

`cal.py` opens HTTPS connections to `www.googleapis.com` and `oauth2.googleapis.com`. If the sandbox of Claude Code is on, allow these hosts or exclude the command from the sandbox.

## Tests

In this folder: `uv run dev/test_cal.py`. The tests do not connect to Google.
