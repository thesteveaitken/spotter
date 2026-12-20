# Spotter coach connector

A small MCP server that Claude Desktop starts so the coach chat can read Spotter's database and write plans. It signs in as the `coach` Postgres login (`supabase/coach_role.sql`), whose row-level security decides what is allowed. This script only passes SQL through.

Tools:
- `schema`: the tables and columns the coach can use, plus Spotter's conventions (units, ISO days, warm-ups, `user_id`).
- `sql`: one or more statements, one per item, run in **one transaction** (all or nothing). `dry_run: true` runs them and rolls back. Each item must be a single statement. Transaction control and `SET`/`RESET` are refused, and the session's settings are reset after every call. At most 500 rows per statement.

## Setup (once, on the Mac that runs Claude Desktop)

1. Install the dependencies (pinned exactly in `package.json`):
   ```sh
   cd /Users/steve/Projects/Spotter/coach && npm ci
   ```
2. Download Supabase's CA certificate: Supabase dashboard → Project Settings → Database → **SSL configuration** → Download certificate. Save it in this folder as `prod-ca-2021.crt` (or set `SPOTTER_PG_CA` to its path). The connection is refused if the server's certificate doesn't check out against it.
3. In Claude Desktop: Settings → Developer → **Edit Config**, and add under `mcpServers`:
   ```json
   "spotter": {
     "command": "/opt/homebrew/bin/node",
     "args": ["/Users/steve/Projects/Spotter/coach/spotter-mcp.js"],
     "env": { "SPOTTER_PG_PASSWORD": "the coach password" }
   }
   ```
   Use the full path to `node` (`which node`): Claude Desktop doesn't use your shell's PATH. The password lives only here and in the password manager.
4. Quit and reopen Claude Desktop. "spotter" should appear in the chat's connectors.

Optional settings: `SPOTTER_PG_HOST` (default the Session pooler, `aws-0-ca-central-1.pooler.supabase.com`), `SPOTTER_PG_USER` (default `coach.tfmxdbxgqxahsgxckqpl`), `SPOTTER_PG_PORT` (5432).

## Troubleshooting

Claude Desktop's log for this server: `~/Library/Logs/Claude/mcp-server-spotter.log`. Startup problems (missing password or certificate) are written there.

## Updating

Bump the versions in `package.json`, run `npm install`, and commit `package-lock.json`. Read the changelogs first: nothing updates on its own.
