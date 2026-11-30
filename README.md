# Unolo → SpineHR attendance sync

Pulls attendance punches from the Unolo API and writes them into the SpineHR
`AttenInfo` table on your SQL Server. Runs on a machine inside your network —
Unolo never needs a connection into your database.

Inserts are idempotent: a punch that is already in the table (same employee,
date, time, and in/out flag) is skipped, so rerunning or overlapping date
ranges is always safe.

## Prerequisites

- **Node.js 18 or newer** on the machine that will run the sync
  (https://nodejs.org — the LTS installer is fine).
- Outbound HTTPS access from that machine to `apollo-lb-ext-ns.unolo.com`.
- Network access to your SQL Server, and a SQL login with **INSERT** permission
  on the `AttenInfo` table.
- Every employee in Unolo must have their **Employee ID** field set to their
  SpineHR EmpCode (max 10 characters) — punches for employees without a valid
  one are skipped and reported.

## API token

Before anything else, create an API token in Unolo:

1. Go to **Settings → API Keys → Create key**.
2. Grant the key **READ permission on the Attendance module**.
3. Copy the token — it is shown only once — and paste it into `.env` as
   `UNOLO_API_TOKEN`.

Without the Attendance read permission the sync fails with a permission error.

## Setup

```bash
cd spinehr-sync
npm install
copy .env.example .env     # Windows (use `cp` on Linux)
```

Fill in the token and database settings in `.env`, then verify everything
end-to-end (writes nothing):

```bash
node sync.js --check
```

This tests the Unolo API, the database connection, the `AttenInfo` table
layout, and INSERT permission, and tells you exactly which step failed if any.

## Usage

```bash
node sync.js                                   # sync today's punches
node sync.js --from=2026-08-01 --to=2026-08-14 # backfill a date range
node sync.js --dry-run                         # show what would be inserted
node sync.js --verbose                         # per-row logging
```

Every run ends with a summary:

```
Fetched: 412   Inserted: 398   Duplicates skipped: 14   Skipped (bad Employee ID): 0   Failed: 0
```

Exit code is `0` on success, `1` if any row or API request failed, `2` for
configuration errors.

Whenever a run has problems, they are also appended to **`sync-failures.log`**
next to the script — one block per run with a timestamp and the reason for
every punch that was not written (skipped Employee IDs, insert errors, failed
API requests). Successful runs add nothing, so the file only grows when
something needs attention.

## When to run

Run it once a day, **after every employee's punches are visible in Unolo for
the day** — i.e. at night, after the last shift has punched out. Punches from
offline phones can reach Unolo late; if you suspect a gap, rerun with
`--from=<an earlier date>` — duplicates are skipped, so it only fills what's
missing.

## Scheduling on Windows (Task Scheduler)

1. Find the full path to Node by running `where node` in Command Prompt
   (usually `C:\Program Files\nodejs\node.exe`).
2. Open **Task Scheduler** and choose **Action → Create Task…** (not "Create
   Basic Task", which hides some of the options below).
3. **General** tab:
   - Name: `Unolo SpineHR sync`
   - Select **Run whether user is logged on or not**, so the task also runs
     when nobody is logged in.
4. **Triggers** tab → **New…** → **Daily**, at a time after the last shift
   has punched out (e.g. 23:30).
5. **Actions** tab → **New…** → **Start a program**:
   - Program/script: the full Node path from step 1
   - Add arguments: `sync.js`
   - Start in: the full path of the `spinehr-sync` folder, e.g.
     `C:\spinehr-sync`. **This is required.** The script reads `.env` from
     this folder, and without it every run fails with a configuration error.
6. **Settings** tab: tick **Run task as soon as possible after a scheduled
   start is missed**, so a run missed while the machine was off still happens.
7. Click **OK** and enter the password of the Windows account the task runs
   as.

To test it, right-click the task → **Run**, then check **Last Run Result**:
`0x0` means success, `0x1` means some rows or API requests failed (details are
in `sync-failures.log`), and `0x2` means a configuration error. Run
`node sync.js --check` from the folder to find out which setting is wrong.

On Linux, a cron entry does the same:

```
30 23 * * * cd /opt/spinehr-sync && /usr/bin/node sync.js
```

## Notes and limits

- The Unolo API accepts at most a 31-day range per request; the script
  automatically splits longer backfills into multiple requests.
- API keys have a daily request limit (50/day by default). A normal daily
  sync uses 1 request. Contact Unolo if you need the limit raised.
- `EntryDate` and `EntryTime` both hold the full punch date and time in
  `ATTENDANCE_TZ` (default IST), stored as is. For example, a punch at
  9:34:24 AM IST on 30 Nov is stored as `2026-11-30 09:34:24` in both
  columns. Change `ATTENDANCE_TZ` only if your punches should be recorded in
  a different timezone.
- `UpdateUID` is `In` for a punch-in and `Out` for a punch-out. If your
  SpineHR table computes `InOutFlag` from `UpdateUID`, the script leaves
  `InOutFlag` to the table; otherwise it writes `I` / `O` there.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `Missing required settings in .env` | Copy `.env.example` to `.env` and fill in all values. |
| `The API key does not have permission` | Grant READ on the Attendance module to the key in Unolo → Settings → API Keys. |
| `Authentication failed -- check the username and password.` | Wrong SQL login credentials in `.env`. |
| `Could not reach the database host` | Check `SPINE_DB_HOST`/`SPINE_DB_PORT`, and that the firewall allows this machine. |
| `Table "AttenInfo" not found` | Check `SPINE_DB_NAME` and `SPINE_DB_TABLE` point at the SpineHR database. |
| `Table is missing required columns` | The configured table is not a SpineHR AttenInfo table. |
| `no INSERT permission` | Grant INSERT on the table to the SQL login. |
| `InOutFlag is a computed column (...) that fails for UpdateUID 'In'` | This SpineHR install computes InOutFlag from UpdateUID with a formula that can't take 'In' / 'Out'. Nothing was written. Send the full message (it includes the formula) to Unolo support. |
| Rows skipped with "no Employee ID" | Set the Employee ID (SpineHR EmpCode) on those employees in Unolo. |
| Rows skipped with "longer than 10 characters" | SpineHR EmpCodes are max 10 characters — correct the Employee ID in Unolo. |
