// src/scripts/fetchInjuries.ts
/* eslint-disable @typescript-eslint/no-explicit-any -- ESPN responses are untyped JSON */
//
// Saves today's injury report for the teams playing today, with each Out /
// Doubtful player's season minutes so src/lib/injuryFlag.ts can tell a key
// absence from a player who has been out all season.
//
//   LEAGUE=ncaam DATE=2026-12-21 npx tsx src/scripts/fetchInjuries.ts
//
// Output: src/data/<league>/injuries/<date>.json (see InjuryReport).
// A team whose game has started is frozen: later runs keep what was known at
// tip-off, so the flag can't be set with hindsight.
//
// Source: ESPN's public site API. It tries the league-wide injuries feed
// first and falls back to each game's summary. Both are best-effort — if ESPN
// returns nothing, the report is written with no players and nothing flags.

import fs from "node:fs";
import path from "node:path";
import { LEAGUES } from "@/lib/leagues";
import type { LeagueId } from "@/lib/leagues";
import { basketballSeasonYear } from "@/lib/season";
import { isOutStatus, isKeyAbsence } from "@/lib/injuryFlag";
import type { InjuredPlayer, InjuryReport } from "@/lib/injuryFlag";
import { injuriesFile } from "@/data/injuries";

const LEAGUE = (process.env.LEAGUE || "ncaam") as LeagueId;
const DATE =
  process.env.DATE ||
  new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date()).slice(0, 10);
const DEBUG = process.env.DEBUG === "1";

const cfg = LEAGUES[LEAGUE];
if (!cfg || cfg.espnSportFamily !== "basketball") {
  console.log(`Injuries are only fetched for basketball leagues (got ${LEAGUE}); nothing to do.`);
  process.exit(0);
}
const SPORT = cfg.espnSport; // mens-college-basketball | womens-college-basketball
const SITE = `https://site.api.espn.com/apis/site/v2/sports/basketball/${SPORT}`;
const CORE = `https://sports.core.api.espn.com/v2/sports/basketball/leagues/${SPORT}`;
const SEASON = basketballSeasonYear(new Date(`${DATE}T12:00:00Z`));
const UA = { "user-agent": "ncaam-model/1.0 (personal project)" };

async function getJson(url: string): Promise<any | null> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(url, { headers: UA });
      if (res.ok) return await res.json();
      if (DEBUG) console.log(`  ${res.status} ${url}`);
      if (res.status === 404) return null;
    } catch (err) {
      if (DEBUG) console.log(`  error ${url}: ${err}`);
    }
    await new Promise((r) => setTimeout(r, 750));
  }
  return null;
}

/** Run fn over items with limited concurrency. */
async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k]);
      }
    })
  );
  return out;
}

type Game = { eventId: string; start: string; started: boolean; teamIds: string[] };

async function todaysGames(): Promise<Game[]> {
  const url = `${SITE}/scoreboard?dates=${DATE.replace(/-/g, "")}&groups=${cfg.espnGroupId ?? "50"}&limit=400`;
  const json = await getJson(url);
  const now = Date.now();
  return (json?.events ?? []).map((e: any) => {
    const comp = e.competitions?.[0];
    const state = comp?.status?.type?.state ?? e.status?.type?.state;
    return {
      eventId: String(e.id),
      start: e.date,
      started: state ? state !== "pre" : Date.parse(e.date) <= now,
      teamIds: (comp?.competitors ?? []).map((c: any) => String(c.id ?? c.team?.id)),
    };
  });
}

function athleteId(a: any): string | null {
  if (!a) return null;
  if (a.id) return String(a.id);
  const href: string = a.$ref ?? a.links?.find((l: any) => /id\/\d+/.test(l.href ?? ""))?.href ?? "";
  const m = href.match(/(?:athletes\/|id\/)(\d+)/);
  return m ? m[1] : null;
}

function toPlayer(entry: any): InjuredPlayer {
  const a = entry.athlete ?? {};
  return {
    id: athleteId(a),
    name: a.displayName ?? a.fullName ?? ([a.firstName, a.lastName].filter(Boolean).join(" ") || "Unknown"),
    status: entry.status ?? entry.type?.description ?? entry.type?.name ?? "",
    detail: entry.shortComment ?? entry.details?.type ?? entry.longComment ?? null,
  };
}

/** ESPN team id -> injured players, from the league-wide feed or game summaries. */
async function injuredByTeam(games: Game[]): Promise<{ source: string; map: Map<string, InjuredPlayer[]> }> {
  const map = new Map<string, InjuredPlayer[]>();
  const add = (teamId: any, entries: any[]) => {
    if (teamId == null || !Array.isArray(entries)) return;
    const list = map.get(String(teamId)) ?? [];
    for (const e of entries) list.push(toPlayer(e));
    map.set(String(teamId), list);
  };

  const league = await getJson(`${SITE}/injuries`);
  for (const grp of league?.injuries ?? []) add(grp.id ?? grp.team?.id, grp.injuries);
  if (map.size) return { source: "espn league injuries", map };

  // Fallback: each game's summary lists both teams' injuries.
  const pending = games.filter((g) => !g.started);
  const summaries = await pool(pending, 6, (g) => getJson(`${SITE}/summary?event=${g.eventId}`));
  for (const s of summaries) for (const grp of s?.injuries ?? []) add(grp.team?.id ?? grp.id, grp.injuries);

  if (!map.size) {
    // Say what ESPN actually sent, so an empty report can be told apart from a parsing miss.
    const got = summaries.filter(Boolean).length;
    const first = summaries.find(Boolean);
    const withKey = summaries.filter((s) => Array.isArray(s?.injuries)).length;
    const nonEmpty = summaries.filter((s) => (s?.injuries ?? []).some((g: any) => (g.injuries ?? []).length)).length;
    console.log(
      `ESPN check: league feed ${league ? `keys [${Object.keys(league).join(",")}]` : "unavailable"}; ` +
        `summaries ${got}/${pending.length} returned, ${withKey} have an injuries field, ${nonEmpty} list anyone; ` +
        `first summary keys [${first ? Object.keys(first).join(",") : "-"}]`
    );
    if (first?.injuries) console.log(`  first summary injuries: ${JSON.stringify(first.injuries).slice(0, 400)}`);
  }
  return { source: "espn game summaries", map };
}

/** Season averages for one athlete: minutes, points, games. */
async function seasonStats(id: string): Promise<Pick<InjuredPlayer, "minutes" | "points" | "games">> {
  const json = await getJson(`${CORE}/seasons/${SEASON}/types/2/athletes/${id}/statistics?lang=en&region=us`);
  const stats = new Map<string, number>();
  for (const cat of json?.splits?.categories ?? []) {
    for (const s of cat.stats ?? []) if (typeof s.value === "number") stats.set(s.name, s.value);
  }
  return {
    minutes: stats.get("avgMinutes") ?? null,
    points: stats.get("avgPoints") ?? null,
    games: stats.get("gamesPlayed") ?? null,
  };
}

async function main() {
  const file = injuriesFile(LEAGUE, DATE);
  const previous: InjuryReport | null = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf-8")) : null;

  const games = await todaysGames();
  if (!games.length) {
    console.log(`No ${LEAGUE} games on ESPN for ${DATE}; nothing to do.`);
    return;
  }
  const frozen = new Set(games.filter((g) => g.started).flatMap((g) => g.teamIds));
  const open = new Set(games.filter((g) => !g.started).flatMap((g) => g.teamIds));

  const { source, map } = await injuredByTeam(games);
  const now = new Date().toISOString();
  const teams: InjuryReport["teams"] = {};

  // Started games keep whatever was known before tip-off.
  for (const id of frozen) if (previous?.teams[id]) teams[id] = previous.teams[id];

  const toLookUp: InjuredPlayer[] = [];
  for (const id of open) {
    const players = map.get(id) ?? [];
    teams[id] = { updated_at: now, players };
    for (const p of players) if (isOutStatus(p.status) && p.id) toLookUp.push(p);
  }
  await pool(toLookUp, 6, async (p) => Object.assign(p, await seasonStats(p.id!)));

  const report: InjuryReport = { date: DATE, fetched_at: now, source, teams };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(report, null, 2) + "\n", "utf-8");

  const listed = [...open].reduce((n, id) => n + (teams[id]?.players.length ?? 0), 0);
  const outs = toLookUp.length;
  const withStats = toLookUp.filter((p) => p.minutes != null).length;
  const key = toLookUp.filter(isKeyAbsence);
  console.log(
    `${LEAGUE} ${DATE}: ${games.length} games (${open.size / 2 | 0} not started) | source: ${source} | ` +
      `${map.size} teams with any injury league-wide | ${listed} listed for today's teams | ` +
      `${outs} out/doubtful (${withStats} with season stats) | ${key.length} key absences`
  );
  for (const p of key) console.log(`  KEY OUT: ${p.name} — ${p.status}, ${p.minutes?.toFixed(1)} mpg, ${p.games} gp`);
  if (outs && !withStats) console.log("::warning::Injured players found but no season stats came back; nothing will flag.");
}

main().catch((err) => {
  // Never block the pipeline on injuries: log and exit cleanly.
  console.log(`::warning::fetchInjuries failed: ${err?.message ?? err}`);
});
