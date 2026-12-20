#!/usr/bin/env node
// Spotter coach connector: an MCP server that Claude Desktop starts, so the
// coach chat can read Spotter's database and write plans. It connects as the
// "coach" Postgres login, whose RLS policies (supabase/coach_role.sql) decide
// what is allowed; this file only passes SQL through, one statement at a time.
//
// Tools:
//   schema  tables and columns the coach can use, plus Spotter's conventions
//   sql     one or more statements in a single transaction (all or nothing);
//           dry_run: true runs them and rolls back, to preview a change
//
// Settings (environment, from Claude Desktop's config):
//   SPOTTER_PG_PASSWORD  the coach password (required)
//   SPOTTER_PG_HOST      pooler host (default: the Session pooler below)
//   SPOTTER_PG_USER      default coach.tfmxdbxgqxahsgxckqpl
//   SPOTTER_PG_CA        Supabase's CA certificate (default: prod-ca-2021.crt
//                        next to this file); the server's certificate is checked

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import pg from "pg";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const MAX_ROWS = 500; // per statement, so one careless select can't flood the chat

const env = process.env;
// Logs go to stderr: stdout is the MCP channel.
const log = (...a) => console.error("[spotter-mcp]", ...a);

if (!env.SPOTTER_PG_PASSWORD) {
  log("SPOTTER_PG_PASSWORD is not set.");
  process.exit(1);
}
const caPath = env.SPOTTER_PG_CA || join(HERE, "prod-ca-2021.crt");
let ca;
try {
  ca = readFileSync(caPath, "utf8");
} catch {
  log(`Supabase's CA certificate was not found at ${caPath}. Download it from the dashboard (Database settings, SSL configuration).`);
  process.exit(1);
}

const pool = new pg.Pool({
  host: env.SPOTTER_PG_HOST || "aws-0-ca-central-1.pooler.supabase.com",
  port: Number(env.SPOTTER_PG_PORT || 5432),
  database: "postgres",
  user: env.SPOTTER_PG_USER || "coach.tfmxdbxgqxahsgxckqpl",
  password: env.SPOTTER_PG_PASSWORD,
  ssl: env.SPOTTER_PG_SSL === "off" ? false : { ca, rejectUnauthorized: true }, // "off" is for local tests only
  max: 2,                      // the coach login allows 3
  idleTimeoutMillis: 60_000,   // don't hold connections between chats
  connectionTimeoutMillis: 15_000,
  application_name: "spotter-coach-mcp",
});
pool.on("error", (e) => log("idle connection error:", e.message));

const CONVENTIONS = `Spotter conventions:
- Units: weights in pounds (weight_lbs is per dumbbell for dumbbell work; null = bodyweight); times in seconds.
- exercises.measure 'time': planned rep_min/rep_max are seconds and sets log duration_seconds; 'reps': sets log reps.
- planned_sessions.day_of_week is ISO (1 = Mon ... 7 = Sun); null = floating/optional.
- sessions.performed_on is the athlete's local date. shoulder_pain (0-10) and session_rpe (1-10) null = workout not finished.
- sets.is_warmup = true rows are warm-ups (excluded from progression). planned_exercises.warmups = [{pct, reps, rest}], pct of the day's working weight.
- Standard exercises have user_id null (read only); you may add exercises with the athlete's user_id.
- Inserts must set user_id explicitly: (select user_id from public.coach_links) when one athlete is linked.
- One active block per user: set the old block's is_active = false before adding a new active one. Blocks and planned sessions can't be deleted; planned exercises can be deleted only if no sets were logged against them.
- sessions and sets are read only.`;

// The tool manages the transaction itself; letting these through would break
// all-or-nothing and dry runs, or change the pooled connection's settings
// (e.g. switch off the 30 s statement timeout) for later calls.
const CONTROL = /^\s*(begin|commit|end|rollback|abort|start\s+transaction|savepoint|release|prepare\s+transaction|set|reset|discard|listen|unlisten)\b/i;

const text = (s) => ({ content: [{ type: "text", text: s }] });
const fail = (s) => ({ content: [{ type: "text", text: s }], isError: true });

const server = new McpServer({ name: "spotter", version: "1.0.0" });

server.registerTool(
  "schema",
  {
    title: "Spotter schema",
    description: "List Spotter's tables and columns (type, nullable, default) and the app's conventions. Call this before writing SQL.",
    annotations: { readOnlyHint: true },
  },
  async () => {
    try {
      const { rows } = await pool.query(
        `select c.table_name, c.column_name, c.data_type, c.is_nullable, c.column_default
           from information_schema.columns c
          where c.table_schema = 'public'   -- information_schema lists only what the coach may use
          order by c.table_name, c.ordinal_position`);
      const byTable = {};
      for (const r of rows) {
        const def = r.column_default ? ` default ${r.column_default}` : "";
        (byTable[r.table_name] ||= []).push(`  ${r.column_name} ${r.data_type}${r.is_nullable === "NO" ? " not null" : ""}${def}`);
      }
      const tables = Object.entries(byTable).map(([t, cols]) => `${t}\n${cols.join("\n")}`).join("\n\n");
      return text(`${tables}\n\n${CONVENTIONS}`);
    } catch (e) {
      return fail(`Could not read the schema: ${e.message}`);
    }
  });

server.registerTool(
  "sql",
  {
    title: "Run SQL on Spotter",
    description:
      "Run one or more SQL statements against Spotter's database as the coach, in a single transaction: " +
      "if any statement fails, none take effect. Each array item must be exactly one statement. " +
      `Results are capped at ${MAX_ROWS} rows per statement. Use dry_run: true to preview a change (it runs, then rolls back). ` +
      "Permissions are enforced by the database (row-level security), so a refused write returns an error or 0 rows.",
    inputSchema: {
      statements: z.array(z.string().min(1)).min(1).max(50).describe("SQL statements, one per item, run in order"),
      dry_run: z.boolean().optional().describe("run, report, then roll back (default false)"),
    },
  },
  async ({ statements, dry_run = false }) => {
    const control = statements.findIndex((s) => CONTROL.test(s.replace(/^(\s*(--[^\n]*\n|\/\*[\s\S]*?\*\/))*/, "")));
    if (control >= 0) {
      return fail(`Statement ${control + 1} was refused: transaction control and SET/RESET aren't allowed. Each call is already one transaction (use dry_run to preview).`);
    }
    let client;
    try {
      client = await pool.connect();
    } catch (e) {
      return fail(`Could not connect to Spotter's database: ${e.message}`);
    }
    const results = [];
    try {
      await client.query("begin");
      for (let i = 0; i < statements.length; i++) {
        let r;
        try {
          // extended mode: Postgres itself refuses more than one statement per item
          r = await client.query({ text: statements[i], queryMode: "extended" });
        } catch (e) {
          await client.query("rollback").catch(() => {});
          const done = results.length ? `\n\nNothing was saved. Earlier statements in this call were rolled back.` : "";
          return fail(`Statement ${i + 1} failed: ${e.message}${e.hint ? `\nHint: ${e.hint}` : ""}${done}`);
        }
        const rows = r.rows || [];
        results.push({
          statement: i + 1,
          command: r.command,
          rowCount: r.rowCount,
          ...(rows.length ? { rows: rows.slice(0, MAX_ROWS) } : {}),
          ...(rows.length > MAX_ROWS ? { truncated: `showing ${MAX_ROWS} of ${rows.length} rows` } : {}),
        });
      }
      await client.query(dry_run ? "rollback" : "commit");
      const note = dry_run ? "Dry run: everything was rolled back, nothing was saved." : "Committed.";
      return text(`${note}\n${JSON.stringify(results)}`);
    } catch (e) {
      await client.query("rollback").catch(() => {});
      return fail(`Transaction failed, nothing was saved: ${e.message}`);
    } finally {
      // Back to the coach login's own settings (e.g. after set_config), so
      // nothing carries over to the next call; drop the connection if that fails.
      const broken = await client.query("reset all").then(() => false, () => true);
      client.release(broken);
    }
  });

const shutdown = async () => { await pool.end().catch(() => {}); process.exit(0); };
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.stdin.on("close", shutdown);

await server.connect(new StdioServerTransport());
log("ready");
