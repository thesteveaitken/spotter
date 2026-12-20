# Coach connectors

Two small MCP servers for the coach chat in Claude Desktop, sharing this folder's pinned dependencies (`npm ci` once).

## Spotter (`spotter-mcp.js`)

A small MCP server that Claude Desktop starts so the coach chat can read Spotter's database and write plans. It signs in as the `coach` Postgres login (`supabase/coach_role.sql`), whose row-level security decides what is allowed. This script only passes SQL through.

Tools:
- `schema`: the tables and columns the coach can use, plus Spotter's conventions (units, ISO days, warm-ups, `user_id`).
- `sql`: one or more statements, one per item, run in **one transaction** (all or nothing). `dry_run: true` runs them and rolls back. Each item must be a single statement. Transaction control and `SET`/`RESET` are refused, and the session's settings are reset after every call. At most 500 rows per statement.

### Setup (once, on the Mac that runs Claude Desktop)

1. Install the dependencies (pinned exactly in `package.json`):
   ```sh
   cd /Users/steve/Projects/Spotter/coach && npm ci
   ```
2. Download Supabase's CA certificate: Supabase dashboard → **Database** (left bar) → Settings → **SSL Configuration** → Download certificate (or https://supabase.com/dashboard/project/tfmxdbxgqxahsgxckqpl/database/settings). Save it in this folder as `prod-ca-2021.crt` (or set `SPOTTER_PG_CA` to its path). The connection is refused if the server's certificate doesn't check out against it.
3. In Claude Desktop: Settings → **Desktop app** → Extensions → Local MCP servers → **Edit config**. Quit Claude Desktop (⌘Q) before editing so it doesn't overwrite the file, then add under `mcpServers` (the file also holds the app's own preferences; keep them):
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

### Troubleshooting

Claude Desktop's log for this server: `~/Library/Logs/Claude/mcp-server-spotter.log`. Startup problems (missing password or certificate) are written there.

## Garmin (`garmin-mcp.js`)

Reads Steve's Garmin data through Garmin's official Personal API (read only; endpoints and auth follow Garmin's own client, https://github.com/garmin/connect-personal-api-python). The API key is swapped for a 24-hour bearer token, kept in memory only. Tools:
- `activities`: activities between two dates (e.g. rides), with Garmin's summaries.
- `activity`: one activity's details.
- `recovery`: daily summaries, sleep, HRV and Body Battery for up to 31 days.
- `get`: any other Personal API read endpoint (paths listed in the tool's description); only Garmin's host, never the token endpoint.

Replies are compacted (empty values dropped, time series over 60 points replaced by a note unless `full: true`, 60,000 characters max).

### Setup

1. Create a Personal API key on Garmin Connect web: https://connect.garmin.com/app/settings/personalApiToken (30 days to 1 year; Garmin emails about a week before expiry).
2. Copy the key, then save it to Garmin's default key file, readable only by you (the key goes from the clipboard to the file, not into shell history):
   ```sh
   mkdir -p ~/.config/garmin && install -m 600 /dev/null ~/.config/garmin/connect-personal-api-key && pbpaste > ~/.config/garmin/connect-personal-api-key
   ```
3. Add to Claude Desktop's config under `mcpServers` (no secrets here):
   ```json
   "garmin": {
     "command": "/opt/homebrew/bin/node",
     "args": ["/Users/steve/Projects/Spotter/coach/garmin-mcp.js"]
   }
   ```
4. Quit and reopen Claude Desktop. Log: `~/Library/Logs/Claude/mcp-server-garmin.log`.

When the key expires: make a new one and repeat step 2.

## Updating

Bump the versions in `package.json`, run `npm install`, and commit `package-lock.json`. Read the changelogs first: nothing updates on its own.
