// Shared by the HTTP data sources (Garmin, intervals.icu): turn an API's JSON
// into a compact tool reply. Empty values are dropped, long arrays (time
// series) summarised unless `full`, and the whole reply capped.

import { z } from "zod";

const MAX_CHARS = 60_000;
const MAX_ARRAY = 60;

export function compact(value: unknown, full = false): unknown {
  if (Array.isArray(value)) {
    const items = value.map((v) => compact(v, full)).filter((v) => v !== undefined);
    if (!full && items.length > MAX_ARRAY) {
      return { omitted: `${items.length} items (a time series); ask with full: true to include them`, first: items[0], last: items[items.length - 1] };
    }
    return items.length ? items : undefined;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const c = compact(v, full);
      if (c !== undefined) out[k] = c;
    }
    return Object.keys(out).length ? out : undefined;
  }
  return value === null || value === "" ? undefined : value;
}

export function reply(data: unknown, full = false) {
  let s = JSON.stringify(compact(data, full) ?? null);
  if (s.length > MAX_CHARS) s = s.slice(0, MAX_CHARS) + `\n[cut at ${MAX_CHARS} characters of ${s.length}: narrow the date range or the request]`;
  return { content: [{ type: "text" as const, text: s }] };
}

export const fail = (e: unknown) => ({ content: [{ type: "text" as const, text: String((e as Error)?.message ?? e) }], isError: true });

export const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");
export const readOnly = { readOnlyHint: true, openWorldHint: true };
