"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { randomInt } = require("node:crypto");
const path = require("node:path");
const { Client } = require("pg");

(async () => {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for backup tests.");
  const port = randomInt(41000, 59000);
  const base = `http://127.0.0.1:${port}`;
  const username = "backup-admin";
  const password = "backup-test-password-2026";
  const sessionSecret = "backup-test-session-secret-at-least-32";
  const child = spawn(process.execPath, ["server.js"], {
    cwd: path.resolve(__dirname, ".."),
    env: {
      ...process.env,
      NODE_ENV: "production",
      PORT: String(port),
      DATABASE_URL: process.env.DATABASE_URL,
      ADMIN_USERNAME: username,
      ADMIN_PASSWORD: password,
      SESSION_SECRET: sessionSecret,
      OPENAI_API_KEY: "",
      RESET_DEMO_DATA: "",
      ALLOW_DEMO_RESEED: "",
      PADDLE_ENABLED: "",
      ALLOW_DB_BACKUP: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout.on("data", (chunk) => { logs += chunk.toString(); });
  child.stderr.on("data", (chunk) => { logs += chunk.toString(); });

  async function waitReady() {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error("Server exited.\n" + logs);
      try {
        const response = await fetch(base + "/", { headers: { "x-forwarded-proto": "https" } });
        if (response.status === 200) return;
      } catch (_) {}
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error("Backup test server did not start.\n" + logs);
  }

  const db = new Client({ connectionString: process.env.DATABASE_URL });
  try {
    await waitReady();
    const locked = await fetch(base + "/admin/backup.json", {
      redirect: "manual",
      headers: { "x-forwarded-proto": "https" },
    });
    assert.equal(locked.status, 302, "Backup requires admin login when the flag is on.");
    assert.match(locked.headers.get("location") || "", /\/admin\/login/);
    const countsLocked = await fetch(base + "/admin/backup-counts", {
      redirect: "manual",
      headers: { "x-forwarded-proto": "https" },
    });
    assert.equal(countsLocked.status, 302);

    await db.connect();
    const photo = Buffer.from([0x00, 0xff, 0x0a, 0x89, 0x50, 0x4e, 0x47, 0x0d]);
    const lead = await db.query(
      `INSERT INTO leads (
         full_name, phone, email, street, city, state, zip, property_type, roof_type,
         service_needed, issue_description, urgency, preferred_contact, status, created_at
       ) VALUES (
         'Backup Photo', '(555) 010-0142', 'backup.photo@example.com', '1 Backup Lane', 'Denver', 'CO', '80202',
         'Residential', 'Asphalt shingle', 'Roof repair', 'FICTIONAL backup row.', 'This week', 'Phone', 'New', $1
       ) RETURNING id`,
      ["2026-12-08T18:04:05.123Z"]
    );
    const leadId = lead.rows[0].id;
    await db.query(
      `INSERT INTO lead_photos (lead_id, filename, mime_type, data, size_bytes, created_at)
       VALUES ($1, 'roof.bin', 'application/octet-stream', $2, $3, $4)`,
      [leadId, photo, photo.length, "2026-12-08T18:04:05.123Z"]
    );
    await db.query(
      `INSERT INTO sessions (sid, sess, expire) VALUES ($1, $2::json, $3::timestamp)`,
      ["backup-test-sid", JSON.stringify({ ok: true, n: 1 }), "2026-12-08 18:04:05.123456"]
    );
    const expireText = (await db.query("SELECT expire::text AS t FROM sessions WHERE sid = 'backup-test-sid'")).rows[0].t;

    const login = await fetch(base + "/admin/login", {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-proto": "https" },
      body: new URLSearchParams({ username, password }).toString(),
    });
    const cookie = (login.headers.get("set-cookie") || "").split(";")[0];
    const response = await fetch(base + "/admin/backup.json", {
      headers: { cookie, "x-forwarded-proto": "https" },
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") || "", /application\/json/);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.match(response.headers.get("content-disposition") || "", /attachment;\s*filename="roofing-crm-backup-/);
    const payload = await response.json();
    assert.equal(typeof payload.exported_at, "string");
    const expectedTables = (await db.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name"
    )).rows.map((row) => row.table_name);
    assert.deepEqual(Object.keys(payload.tables).sort(), expectedTables);
    for (const table of expectedTables) {
      const count = Number((await db.query(`SELECT count(*)::text AS n FROM ${table === table ? '"' + table.replace(/"/g, '""') + '"' : table}`)).rows[0].n);
      assert.equal(payload.counts[table], count, table);
      assert.equal(payload.tables[table].rows.length, count, table);
      assert.ok(Array.isArray(payload.tables[table].columns), table);
    }
    const photos = payload.tables.lead_photos.rows.filter((row) => row.filename === "roof.bin");
    assert.equal(photos.length, 1);
    assert.equal(photos[0].data.$bytea_base64 != null, true);
    assert.deepEqual(Buffer.from(photos[0].data.$bytea_base64, "base64"), photo);
    const session = payload.tables.sessions.rows.find((row) => row.sid === "backup-test-sid");
    assert.deepEqual(session.sess, { ok: true, n: 1 });
    assert.equal(session.expire, expireText);
    assert.equal(typeof payload.sequences.leads_id_seq, "string");
    const body = JSON.stringify(payload);
    assert.equal(body.includes(sessionSecret), false);
    assert.equal(body.includes(password), false);

    const countsResponse = await fetch(base + "/admin/backup-counts", {
      headers: { cookie, "x-forwarded-proto": "https" },
    });
    assert.equal(countsResponse.status, 200);
    assert.equal(countsResponse.headers.get("cache-control"), "no-store");
    const countsPayload = await countsResponse.json();
    assert.deepEqual(countsPayload.counts, payload.counts);
    assert.equal(JSON.stringify(countsPayload).includes(sessionSecret), false);

    console.log("Backup tests passed: login, full JSON export, counts, and bytea round trip.");
  } finally {
    try { await db.end(); } catch (_) {}
    child.kill("SIGTERM");
    await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once("exit", resolve);
      setTimeout(resolve, 2000).unref();
    });
  }
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
