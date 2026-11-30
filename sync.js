#!/usr/bin/env node
'use strict';

// Unolo -> SpineHR attendance sync.
//
// Pulls attendance punches from Unolo's external GraphQL API
// (get_attendances_by_companyID) and inserts them into the SpineHR AttenInfo
// table on the customer's SQL Server. Inserts use WHERE NOT EXISTS on
// (empCode, entryDate, entryTime, inOutFlag), so reruns and overlapping date
// ranges are idempotent, and rows dedup against Unolo's built-in server-side
// SpineHR integration — provided the row bytes match. That byte-compatibility
// is the reason for two things in this file:
//   1. mssqlClient.js is a copy of the server-side integration's client
//      (same SQL, same parameter types, same connection options).
//   2. Timestamps are rendered in ATTENDANCE_TZ (not the machine's timezone),
//      which must equal the timezone Unolo's servers format punches in.
//
// Usage:
//   node sync.js                       sync today's punches
//   node sync.js --from=YYYY-MM-DD --to=YYYY-MM-DD   backfill a range
//   node sync.js --check               test API + DB connectivity, no writes
//   node sync.js --dry-run             fetch and map, print rows, no writes
//   node sync.js --verbose             extra logging
//
// Exit codes: 0 = success, 1 = some rows/chunks failed, 2 = config/usage error.

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const mssqlClient = require('./mssqlClient');

const FAILURE_LOG = path.join(__dirname, 'sync-failures.log');

const MAX_RANGE_DAYS = 31; // the API rejects ranges where (endDate - startDate) > 31 days
const EMPCODE_MAX_LENGTH = 10; // AttenInfo.empCode is NVARCHAR(10) per the SpineHR vendor spec
const RATE_LIMIT_WARN_CHUNKS = 40; // default external API limit is 50 requests/day

const ATTENDANCE_QUERY = `
  query ($startDate: Date!, $endDate: Date!) {
    get_attendances_by_companyID(startDate: $startDate, endDate: $endDate) {
      internalEmpID
      eventTypeID
      timestamp
      processingDate
    }
  }`;

// ---- config ----------------------------------------------------------------

function loadConfig() {
    const env = process.env;
    const config = {
        token: env.UNOLO_API_TOKEN,
        endpoint: env.UNOLO_ENDPOINT || 'https://apollo-lb-ext-ns.unolo.com/graphql',
        tz: env.ATTENDANCE_TZ || 'Asia/Kolkata',
        creds: {
            host:      env.SPINE_DB_HOST,
            port:      env.SPINE_DB_PORT ? Number(env.SPINE_DB_PORT) : 1433,
            dbName:    env.SPINE_DB_NAME,
            tableName: env.SPINE_DB_TABLE || 'AttenInfo',
            username:  env.SPINE_DB_USER,
            password:  env.SPINE_DB_PASSWORD || '',
        },
    };
    const missing = [];
    if (!config.token) missing.push('UNOLO_API_TOKEN');
    if (!config.creds.host) missing.push('SPINE_DB_HOST');
    if (!config.creds.dbName) missing.push('SPINE_DB_NAME');
    if (!config.creds.username) missing.push('SPINE_DB_USER');
    if (missing.length) {
        fail(2, `Missing required settings in .env: ${missing.join(', ')}\n` +
            'Copy .env.example to .env and fill in the values.');
    }
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: config.tz });
    } catch (e) {
        fail(2, `ATTENDANCE_TZ "${config.tz}" is not a valid IANA timezone name.`);
    }
    return config;
}

function parseArgs(argv) {
    const args = { from: null, to: null, check: false, dryRun: false, verbose: false };
    for (const raw of argv.slice(2)) {
        if (raw === '--check') args.check = true;
        else if (raw === '--dry-run') args.dryRun = true;
        else if (raw === '--verbose') args.verbose = true;
        else if (raw.startsWith('--from=')) args.from = raw.slice('--from='.length);
        else if (raw.startsWith('--to=')) args.to = raw.slice('--to='.length);
        else fail(2, `Unknown argument: ${raw}\nSupported: --from=YYYY-MM-DD --to=YYYY-MM-DD --check --dry-run --verbose`);
    }
    if ((args.from && !args.to) || (!args.from && args.to)) {
        fail(2, '--from and --to must be given together.');
    }
    for (const [name, val] of [['--from', args.from], ['--to', args.to]]) {
        if (val && !/^\d{4}-\d{2}-\d{2}$/.test(val)) {
            fail(2, `${name} must be YYYY-MM-DD, got "${val}"`);
        }
    }
    if (args.from && args.from > args.to) {
        fail(2, `--from (${args.from}) is after --to (${args.to}).`);
    }
    return args;
}

// ---- timezone helpers --------------------------------------------------------
// The stored entryDate/entryTime bytes must match what Unolo's server-side
// integration writes. That integration formats the punch timestamp in the
// Unolo server's timezone, and the mssql driver then stores the wall-clock
// converted through that same timezone. These helpers reproduce both steps
// using ATTENDANCE_TZ, so the customer machine's own timezone never matters.

// What wall-clock does `timeZone` show at instant `date`?
function wallClockAt(date, timeZone) {
    const dtf = new Intl.DateTimeFormat('en-US', {
        timeZone,
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
        hour12: false,
    });
    const map = {};
    for (const part of dtf.formatToParts(date)) map[part.type] = part.value;
    return {
        y: Number(map.year),
        m: Number(map.month),
        d: Number(map.day),
        hh: Number(map.hour) === 24 ? 0 : Number(map.hour), // some ICU builds render midnight as 24
        mm: Number(map.minute),
        ss: Number(map.second),
    };
}

// At what instant does `timeZone` show wall-clock `parts`? (Inverse of
// wallClockAt; iterates because the offset at the guess may differ from the
// offset at the answer — including historical sub-minute offsets like
// Asia/Kolkata in 1900, which the entryTime sentinel date hits.)
function wallClockToDate(parts, timeZone) {
    const target = Date.UTC(parts.y, parts.m - 1, parts.d, parts.hh, parts.mm, parts.ss);
    let guess = target;
    for (let i = 0; i < 3; i++) {
        const shown = wallClockAt(new Date(guess), timeZone);
        const shownUtc = Date.UTC(shown.y, shown.m - 1, shown.d, shown.hh, shown.mm, shown.ss);
        const diff = target - shownUtc;
        if (diff === 0) break;
        guess += diff;
    }
    return new Date(guess);
}

const pad = (n) => String(n).padStart(2, '0');
const dateStr = (p) => `${String(p.y).padStart(4, '0')}-${pad(p.m)}-${pad(p.d)}`;

// ---- row mapping -------------------------------------------------------------
// Field-for-field replica of the server-side integration's buildAttenInfoRow:
// entryDate = punch date at midnight, entryTime = punch time on the 1900-01-01
// sentinel date, both in ATTENDANCE_TZ. Values are passed to the driver as
// Date instants (same bytes the server-side string path produces).

function deriveInOutFlag(eventTypeID) {
    if (eventTypeID === 8) return 'I';
    if (eventTypeID === 9) return 'O';
    return 'Z';
}

function buildAttenInfoRow(attendance, tz) {
    const wall = wallClockAt(new Date(Number(attendance.timestamp)), tz);
    return {
        row: {
            empCode:   attendance.internalEmpID || null,
            ticketNo:  null,
            entryDate: wallClockToDate({ y: wall.y, m: wall.m, d: wall.d, hh: 0, mm: 0, ss: 0 }, tz),
            inOutFlag: deriveInOutFlag(attendance.eventTypeID),
            entryTime: wallClockToDate({ y: 1900, m: 1, d: 1, hh: wall.hh, mm: wall.mm, ss: wall.ss }, tz),
            trfFlag:   0,
            updateUID: null,
            location:  null,
            errmsg:    null,
        },
        display: {
            empCode:   attendance.internalEmpID || '(none)',
            entryDate: `${dateStr(wall)} 00:00:00`,
            entryTime: `1900-01-01 ${pad(wall.hh)}:${pad(wall.mm)}:${pad(wall.ss)}`,
            inOutFlag: deriveInOutFlag(attendance.eventTypeID),
        },
    };
}

// ---- Unolo API ---------------------------------------------------------------

async function fetchAttendances(config, startDate, endDate, verbose) {
    const doPost = () => axios.post(
        config.endpoint,
        { query: ATTENDANCE_QUERY, variables: { startDate, endDate } },
        {
            headers: { 'Content-Type': 'application/json', token: config.token },
            timeout: 60000,
            validateStatus: () => true,
        }
    );

    let res = await doPost();
    if (res.status === 429 || res.status >= 500) {
        console.log(`  HTTP ${res.status} from API, retrying in 5s...`);
        await new Promise((r) => setTimeout(r, 5000));
        res = await doPost();
    }
    if (res.status !== 200) {
        throw new Error(`API returned HTTP ${res.status}: ${JSON.stringify(res.data).slice(0, 300)}`);
    }
    if (res.data.errors && res.data.errors.length) {
        const message = res.data.errors.map((e) => e.message).join('; ');
        if (verbose) console.log('  GraphQL errors: %s', JSON.stringify(res.data.errors, null, 2));
        if (/permission|forbidden/i.test(message)) {
            fail(2, `The API key does not have permission for this call: ${message}\n` +
                'Grant READ permission on the Attendance module to this key in Unolo: Settings -> API Keys.');
        }
        throw new Error(`GraphQL error: ${message}`);
    }
    const rows = res.data.data && res.data.data.get_attendances_by_companyID;
    if (!Array.isArray(rows)) {
        throw new Error(`Unexpected API response: ${JSON.stringify(res.data).slice(0, 300)}`);
    }
    return rows;
}

// Split [from, to] (inclusive YYYY-MM-DD strings) into windows the API accepts.
function chunkDateRange(from, to) {
    const chunks = [];
    let cursor = new Date(`${from}T00:00:00Z`);
    const end = new Date(`${to}T00:00:00Z`);
    while (cursor <= end) {
        const chunkEnd = new Date(cursor);
        chunkEnd.setUTCDate(chunkEnd.getUTCDate() + MAX_RANGE_DAYS);
        const effectiveEnd = chunkEnd <= end ? chunkEnd : end;
        chunks.push([cursor.toISOString().slice(0, 10), effectiveEnd.toISOString().slice(0, 10)]);
        cursor = new Date(effectiveEnd);
        cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    return chunks;
}

// ---- --check mode ------------------------------------------------------------
// Same four DB steps as the built-in integration's connection test, plus an
// API probe, so one command validates both sides before scheduling the sync.

async function runCheck(config) {
    console.log('1. Unolo API...');
    try {
        const today = dateStr(wallClockAt(new Date(), config.tz));
        const rows = await fetchAttendances(config, today, today, false);
        console.log(`   OK — API reachable, ${rows.length} punches found for today (${today}).`);
    } catch (err) {
        console.log(`   FAILED — ${err.message}`);
        return 2;
    }

    let pool;
    try {
        console.log('2. Database connection...');
        try {
            pool = await mssqlClient.openConnection(config.creds);
            console.log(`   OK — connected to ${config.creds.host}:${config.creds.port}/${config.creds.dbName}.`);
        } catch (err) {
            console.log(`   FAILED — ${friendlyConnectionError(err)}`);
            return 2;
        }

        console.log('3. Table lookup...');
        const schemaName = await mssqlClient.findTableSchema(pool, config.creds.tableName);
        if (!schemaName) {
            console.log(`   FAILED — table "${config.creds.tableName}" not found on database "${config.creds.dbName}".`);
            return 2;
        }
        console.log(`   OK — found ${schemaName}.${config.creds.tableName}.`);

        console.log('4. Column check...');
        const cols = await mssqlClient.fetchColumnMetadata(pool, schemaName, config.creds.tableName);
        const colCheck = mssqlClient.validateColumns(cols);
        if (!colCheck.ok) {
            console.log(`   FAILED — ${colCheck.message}`);
            return 2;
        }
        console.log('   OK — all expected AttenInfo columns present.');

        console.log('4b. InOutFlag column...');
        const prep = await prepareInOutFlag(pool, schemaName, config.creds.tableName, ['I', 'O', 'Z']);
        if (prep.error) {
            console.log(`   FAILED — ${prep.error}`);
            for (const t of prep.tried) console.log(`     ${t}`);
            return 2;
        }
        if (!prep.computed) {
            console.log('   OK — plain column, written directly.');
        } else {
            console.log(`   OK — computed from UpdateUID (${prep.computed.definition}); will write ${describeInOutFlagMapping(prep)}.`);
            if (!prep.map.Z) console.log("   NOTE — no UpdateUID value gives 'Z'; punches that are neither in nor out will be reported as failed.");
        }

        console.log('5. INSERT permission...');
        const canInsert = await mssqlClient.checkInsertPermission(pool, schemaName, config.creds.tableName);
        if (!canInsert) {
            console.log(`   FAILED — user "${config.creds.username}" has no INSERT permission on ${schemaName}.${config.creds.tableName}.`);
            return 2;
        }
        console.log('   OK — INSERT permitted.');

        console.log('\nAll checks passed.');
        return 0;
    } finally {
        mssqlClient.closeQuietly(pool);
    }
}

function friendlyConnectionError(err) {
    const code = err && err.code;
    if (code === 'ELOGIN')   return 'Authentication failed -- check the username and password.';
    if (code === 'ESOCKET')  return 'Could not reach the database host. Check the IP/hostname and port.';
    if (code === 'ETIMEOUT' || code === 'ETIMEDOUT') return 'Connection timed out -- check network/firewall, then retry.';
    if (code === 'EINSTLOOKUP') return 'Could not find the SQL Server instance on this host.';
    return `Could not connect to the database: ${err && err.message ? err.message : String(err)}`;
}

// Works out how to write InOutFlag on this table. Normal tables take it
// directly. Some SpineHR installs compute InOutFlag from UpdateUID; then we
// find the UpdateUID value the table's formula maps to each flag we need.
// Returns { computed: null } for a normal table, { computed, map, tried } for
// a computed one, or { error, tried } when the flags can't be produced.
async function prepareInOutFlag(pool, schemaName, tableName, flagsNeeded) {
    const computed = await mssqlClient.fetchComputedInOutFlag(pool, schemaName, tableName);
    if (!computed) return { computed: null };
    if (!computed.updateUIDName) {
        return { error: `InOutFlag is a computed column (${computed.definition}) and the table has no UpdateUID column to drive it.`, tried: [] };
    }
    const flags = [...new Set(flagsNeeded)];
    const { map, tried } = await mssqlClient.resolveUpdateUIDValues(pool, schemaName, tableName, computed, flags);
    const unresolvedInOut = ['I', 'O'].filter((f) => flags.includes(f) && !map[f]);
    if (unresolvedInOut.length) {
        return {
            error: `InOutFlag is a computed column with formula ${computed.definition}, and no UpdateUID value makes it ` +
                `${unresolvedInOut.map((f) => `'${f}'`).join(' / ')}. Send this message to Unolo support.`,
            tried,
        };
    }
    return { computed, map, tried };
}

function describeInOutFlagMapping(prep) {
    return Object.entries(prep.map).map(([flag, v]) => `${flag} via UpdateUID '${v}'`).join(', ');
}

// ---- main --------------------------------------------------------------------

function fail(code, message) {
    console.error(message);
    process.exit(code);
}

async function main() {
    const args = parseArgs(process.argv);
    const config = loadConfig();

    if (args.check) {
        process.exit(await runCheck(config));
    }

    const today = dateStr(wallClockAt(new Date(), config.tz));
    const from = args.from || today;
    const to = args.to || today;
    if (to > today) {
        fail(2, `--to (${to}) is in the future (today in ${config.tz} is ${today}).`);
    }

    const chunks = chunkDateRange(from, to);
    if (chunks.length > RATE_LIMIT_WARN_CHUNKS) {
        console.log(`WARNING: this range needs ${chunks.length} API requests; the default limit is 50/day. Consider splitting the backfill across days.`);
    }
    console.log(`Syncing punches from ${from} to ${to} (${chunks.length} API request${chunks.length > 1 ? 's' : ''}, timezone ${config.tz})${args.dryRun ? ' [dry run]' : ''}`);

    // Problems collected during the run; appended to sync-failures.log at the end
    // so the client has a persistent record of every punch that didn't make it, and why.
    const problems = [];

    // Fetch all chunks first so a DB problem can't waste API quota on a rerun.
    const attendances = [];
    let failedChunks = 0;
    for (let i = 0; i < chunks.length; i++) {
        const [start, end] = chunks[i];
        try {
            const rows = await fetchAttendances(config, start, end, args.verbose);
            if (args.verbose || chunks.length > 1) {
                console.log(`  chunk ${i + 1}/${chunks.length} (${start} .. ${end}): ${rows.length} punches`);
            }
            attendances.push(...rows);
        } catch (err) {
            failedChunks++;
            console.error(`  chunk ${i + 1}/${chunks.length} (${start} .. ${end}) FAILED: ${err.message}`);
            problems.push(`API FAILED   dates ${start} .. ${end} not fetched: ${err.message}`);
        }
    }
    console.log(`Fetched ${attendances.length} punches.`);

    let inserted = 0, duplicates = 0, skippedBadEmpID = 0, failedRows = 0;

    const punchDesc = (a) => {
        const wall = wallClockAt(new Date(Number(a.timestamp)), config.tz);
        return `${dateStr(wall)} ${pad(wall.hh)}:${pad(wall.mm)}:${pad(wall.ss)} ${deriveInOutFlag(a.eventTypeID)}`;
    };

    const mapped = [];
    const tooLongEmpIDs = new Map(); // empID -> punch count
    for (const attendance of attendances) {
        if (!attendance.internalEmpID) {
            skippedBadEmpID++;
            problems.push(`SKIPPED      punch ${punchDesc(attendance)} — employee has no Employee ID set in Unolo`);
            if (args.verbose) {
                console.log(`  skipping punch at ${punchDesc(attendance)} — employee has no Employee ID set in Unolo`);
            }
            continue;
        }
        if (String(attendance.internalEmpID).length > EMPCODE_MAX_LENGTH) {
            skippedBadEmpID++;
            tooLongEmpIDs.set(attendance.internalEmpID, (tooLongEmpIDs.get(attendance.internalEmpID) || 0) + 1);
            problems.push(`SKIPPED      punch ${punchDesc(attendance)} for "${attendance.internalEmpID}" — Employee ID longer than ${EMPCODE_MAX_LENGTH} chars (SpineHR EmpCode limit)`);
            continue;
        }
        mapped.push(buildAttenInfoRow(attendance, config.tz));
    }
    for (const [empID, count] of tooLongEmpIDs) {
        console.log(`  skipping ${count} punch${count > 1 ? 'es' : ''} for "${empID}" — Employee ID is longer than ${EMPCODE_MAX_LENGTH} characters (SpineHR EmpCode limit). Fix the Employee ID in Unolo.`);
    }

    if (args.dryRun) {
        console.log('\nempCode          entryDate            entryTime            inOut');
        for (const { display } of mapped) {
            console.log(`${display.empCode.padEnd(16)} ${display.entryDate}  ${display.entryTime}  ${display.inOutFlag}`);
        }
        console.log(`\nDry run — nothing written. Would attempt ${mapped.length} rows (${skippedBadEmpID} skipped for missing/too-long Employee ID).`);
        process.exit(failedChunks > 0 ? 1 : 0);
    }

    // Append this run's problems to sync-failures.log so there is a permanent,
    // per-run record of every punch that was not written, with the reason.
    const flushFailureLog = () => {
        if (problems.length === 0) return;
        const now = wallClockAt(new Date(), config.tz);
        const header = `[${dateStr(now)} ${pad(now.hh)}:${pad(now.mm)}:${pad(now.ss)} ${config.tz}] run ${from} .. ${to} — ${problems.length} problem${problems.length > 1 ? 's' : ''}`;
        fs.appendFileSync(FAILURE_LOG, header + '\n' + problems.map((p) => '  ' + p).join('\n') + '\n');
        console.log(`Problems recorded in ${FAILURE_LOG}`);
    };

    if (mapped.length > 0) {
        let pool;
        try {
            pool = await mssqlClient.openConnection(config.creds);
            const schemaName = await mssqlClient.findTableSchema(pool, config.creds.tableName);
            if (!schemaName) {
                problems.push(`DB FAILED    table "${config.creds.tableName}" not found on database "${config.creds.dbName}" — no rows written`);
                flushFailureLog();
                fail(2, `Table "${config.creds.tableName}" not found on database "${config.creds.dbName}".`);
            }
            const prep = await prepareInOutFlag(pool, schemaName, config.creds.tableName, mapped.map((m) => m.row.inOutFlag));
            if (prep.error) {
                problems.push(`DB FAILED    ${prep.error} — no rows written`);
                for (const t of prep.tried) problems.push(`               ${t}`);
                flushFailureLog();
                fail(2, prep.error);
            }
            if (prep.computed) {
                console.log(`InOutFlag is computed from UpdateUID on this table; writing ${describeInOutFlagMapping(prep)}.`);
            }
            for (const { row, display } of mapped) {
                try {
                    let result;
                    if (!prep.computed) {
                        result = await mssqlClient.insertAttendanceRowIfAbsent(pool, schemaName, config.creds.tableName, row);
                    } else {
                        const updateUID = prep.map[row.inOutFlag];
                        if (updateUID === undefined) {
                            throw new Error(`no UpdateUID value makes the computed InOutFlag '${row.inOutFlag}'`);
                        }
                        result = await mssqlClient.insertAttendanceRowIfAbsentComputed(
                            pool, schemaName, config.creds.tableName, { ...row, updateUID });
                    }
                    const affected = result && result.rowsAffected && result.rowsAffected[0];
                    if (affected === 0) {
                        duplicates++;
                        if (args.verbose) console.log(`  duplicate, skipped: ${display.empCode} ${display.entryDate} ${display.entryTime} ${display.inOutFlag}`);
                    } else {
                        inserted++;
                        if (args.verbose) console.log(`  inserted: ${display.empCode} ${display.entryDate} ${display.entryTime} ${display.inOutFlag}`);
                    }
                } catch (err) {
                    failedRows++;
                    console.error(`  failed to insert row for ${display.empCode}: ${err.message}`);
                    problems.push(`INSERT FAILED row ${display.empCode} ${display.entryDate.slice(0, 10)} ${display.entryTime.slice(11)} ${display.inOutFlag} — ${err.message}`);
                }
            }
        } catch (err) {
            problems.push(`DB FAILED    ${friendlyConnectionError(err)} — ${mapped.length - inserted - duplicates - failedRows} rows not attempted`);
            flushFailureLog();
            fail(1, `Database error: ${friendlyConnectionError(err)}`);
        } finally {
            mssqlClient.closeQuietly(pool);
        }
    }

    console.log(`\nFetched: ${attendances.length}   Inserted: ${inserted}   Duplicates skipped: ${duplicates}   Skipped (bad Employee ID): ${skippedBadEmpID}   Failed: ${failedRows}${failedChunks ? `   Failed API chunks: ${failedChunks}` : ''}`);
    flushFailureLog();
    process.exit(failedRows > 0 || failedChunks > 0 ? 1 : 0);
}

if (require.main === module) {
    main().catch((err) => {
        console.error(`Unexpected error: ${err.stack || err}`);
        process.exit(1);
    });
}

module.exports = { wallClockAt, wallClockToDate, buildAttenInfoRow, deriveInOutFlag, chunkDateRange };
