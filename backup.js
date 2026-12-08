"use strict";

const TEXT_TYPES = new Set([
  "timestamp",
  "timestamptz",
  "date",
  "time",
  "timetz",
  "interval",
  "numeric",
  "money",
  "int8",
]);

function backupEnabled() {
  return String(process.env.ALLOW_DB_BACKUP || "").trim() === "1";
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, "\"\"")}"`;
}

async function listTables(client) {
  const result = await client.query(
    `SELECT table_name
     FROM information_schema.tables
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
     ORDER BY table_name`
  );
  return result.rows.map((row) => row.table_name);
}

async function listColumns(client, table) {
  const result = await client.query(
    `SELECT column_name, udt_name
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1
     ORDER BY ordinal_position`,
    [table]
  );
  return result.rows;
}

function selectList(columns) {
  return columns.map((column) => {
    const name = quoteIdent(column.column_name);
    if (column.udt_name === "bytea") {
      return `CASE WHEN ${name} IS NULL THEN NULL ELSE encode(${name}, 'base64') END AS ${name}`;
    }
    if (TEXT_TYPES.has(column.udt_name) || column.udt_name === "json" || column.udt_name === "jsonb") {
      return `${name}::text AS ${name}`;
    }
    return name;
  }).join(", ");
}

function cellValue(column, value) {
  if (value == null) return null;
  if (column.udt_name === "bytea") return { $bytea_base64: value };
  if (column.udt_name === "json" || column.udt_name === "jsonb") return JSON.parse(value);
  return value;
}

async function readTable(client, table) {
  const columns = await listColumns(client, table);
  const sql = `SELECT ${selectList(columns)} FROM ${quoteIdent(table)}`;
  const result = await client.query(sql);
  const names = columns.map((column) => column.column_name);
  const rows = result.rows.map((row) => {
    const out = {};
    for (const column of columns) out[column.column_name] = cellValue(column, row[column.column_name]);
    return out;
  });
  return { columns: names, rows };
}

async function readSequences(client) {
  const result = await client.query(
    `SELECT sequencename, last_value::text AS last_value
     FROM pg_sequences
     WHERE schemaname = 'public'
     ORDER BY sequencename`
  );
  const sequences = {};
  for (const row of result.rows) sequences[row.sequencename] = row.last_value;
  return sequences;
}

async function withReadOnly(pool, work) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    const value = await work(client);
    await client.query("COMMIT");
    return value;
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch (_) {}
    throw err;
  } finally {
    client.release();
  }
}

async function exportDatabase(pool) {
  return withReadOnly(pool, async (client) => {
    const tables = {};
    const counts = {};
    for (const table of await listTables(client)) {
      const dumped = await readTable(client, table);
      tables[table] = dumped;
      counts[table] = dumped.rows.length;
    }
    return {
      exported_at: new Date().toISOString(),
      counts,
      sequences: await readSequences(client),
      tables,
    };
  });
}

async function exportCounts(pool) {
  return withReadOnly(pool, async (client) => {
    const counts = {};
    for (const table of await listTables(client)) {
      const result = await client.query(`SELECT count(*)::text AS n FROM ${quoteIdent(table)}`);
      counts[table] = Number(result.rows[0].n);
    }
    return { exported_at: new Date().toISOString(), counts };
  });
}

function backupFilename(exportedAt) {
  return `roofing-crm-backup-${String(exportedAt).replace(/[:.]/g, "-")}.json`;
}

module.exports = {
  backupEnabled,
  exportDatabase,
  exportCounts,
  backupFilename,
};
