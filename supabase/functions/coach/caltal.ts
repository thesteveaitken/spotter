// CalTal food logging for the coach: a few fixed tools that write to CalTal's
// food log as its scoped "coach" login (caltal/supabase/coach_role.sql decides
// what is allowed). caltal_sql stays read only, so these are the only way to
// write. Amounts for a saved food are worked out here from the stored food
// (per serving x quantity, rounded as the app does), never by the model.
//
// Days and times are the athlete's local ones, in TIME_ZONE (the server runs in UTC).

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { connect, type PostgresSource } from "./postgres.ts";
import { day, fail, reply } from "./reply.ts";

export const TIME_ZONE = "America/New_York";

type Row = Record<string, unknown>;
interface Db { query(sql: string, params?: unknown[]): Promise<{ rows: Row[] }> }

// The seven amounts, with the app's own sanity limits (AMOUNT_LIMITS in caltal/js/today.js).
const LIMITS = { calories: 20000, protein: 2000, carbs: 2000, fat: 2000, fluid_ml: 10000, alcohol: 50, creatine_g: 100 };
type Nutrient = keyof typeof LIMITS;
const NUTRIENTS = Object.keys(LIMITS) as Nutrient[];
type Amounts = Partial<Record<Nutrient, number>>;

const FOOD_COLS = `f.id, f.name, ${NUTRIENTS.map((k) => `f.${k}::float8 as ${k}`).join(", ")}, f.notes`;
const ENTRY_COLS = `id, date::text as date, to_char(eaten_at at time zone '${TIME_ZONE}', 'HH24:MI') as time, food_id, food_name, ` +
  `quantity::float8 as quantity, ${NUTRIENTS.map((k) => `${k}::float8 as ${k}`).join(", ")}`;

const round2 = (v: number) => Math.round(v * 100) / 100;
// A serving's amounts x quantity, rounded like the app's scaledMacros().
function scale(from: Row, factor: number): Record<Nutrient, number> {
  const out = {} as Record<Nutrient, number>;
  for (const k of NUTRIENTS) {
    const v = Number(from[k] ?? 0) * factor;
    out[k] = k === "fluid_ml" ? Math.round(v) : Math.round(v * 10) / 10;
  }
  return out;
}

// ---------- Input fields ----------
const amount = (k: Nutrient, what: string) => z.number().min(0).max(LIMITS[k]).describe(what);
const macros = {
  calories: amount("calories", "kcal"),
  protein: amount("protein", "g"),
  carbs: amount("carbs", "g"),
  fat: amount("fat", "g"),
};
const extras = {
  fluid_ml: amount("fluid_ml", "ml of fluid; 0 for alcoholic drinks").optional(),
  alcohol: amount("alcohol", "standard drinks (1 = 14 g of pure alcohol)").optional(),
  creatine_g: amount("creatine_g", "g of creatine").optional(),
};
const optionalMacros = {
  calories: macros.calories.optional(), protein: macros.protein.optional(),
  carbs: macros.carbs.optional(), fat: macros.fat.optional(),
};
const name = z.string().trim().min(1).max(200);
const notes = z.string().trim().max(1000);
const quantity = z.number().positive().max(100);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "HH:MM, 24-hour");
const when = {
  date: day.optional().describe("the day it was eaten, local; default today"),
  time: time.optional().describe("when it was eaten, local 24-hour HH:MM; default now for today, and no time for a past day"),
};

// ---------- Helpers ----------
// The athlete: the one user linked to this login.
async function athlete(db: Db): Promise<string> {
  const { rows } = await db.query("select user_id from public.coach_links");
  if (rows.length !== 1) throw new Error(`Expected one linked CalTal user, found ${rows.length}.`);
  return rows[0].user_id as string;
}

// The local date and time now, unless given. Future days are refused.
async function whenEaten(db: Db, date?: string, at?: string): Promise<{ date: string; time: string | null }> {
  const { rows: [now] } = await db.query(
    `select to_char(now() at time zone $1, 'YYYY-MM-DD') as date, to_char(now() at time zone $1, 'HH24:MI') as time`, [TIME_ZONE]);
  const d = date ?? now.date as string;
  if (d > (now.date as string)) throw new Error(`${d} is in the future (today is ${now.date}).`);
  return { date: d, time: at ?? (d === now.date ? now.time as string : null) };
}

async function insertEntry(db: Db, userId: string, foodId: string | null, foodName: string, qty: number, amounts: Amounts, at: { date: string; time: string | null }) {
  const { rows } = await db.query(
    `insert into public.log_entries (user_id, date, food_id, food_name, quantity, eaten_at, ${NUTRIENTS.join(", ")})
     values ($1, $2::date, $3, $4, $5, ($2::date + $6::time) at time zone '${TIME_ZONE}', ${NUTRIENTS.map((_, i) => `$${i + 7}`).join(", ")})
     returning ${ENTRY_COLS}`,
    [userId, at.date, foodId, foodName, qty, at.time, ...NUTRIENTS.map((k) => amounts[k] ?? 0)]);
  return rows[0];
}

// "set a = $1, ..." for the given values.
function assignments(values: Row, params: unknown[]) {
  return Object.entries(values).map(([k, v]) => `${k} = $${params.push(v)}`);
}

export function registerCaltalFoods(server: McpServer, src: PostgresSource) {
  // Run one tool's work in a transaction: it all saves or none does.
  async function run(readOnly: boolean, work: (db: Db, userId: string) => Promise<unknown>) {
    if (!src.password) return fail("CalTal isn't configured (no password secret).");
    let client;
    try {
      client = await connect(src);
    } catch (e) {
      return fail(`Could not connect to CalTal: ${(e as Error).message}`);
    }
    let committing = false;
    try {
      const db = client as unknown as Db;
      // Said outright: the login's own default is read only.
      await db.query(readOnly ? "begin read only" : "begin read write");
      const result = await work(db, await athlete(db));
      committing = true;
      await db.query("commit");
      return reply(result);
    } catch (e) {
      await client.query("rollback").catch(() => {});
      const msg = (e as Error).message;
      return fail(committing && !readOnly
        ? `The connection failed while saving, so it may or may not have been saved: ${msg}. Check the log before trying again.`
        : readOnly ? msg : `Nothing was saved: ${msg}`);
    } finally {
      await client.end().catch(() => {});
    }
  }

  const reads = { readOnlyHint: true, openWorldHint: false };
  const adds = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
  const changes = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

  server.registerTool("caltal_find_foods", {
    title: "CalTal: find foods",
    description: "Search the athlete's saved foods and the standard ones by name and notes (every word must match, so use few, singular words). " +
      "Amounts are per serving, and the serving is described in the name (\"1 large egg\"). Best matches first: name matches, then recently logged, then favourites. " +
      "Leave query out for the most recently logged foods. Use it before logging, to find a food's id or see whether it is already saved.",
    inputSchema: z.object({ query: z.string().trim().max(200).optional(), limit: z.number().int().min(1).max(50).optional().describe("default 15") }),
    annotations: reads,
  }, ({ query = "", limit = 15 }) => run(true, async (db, userId) => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const { rows } = await db.query(
      `select ${FOOD_COLS}, f.owner_id is null as standard,
              exists (select 1 from public.favourites v where v.food_id = f.id and v.user_id = $1) as favourite,
              l.last_logged::text as last_logged
         from public.foods f
         left join lateral (select max(e.date) as last_logged from public.log_entries e where e.food_id = f.id and e.user_id = $1) l on true
        where not exists (select 1 from unnest($2::text[]) w
                           where strpos(lower(f.name || ' ' || coalesce(f.notes, '')), w) = 0)
        order by (select count(*) from unnest($2::text[]) w where strpos(lower(f.name), w) > 0) desc,
                 l.last_logged desc nulls last, favourite desc, f.name
        limit $3`, [userId, words, limit]);
    return rows.length ? { foods: rows } : { message: "No saved food matches. Try fewer words." };
  }));

  server.registerTool("caltal_log_food", {
    title: "CalTal: log a saved food",
    description: "Log a food that is already saved in CalTal, by its id from caltal_find_foods. Amounts come from the saved food x quantity. " +
      "Saves at once: call it when the athlete asked to log and the food and amount are clear; otherwise ask first. Then tell them what was logged, with calories and macros.",
    inputSchema: z.object({
      food_id: z.uuid(),
      quantity: quantity.optional().describe("servings, as the food's name describes one; default 1"),
      ...when,
    }),
    annotations: adds,
  }, ({ food_id, quantity: qty = 1, date, time: at }) => run(false, async (db, userId) => {
    const { rows: [food] } = await db.query(`select ${FOOD_COLS} from public.foods f where f.id = $1`, [food_id]);
    if (!food) throw new Error("No saved food has that id. Look it up with caltal_find_foods.");
    return { logged: await insertEntry(db, userId, food.id as string, food.name as string, qty, scale(food, qty), await whenEaten(db, date, at)) };
  }));

  server.registerTool("caltal_log_one_off", {
    title: "CalTal: log a one-off food",
    description: "Log something eaten once, without saving it as a food. Amounts are totals for everything eaten; put the portion in the name (\"Chicken burrito, large\"). " +
      "Saves at once: call it when the athlete asked to log and the food and portion are clear enough to estimate well; otherwise ask first. " +
      "If they only asked for an estimate, give it and offer to log. Then tell them what was logged, with calories and macros.",
    inputSchema: z.object({ name, ...macros, ...extras, ...when }),
    annotations: adds,
  }, ({ name: foodName, date, time: at, ...amounts }) => run(false, async (db, userId) => {
    const rounded = Object.fromEntries(Object.entries(amounts).map(([k, v]) => [k, round2(v as number)])) as Amounts;
    return { logged: await insertEntry(db, userId, null, foodName, 1, rounded, await whenEaten(db, date, at)) };
  }));

  server.registerTool("caltal_add_food", {
    title: "CalTal: add a tracked food",
    description: "Save a new food to the athlete's own list and, unless log is false, log it. Amounts are for ONE serving, and the name must describe that serving " +
      "(\"1 cup cooked rice\", \"6oz steak\"). Use it when they want to track the food again; for something eaten once use caltal_log_one_off. " +
      "If they already have a food with that name, nothing is saved or logged and that food is returned. " +
      "Notes are optional, for useful details (ingredients, brand, how it's made); don't say in them that the values are estimates. " +
      "Then tell the athlete what was saved and logged, with calories and macros.",
    inputSchema: z.object({
      name, ...macros, ...extras,
      notes: notes.optional(),
      favourite: z.boolean().optional().describe("add to favourites; only if asked"),
      log: z.boolean().optional().describe("also log it now; default true"),
      quantity: quantity.optional().describe("servings to log; default 1"),
      ...when,
    }),
    annotations: adds,
  }, ({ name: foodName, notes: foodNotes, favourite, log = true, quantity: qty = 1, date, time: at, ...amounts }) => run(false, async (db, userId) => {
    const { rows: [existing] } = await db.query(
      `select ${FOOD_COLS} from public.foods f where f.owner_id = $1 and lower(f.name) = lower($2)`, [userId, foodName]);
    if (existing) {
      return { message: "Nothing was saved or logged: a food with this name already exists. Log it with caltal_log_food, change it with caltal_edit_food, or use another name.", existing };
    }
    const { rows: [food] } = await db.query(
      `insert into public.foods as f (owner_id, name, notes, ${NUTRIENTS.join(", ")})
       values ($1, $2, $3, ${NUTRIENTS.map((_, i) => `$${i + 4}`).join(", ")}) returning ${FOOD_COLS}`,
      [userId, foodName, foodNotes || null, ...NUTRIENTS.map((k) => round2((amounts as Amounts)[k] ?? 0))]);
    if (favourite) await db.query("insert into public.favourites (user_id, food_id) values ($1, $2)", [userId, food.id]);
    if (!log) return { saved: food };
    return { saved: food, logged: await insertEntry(db, userId, food.id as string, foodName, qty, scale(food, qty), await whenEaten(db, date, at)) };
  }));

  server.registerTool("caltal_edit_entry", {
    title: "CalTal: correct a log entry",
    description: "Correct one log entry (its id is in the reply that logged it, or in log_entries through caltal_sql). Give only what changes. " +
      "A new quantity rescales the entry's amounts; any amount given is the entry's new total and wins over that. The saved food isn't changed.",
    inputSchema: z.object({
      entry_id: z.uuid(),
      quantity: quantity.optional(),
      name: name.optional().describe("one-offs only"),
      ...optionalMacros, ...extras,
      date: day.optional().describe("move it to this local day (its time of day is kept)"),
      time: time.optional().describe("local 24-hour HH:MM"),
    }),
    annotations: changes,
  }, ({ entry_id, quantity: qty, name: newName, date, time: at, ...amounts }) => run(false, async (db, userId) => {
    const { rows: [before] } = await db.query(
      `select ${ENTRY_COLS} from public.log_entries where id = $1 and user_id = $2 for update`, [entry_id, userId]);
    if (!before) throw new Error("No log entry has that id.");
    if (newName && before.food_id) throw new Error("Only a one-off can be renamed; this entry is of a saved food.");
    const values: Row = {};
    if (qty !== undefined) Object.assign(values, { quantity: qty }, scale(before, qty / Number(before.quantity)));
    for (const k of NUTRIENTS) {
      const v = (amounts as Amounts)[k];
      if (v !== undefined) values[k] = round2(v);
    }
    if (newName) values.food_name = newName;
    const params: unknown[] = [entry_id, userId];
    const set = assignments(values, params);
    if (date || at) {
      const d = date ? (await whenEaten(db, date)).date : before.date;
      const i = params.push(d, at ?? before.time ?? null);
      set.push(`date = $${i - 1}::date`, `eaten_at = ($${i - 1}::date + $${i}::time) at time zone '${TIME_ZONE}'`);
    }
    if (!set.length) throw new Error("Nothing to change was given.");
    const { rows: [after] } = await db.query(
      `update public.log_entries set ${set.join(", ")} where id = $1 and user_id = $2 returning ${ENTRY_COLS}`, params);
    return { before, after };
  }));

  server.registerTool("caltal_remove_entry", {
    title: "CalTal: remove a log entry",
    description: "Remove one log entry by id, when the athlete asks. The saved food stays. Returns what was removed.",
    inputSchema: z.object({ entry_id: z.uuid() }),
    annotations: changes,
  }, ({ entry_id }) => run(false, async (db, userId) => {
    const { rows: [removed] } = await db.query(
      `delete from public.log_entries where id = $1 and user_id = $2 returning ${ENTRY_COLS}`, [entry_id, userId]);
    if (!removed) throw new Error("No log entry has that id.");
    return { removed };
  }));

  server.registerTool("caltal_edit_food", {
    title: "CalTal: edit a tracked food",
    description: "Change one of the athlete's own saved foods (not the standard ones), by id. Give only what changes; amounts are per serving; notes replace the old notes (\"\" clears them). " +
      "Entries already logged keep their values: to correct one too, use caltal_edit_entry. Foods can't be deleted here, only in the app.",
    inputSchema: z.object({ food_id: z.uuid(), name: name.optional(), ...optionalMacros, ...extras, notes: notes.optional() }),
    annotations: changes,
  }, ({ food_id, name: newName, notes: newNotes, ...amounts }) => run(false, async (db, userId) => {
    const { rows: [before] } = await db.query(`select ${FOOD_COLS}, f.owner_id from public.foods f where f.id = $1`, [food_id]);
    if (!before) throw new Error("No saved food has that id.");
    if (before.owner_id !== userId) throw new Error("That is a standard food, which can't be changed here. Save the athlete's own version with caltal_add_food.");
    delete before.owner_id;
    const values: Row = {};
    if (newName) values.name = newName;
    if (newNotes !== undefined) values.notes = newNotes || null;
    for (const [k, v] of Object.entries(amounts)) if (v !== undefined) values[k] = round2(v as number);
    if (!Object.keys(values).length) throw new Error("Nothing to change was given.");
    const params: unknown[] = [food_id, userId];
    const { rows: [after] } = await db.query(
      `update public.foods as f set ${assignments(values, params).join(", ")} where f.id = $1 and f.owner_id = $2 returning ${FOOD_COLS}`, params);
    return { before, after };
  }));
}
