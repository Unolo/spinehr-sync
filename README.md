# Unolo → SpineHR attendance sync

Pulls attendance punches from the Unolo API and writes them into the SpineHR
`AttenInfo` table on your SQL Server. Runs on a machine inside your network —
Unolo never needs a connection into your database.

Inserts are idempotent: a punch that is already in the table (same employee,
date, time, and in/out flag) is skipped, so you can rerun the script or overlap
date ranges safely.

## Prerequisites

- **Node.js 18 or newer** on the machine that will run the sync
  (https://nodejs.org — the LTS installer is fine).
- Outbound HTTPS access from that machine to `apollo-lb-ext-ns.unolo.com`.
- Network access to your SQL Server, and a SQL login with **INSERT** permission
  on the `AttenInfo` table.
- A **Unolo API key** with **READ permission on the Attendance module**:
  in Unolo, go to *Settings → API Keys → Create key*, tick Attendance read,
  and copy the token.
- Every employee in Unolo must have their **Employee ID** field set to their
  SpineHR EmpCode — punches for employees without one are skipped (reported
  in the run summary).

## Setup

```bash
cd spinehr-sync
npm install
copy .env.example .env     # Windows (use `cp` on Linux)
```

Edit `.env` and fill in the token and database settings. Then verify
everything end-to-end (no data is written):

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
Fetched: 412   Inserted: 398   Duplicates skipped: 14   Skipped (no Employee ID): 0   Failed: 0
```

Exit code is `0` on success, `1` if any row or API request failed, `2` for
configuration errors — useful for monitoring from a scheduler.

Whenever a run has problems, they are also appended to **`sync-failures.log`**
next to the script — one block per run with a timestamp and the reason for
every punch that was not written (skipped Employee IDs, insert errors, failed
API requests). Successful runs add nothing, so the file only grows when
something needs attention.

## Scheduling

Run it once or twice a day. Punches can reach Unolo late (offline phones), so
a nightly run that re-covers the previous day heals gaps automatically —
duplicates are skipped.

**Windows Task Scheduler** (daily at 23:30, covering yesterday and today —
run this once in an admin prompt, then add `--from`/`--to` logic in a small
`.bat` if you want the two-day window):

```
schtasks /create /tn "Unolo SpineHR Sync" /sc daily /st 23:30 ^
  /tr "\"C:\Program Files\nodejs\node.exe\" C:\spinehr-sync\sync.js"
```

**Linux cron** (23:30 daily):

```
30 23 * * * cd /opt/spinehr-sync && /usr/bin/node sync.js >> sync.log 2>&1
```

## Notes and limits

- The Unolo API accepts at most a 31-day range per request; the script
  automatically splits longer backfills into multiple requests.
- API keys have a daily request limit (50/day by default). A normal daily
  sync uses 1 request; very large backfills may need to be spread across days.
  Contact Unolo if you need the limit raised.
- **Do not change `ATTENDANCE_TZ`** unless Unolo support tells you to. It must
  match the timezone Unolo's servers use so that rows written by this script
  and by Unolo's built-in SpineHR integration are identical (that is what
  makes duplicate detection work between the two).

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
| Rows skipped with "no Employee ID" | Set the Employee ID (SpineHR EmpCode) on those employees in Unolo. |
| Rows skipped with "longer than 10 characters" | SpineHR EmpCodes are max 10 characters — correct the Employee ID in Unolo. |
