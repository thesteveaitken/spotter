// A Postgres data source for the coach: registers `<name>_schema` and
// `<name>_sql` tools that run as a scoped "coach" login through a Supabase
// Session pooler. The login's row-level security decides what is allowed;
// this module only passes SQL through, safely:
//   - one statement per item (pg's extended protocol makes Postgres refuse more),
//   - all items in one transaction (all or nothing); dry_run rolls back,
//   - no transaction control or SET/RESET (they would break the above),
//   - a fresh connection per call, closed afterwards, so no setting carries over,
//   - at most MAX_ROWS rows per statement.

import pg from "pg";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { SUPABASE_ROOT_CA } from "./supabase_ca.ts";

const MAX_ROWS = 500;
const CONTROL = /^\s*(begin|commit|end|rollback|abort|start\s+transaction|savepoint|release|prepare\s+transaction|set|reset|discard|listen|unlisten)\b/i;
const LEADING_COMMENTS = /^(\s*(--[^\n]*\n|\/\*[\s\S]*?\*\/))*/;

export interface PostgresSource {
  name: string;          // tool prefix, e.g. "spotter"
  label: string;         // e.g. "Spotter (training plan and workout log)"
  host: string;          // Session pooler host
  user: string;          // coach.<project ref>
  password: string;
  writable: boolean;     // false: every transaction is read only
  conventions: string;   // shown by <name>_schema
  port?: number;         // default 5432
  insecureForTests?: boolean; // no TLS: only for local tests against a throwaway database
}

const text = (s: string) => ({ content: [{ type: "text" as const, text: s }] });
const fail = (s: string) => ({ content: [{ type: "text" as const, text: s }], isError: true });

export async function connect(src: PostgresSource) {
  const client = new pg.Client({
    host: src.host, port: src.port ?? 5432, database: "postgres",
    user: src.user, password: src.password,
    ssl: src.insecureForTests ? false : { ca: SUPABASE_ROOT_CA, rejectUnauthorized: true },
    connectionTimeoutMillis: 15_000,
    application_name: "coach-connector",
  });
  await client.connect();
  return client;
}

export function registerPostgres(server: McpServer, src: PostgresSource) {
  server.registerTool(
    `${src.name}_schema`,
    {
      title: `${src.label}: schema`,
      description: `List ${src.label}'s tables and columns the coach can use, and their conventions. Call this before writing SQL for ${src.name}_sql.`,
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () => {
      if (!src.password) return fail(`${src.label} isn't configured (no password secret).`);
      let client;
      try {
        client = await connect(src);
        const { rows } = await client.query(
          `select table_name, column_name, data_type, is_nullable, column_default
             from information_schema.columns
            where table_schema = 'public'   -- lists only what this login may use
            order by table_name, ordinal_position`);
        const byTable: Record<string, string[]> = {};
        for (const r of rows) {
          const def = r.column_default ? ` default ${r.column_default}` : "";
          (byTable[r.table_name] ||= []).push(`  ${r.column_name} ${r.data_type}${r.is_nullable === "NO" ? " not null" : ""}${def}`);
        }
        const tables = Object.entries(byTable).map(([t, cols]) => `${t}\n${cols.join("\n")}`).join("\n\n");
        return text(`${tables}\n\n${src.conventions}`);
      } catch (e) {
        return fail(`Could not read ${src.label}'s schema: ${(e as Error).message}`);
      } finally {
        await client?.end().catch(() => {});
      }
    });

  const inputSchema = src.writable
    ? z.object({
        statements: z.array(z.string().min(1)).min(1).max(50).describe("SQL statements, one per item, run in order"),
        dry_run: z.boolean().optional().describe("run, report, then roll back (default false)"),
      })
    : z.object({
        statements: z.array(z.string().min(1)).min(1).max(50).describe("SQL statements (reads), one per item"),
      });

  server.registerTool(
    `${src.name}_sql`,
    {
      title: `${src.label}: SQL`,
      description:
        `Run SQL on ${src.label} as the coach, in a single transaction` +
        (src.writable
          ? ": if any statement fails, none take effect. Use dry_run: true to preview a change (it runs, then rolls back). "
          : " (read only). ") +
        `Each array item must be exactly one statement. Results are capped at ${MAX_ROWS} rows per statement. ` +
        "Row-level security decides what is allowed, so a refused action returns an error or 0 rows.",
      inputSchema,
      annotations: src.writable ? { destructiveHint: false } : { readOnlyHint: true },
    },
    async (args: { statements: string[]; dry_run?: boolean }) => {
      if (!src.password) return fail(`${src.label} isn't configured (no password secret).`);
      const statements = args.statements;
      const dryRun = src.writable ? !!args.dry_run : true; // read-only sources always roll back
      const control = statements.findIndex((s) => CONTROL.test(s.replace(LEADING_COMMENTS, "")));
      if (control >= 0) {
        return fail(`Statement ${control + 1} was refused: transaction control and SET/RESET aren't allowed. Each call is already one transaction${src.writable ? " (use dry_run to preview)" : ""}.`);
      }
      let client;
      try {
        client = await connect(src);
      } catch (e) {
        return fail(`Could not connect to ${src.label}: ${(e as Error).message}`);
      }
      const results: unknown[] = [];
      try {
        await client.query(src.writable ? "begin" : "begin read only");
        for (let i = 0; i < statements.length; i++) {
          let r;
          try {
            r = await client.query({ text: statements[i], queryMode: "extended" } as pg.QueryConfig);
          } catch (e) {
            await client.query("rollback").catch(() => {});
            const err = e as Error & { hint?: string };
            const earlier = results.length && src.writable ? "\n\nNothing was saved. Earlier statements in this call were rolled back." : "";
            return fail(`Statement ${i + 1} failed: ${err.message}${err.hint ? `\nHint: ${err.hint}` : ""}${earlier}`);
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
        await client.query(dryRun ? "rollback" : "commit");
        const note = !src.writable ? "Done (read only)." : dryRun ? "Dry run: everything was rolled back, nothing was saved." : "Committed.";
        return text(`${note}\n${JSON.stringify(results)}`);
      } catch (e) {
        await client.query("rollback").catch(() => {});
        return fail(`Transaction failed, nothing was saved: ${(e as Error).message}`);
      } finally {
        await client.end().catch(() => {});
      }
    });
}
