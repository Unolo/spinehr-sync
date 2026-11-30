// Copied from Unolo's server-side SpineHR integration
// (senselib-misc/integrations/spineHR/mssqlClient.js). Keep in sync with the
// source: identical connection options, SQL text, and parameter types are what
// guarantee this script's rows dedup against rows written by the built-in
// integration. Only divergence: insertAttendanceRowIfAbsent returns the query
// result so the caller can count duplicate-skipped rows via rowsAffected, and
// the computed-InOutFlag helpers further down (sync-script only).
const sql = require('mssql');

const EXPECTED_COLUMNS = {
    srno:      { types: ['int'] },
    empCode:   { types: ['nvarchar', 'varchar', 'char', 'nchar'] },
    ticketNo:  { types: ['int'] },
    entryDate: { types: ['datetime', 'datetime2', 'smalldatetime'] },
    inOutFlag: { types: ['nvarchar', 'varchar', 'char', 'nchar'] },
    entryTime: { types: ['datetime', 'datetime2', 'smalldatetime'] },
    trfFlag:   { types: ['smallint', 'int', 'tinyint'] },
    updateUID: { types: ['nvarchar', 'varchar', 'char', 'nchar'] },
    location:  { types: ['nvarchar', 'varchar', 'char', 'nchar'] },
    errmsg:    { types: ['nvarchar', 'varchar', 'char', 'nchar'] },
};

// Validate that a string is a safe SQL identifier (alphanumeric + underscore).
// Used for table/schema names which can't be parameterized in T-SQL.
function isSafeIdentifier(s) {
    return typeof s === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(s);
}

function buildConnectionConfig(creds) {
    const config = {
        server: creds.host,
        port: Number(creds.port) || 1433,
        database: creds.dbName,
        user: creds.username,
        options: {
            encrypt: false,
            trustServerCertificate: true,
        },
        connectionTimeout: 10000,
        requestTimeout: 15000,
    };
    if (creds.password) {
        config.password = creds.password;
    }
    return config;
}

async function openConnection(creds) {
    const pool = new sql.ConnectionPool(buildConnectionConfig(creds));
    await pool.connect();
    return pool;
}

async function findTableSchema(pool, tableName) {
    const result = await pool.request()
        .input('tableName', sql.NVarChar(128), tableName)
        .query(`SELECT s.name AS schemaName
                FROM sys.tables t
                JOIN sys.schemas s ON t.schema_id = s.schema_id
                WHERE t.name = @tableName`);
    if (!result.recordset || result.recordset.length === 0) return null;
    return result.recordset[0].schemaName;
}

async function fetchColumnMetadata(pool, schemaName, tableName) {
    const result = await pool.request()
        .input('schemaName', sql.NVarChar(128), schemaName)
        .input('tableName', sql.NVarChar(128), tableName)
        .query(`SELECT COLUMN_NAME, DATA_TYPE
                FROM INFORMATION_SCHEMA.COLUMNS
                WHERE TABLE_SCHEMA = @schemaName AND TABLE_NAME = @tableName`);
    // Keys are lowercased so the comparison in validateColumns is
    // case-insensitive -- matches SQL Server's default collation behaviour,
    // and works against the vendor spec which declares columns in PascalCase
    // (EmpCode, TicketNo, EntryDate, ...).
    const cols = {};
    for (const row of result.recordset) {
        cols[String(row.COLUMN_NAME).toLowerCase()] = String(row.DATA_TYPE).toLowerCase();
    }
    return cols;
}

function validateColumns(actualCols) {
    const missing = [];
    const typeMismatch = [];
    for (const [name, spec] of Object.entries(EXPECTED_COLUMNS)) {
        const actualType = actualCols[name.toLowerCase()];
        if (!actualType) {
            missing.push(name);
            continue;
        }
        if (!spec.types.includes(actualType)) {
            typeMismatch.push(`${name} (expected ${spec.types.join('|')}, got ${actualType})`);
        }
    }
    if (missing.length) {
        return { ok: false, message: `Table is missing required columns: ${missing.join(', ')}` };
    }
    if (typeMismatch.length) {
        return { ok: false, message: `Column type mismatch: ${typeMismatch.join('; ')}` };
    }
    return { ok: true };
}

async function checkInsertPermission(pool, schemaName, tableName) {
    const result = await pool.request()
        .input('fullName', sql.NVarChar(260), `${schemaName}.${tableName}`)
        .query(`SELECT HAS_PERMS_BY_NAME(@fullName, 'OBJECT', 'INSERT') AS canInsert`);
    return result.recordset[0] && result.recordset[0].canInsert === 1;
}

async function insertAttendanceRowIfAbsent(pool, schemaName, tableName, row) {
    if (!isSafeIdentifier(schemaName) || !isSafeIdentifier(tableName)) {
        throw new Error(`Unsafe schema/table identifier: ${schemaName}.${tableName}`);
    }
    const fullTable = `[${schemaName}].[${tableName}]`;
    const queryText = `
        INSERT INTO ${fullTable}
            (empCode, ticketNo, entryDate, inOutFlag, entryTime, trfFlag, updateUID, location, errmsg)
        SELECT @empCode, @ticketNo, @entryDate, @inOutFlag, @entryTime, @trfFlag, @updateUID, @location, @errmsg
        WHERE NOT EXISTS (
            SELECT 1 FROM ${fullTable}
            WHERE empCode   = @empCode
              AND entryDate = @entryDate
              AND entryTime = @entryTime
              AND inOutFlag = @inOutFlag
        )`;
    return await pool.request()
        .input('empCode',   sql.NVarChar(10),  row.empCode)
        .input('ticketNo',  sql.Int,           row.ticketNo)
        .input('entryDate', sql.DateTime,      row.entryDate)
        .input('inOutFlag', sql.NVarChar(10),  row.inOutFlag)
        .input('entryTime', sql.DateTime,      row.entryTime)
        .input('trfFlag',   sql.SmallInt,      row.trfFlag)
        .input('updateUID', sql.NVarChar(20),  row.updateUID)
        .input('location',  sql.NVarChar(50),  row.location)
        .input('errmsg',    sql.NVarChar(255), row.errmsg)
        .query(queryText);
}

// ---- computed InOutFlag ------------------------------------------------------
// Some SpineHR installs define InOutFlag as a computed column derived from
// UpdateUID (e.g. CASE WHEN [UpdateUID] = ... THEN 'I' ...). SQL Server rejects
// any INSERT that names a computed column, so for those tables we leave
// InOutFlag out of the INSERT and write UpdateUID instead, choosing the value
// that the table's own formula turns into the flag we want.

const UPDATEUID_CANDIDATES = ['I', 'O', 'Z', 'IN', 'OUT', 'In', 'Out', 'i', 'o', 'z',
    '0', '1', '2', '3', 'P', 'E', 'X', 'CHECKIN', 'CHECKOUT', 'Check In', 'Check Out'];

// Returns { inOutFlagName, updateUIDName, definition, otherColumns } when
// InOutFlag is computed, or null when it is a plain column.
async function fetchComputedInOutFlag(pool, schemaName, tableName) {
    if (!isSafeIdentifier(schemaName) || !isSafeIdentifier(tableName)) {
        throw new Error(`Unsafe schema/table identifier: ${schemaName}.${tableName}`);
    }
    const result = await pool.request()
        .input('fullName', sql.NVarChar(260), `[${schemaName}].[${tableName}]`)
        .query(`SELECT c.name AS columnName, c.is_computed AS isComputed, cc.definition AS definition
                FROM sys.columns c
                LEFT JOIN sys.computed_columns cc
                  ON cc.object_id = c.object_id AND cc.column_id = c.column_id
                WHERE c.object_id = OBJECT_ID(@fullName)`);
    const cols = result.recordset || [];
    const inOut = cols.find((c) => String(c.columnName).toLowerCase() === 'inoutflag');
    if (!inOut || !inOut.isComputed) return null;
    const updateUID = cols.find((c) => String(c.columnName).toLowerCase() === 'updateuid');
    return {
        inOutFlagName: inOut.columnName,
        updateUIDName: updateUID ? updateUID.columnName : null,
        definition: inOut.definition,
        otherColumns: cols
            .filter((c) => !c.isComputed && c !== updateUID)
            .map((c) => c.columnName),
    };
}

const bracket = (name) => `[${String(name).replace(/]/g, ']]')}]`;

// Evaluates the table's InOutFlag formula for one UpdateUID value without
// writing anything: UpdateUID comes from a one-row derived table and every
// other column is NULL (via an empty OUTER APPLY over the table itself, so the
// formula's column references bind exactly as they would on a real row).
async function evaluateInOutFlag(pool, schemaName, tableName, computed, updateUIDValue) {
    const fullTable = `[${schemaName}].[${tableName}]`;
    const others = computed.otherColumns.length
        ? `OUTER APPLY (SELECT TOP 0 ${computed.otherColumns.map(bracket).join(', ')} FROM ${fullTable}) t`
        : '';
    const queryText = `
        SELECT TOP 1 CAST((${computed.definition}) AS nvarchar(100)) AS flag
        FROM (SELECT CAST(@v AS nvarchar(20)) AS ${bracket(computed.updateUIDName)}) v
        ${others}`;
    const result = await pool.request().input('v', sql.NVarChar(20), updateUIDValue).query(queryText);
    const flag = result.recordset[0] ? result.recordset[0].flag : null;
    return flag == null ? null : String(flag);
}

// Finds, for each flag in `flags`, an UpdateUID value that the formula maps to
// it. Tries the flag itself first. Returns { map: {I: 'I', O: 'O', ...},
// tried: ['I -> I', ...] } — flags with no matching value are left out of map.
async function resolveUpdateUIDValues(pool, schemaName, tableName, computed, flags) {
    const map = {};
    const tried = [];
    const results = new Map();
    for (const flag of flags) {
        const order = [flag, ...UPDATEUID_CANDIDATES.filter((c) => c !== flag)];
        for (const candidate of order) {
            if (!results.has(candidate)) {
                let out;
                try {
                    out = await evaluateInOutFlag(pool, schemaName, tableName, computed, candidate);
                } catch (err) {
                    out = { error: err.message };
                }
                results.set(candidate, out);
                tried.push(`UpdateUID '${candidate}' -> ${out && out.error ? `error: ${out.error}` : (out === null ? 'NULL' : `'${out}'`)}`);
            }
            const out = results.get(candidate);
            if (typeof out === 'string' && out.trim() === flag) {
                map[flag] = candidate;
                break;
            }
        }
    }
    return { map, tried };
}

// Same as insertAttendanceRowIfAbsent, for tables where InOutFlag is computed:
// InOutFlag is left out of the INSERT and row.updateUID carries the value the
// formula turns into row.inOutFlag. The duplicate check still compares the
// (computed) InOutFlag, so it dedups exactly like the normal path.
async function insertAttendanceRowIfAbsentComputed(pool, schemaName, tableName, row) {
    if (!isSafeIdentifier(schemaName) || !isSafeIdentifier(tableName)) {
        throw new Error(`Unsafe schema/table identifier: ${schemaName}.${tableName}`);
    }
    const fullTable = `[${schemaName}].[${tableName}]`;
    const queryText = `
        INSERT INTO ${fullTable}
            (empCode, ticketNo, entryDate, entryTime, trfFlag, updateUID, location, errmsg)
        SELECT @empCode, @ticketNo, @entryDate, @entryTime, @trfFlag, @updateUID, @location, @errmsg
        WHERE NOT EXISTS (
            SELECT 1 FROM ${fullTable}
            WHERE empCode   = @empCode
              AND entryDate = @entryDate
              AND entryTime = @entryTime
              AND inOutFlag = @inOutFlag
        )`;
    return await pool.request()
        .input('empCode',   sql.NVarChar(10),  row.empCode)
        .input('ticketNo',  sql.Int,           row.ticketNo)
        .input('entryDate', sql.DateTime,      row.entryDate)
        .input('inOutFlag', sql.NVarChar(10),  row.inOutFlag)
        .input('entryTime', sql.DateTime,      row.entryTime)
        .input('trfFlag',   sql.SmallInt,      row.trfFlag)
        .input('updateUID', sql.NVarChar(20),  row.updateUID)
        .input('location',  sql.NVarChar(50),  row.location)
        .input('errmsg',    sql.NVarChar(255), row.errmsg)
        .query(queryText);
}

function closeQuietly(pool) {
    if (!pool) return;
    pool.close().catch(() => { /* ignore */ });
}

module.exports = {
    EXPECTED_COLUMNS,
    isSafeIdentifier,
    buildConnectionConfig,
    openConnection,
    findTableSchema,
    fetchColumnMetadata,
    validateColumns,
    checkInsertPermission,
    insertAttendanceRowIfAbsent,
    fetchComputedInOutFlag,
    evaluateInOutFlag,
    resolveUpdateUIDValues,
    insertAttendanceRowIfAbsentComputed,
    closeQuietly,
};
