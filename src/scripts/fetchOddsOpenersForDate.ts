// src/scripts/fetchOddsOpenersForDate.ts
import fs from "node:fs";
import path from "node:path";
import { loadEspnTeamsIndex, norm as espnNorm } from "@/data/espn";
import { loadTeams } from "@/data/teams";
import { getRatingsStatus } from "@/data/ratingsMeta";
import { resolveTeamId } from "@/data/teamAliases";
import {
  computeAnyEfficiencyModel,
  computeModelSpread,
  computeEdge,
  computeSignal,
} from "@/lib/model";
import { LEAGUES } from "@/lib/leagues";
import { applyInjuryFlag } from "@/lib/injuryFlag";
import { loadInjuryReport } from "@/data/injuries";
import type { LeagueId } from "@/lib/leagues";

// ---------------- config ----------------
const ODDS_API_KEY = process.env.THE_ODDS_API_KEY;
if (!ODDS_API_KEY) throw new Error("Missing THE_ODDS_API_KEY env var");

const LEAGUE = process.env.LEAGUE || "ncaam"; // use || so empty string also falls back

// Date to label the snapshot (YYYY-MM-DD). Default = today in ET.
// Use || so an empty string from workflow_dispatch falls back to default.
// ET, not UTC: a run after 7pm ET used to be labelled tomorrow.
const DATE =
  process.env.DATE ||
  new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date()).slice(0, 10);

// If SNAPSHOT_TIME is set (ISO 8601 UTC), use the historical odds endpoint
// so this script can backfill past dates. Requires a paid TheOddsAPI plan.
// Example: SNAPSHOT_TIME=2026-02-24T16:00:00Z (≈11am ET)
const SNAPSHOT_TIME = process.env.SNAPSHOT_TIME || "";

// Skip writing if the output file already exists, unless FORCE=1.
// This prevents burning API credits when re-running a backfill range.
const SKIP_IF_EXISTS = process.env.FORCE !== "1";

const SPORT_KEY = LEAGUES[LEAGUE as LeagueId]?.sportKey ?? "basketball_ncaab";
const REGIONS = "us";
// Totals are stored alongside spreads (from the same book where it has one)
// so unders and the model's totals can be tested. Costs 2 credits per call.
const MARKETS = "spreads,totals";

const OUT_DIR = path.join(process.cwd(), "src", "data", LEAGUE, "odds_opening");
const OUT_FILE = path.join(OUT_DIR, `${DATE}.json`);

const MAP_FILE = path.join(
  process.cwd(),
  "src",
  "data",
  "oddsTeamToEspnTeamId.json"
);

// If STRICT=1, exit non-zero if any unmapped teams remain.
const STRICT = process.env.STRICT === "1";

// ---------------- helpers ----------------
function fileExists(p: string) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

// Normalize Odds team names like "UTSA Roadrunners" consistently
function normOddsTeamName(s: string): string {
  return String(s ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/['']/g, "")
    .replace(/\./g, "")
    .replace(/[()]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function loadJson<T>(p: string, fallback: T): T {
  if (!fileExists(p)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(p, "utf-8")) as T;
  } catch {
    return fallback;
  }
}

function saveJson(p: string, obj: any) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(obj, null, 2) + "\n", "utf-8");
}

type OddsOutcome = { name: string; price?: number; point?: number };
type OddsMarket = { key: string; outcomes: OddsOutcome[] };
type OddsBookmaker = {
  key: string;
  title: string;
  last_update: string;
  markets: OddsMarket[];
};

type OddsGame = {
  id: string;
  sport_key: string;
  commence_time: string;
  home_team: string;
  away_team: string;
  bookmakers: OddsBookmaker[];
};

type LiveOddsResponse = OddsGame[];

type BookSpread = {
  book: string;
  last_update: string;
  homePoint: number;
  awayPoint: number;
  /** American odds on each side (the juice). Null if the book didn't quote one. */
  homePrice: number | null;
  awayPrice: number | null;
};

/** Every book's spread for a game, in the order the API returned them. */
function allBookSpreads(game: OddsGame): BookSpread[] {
  const out: BookSpread[] = [];
  for (const b of game.bookmakers ?? []) {
    const m = b.markets?.find((x) => x.key === "spreads");
    if (!m) continue;
    const home = m.outcomes.find((o) => o.name === game.home_team);
    const away = m.outcomes.find((o) => o.name === game.away_team);
    if (home?.point == null || away?.point == null) continue;
    out.push({
      book: b.key,
      last_update: b.last_update,
      homePoint: Number(home.point),
      awayPoint: Number(away.point),
      homePrice: home.price != null ? Number(home.price) : null,
      awayPrice: away.price != null ? Number(away.price) : null,
    });
  }
  return out;
}

type BookTotal = { book: string; point: number; overPrice: number | null; underPrice: number | null };

/** The game total from one book, or the first preferred book that has one. */
function pickBookTotal(game: OddsGame, preferredBooks: string[], sameBook?: string): BookTotal | null {
  const totals: BookTotal[] = [];
  for (const b of game.bookmakers ?? []) {
    const m = b.markets?.find((x) => x.key === "totals");
    const over = m?.outcomes.find((o) => /^over$/i.test(o.name));
    const under = m?.outcomes.find((o) => /^under$/i.test(o.name));
    if (over?.point == null) continue;
    totals.push({
      book: b.key,
      point: Number(over.point),
      overPrice: over.price != null ? Number(over.price) : null,
      underPrice: under?.price != null ? Number(under.price) : null,
    });
  }
  for (const key of [sameBook, ...preferredBooks]) {
    const hit = key ? totals.find((t) => t.book === key) : undefined;
    if (hit) return hit;
  }
  return totals[0] ?? null;
}

/** The line of record: first preferred book that has a spread, else any book. */
function pickBookSpread(game: OddsGame, preferredBooks: string[]): BookSpread | null {
  const spreads = allBookSpreads(game);
  for (const key of preferredBooks) {
    const hit = spreads.find((s) => s.book === key);
    if (hit) return hit;
  }
  return spreads[0] ?? null;
}

function median(nums: number[]): number | null {
  if (!nums.length) return null;
  const a = [...nums].sort((x, y) => x - y);
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

/**
 * Cross-book picture of the spread at snapshot time. Recorded for later
 * analysis (is the line of record an outlier? what was the best number?);
 * the model's edge is still computed against the line of record.
 */
function marketSummary(game: OddsGame) {
  const spreads = allBookSpreads(game);
  if (!spreads.length) return null;
  // Best number for a HOME bettor is the highest home spread; for AWAY the lowest.
  const bestHome = spreads.reduce((a, b) => (b.homePoint > a.homePoint ? b : a));
  const bestAway = spreads.reduce((a, b) => (b.homePoint < a.homePoint ? b : a));
  return {
    books: spreads.length,
    medianHomePoint: median(spreads.map((s) => s.homePoint)),
    bestHome: { book: bestHome.book, homePoint: bestHome.homePoint, price: bestHome.homePrice },
    bestAway: { book: bestAway.book, homePoint: bestAway.homePoint, price: bestAway.awayPrice },
  };
}

function resolveEspnTeamIdFromOddsName(
  oddsName: string,
  existingMap: Record<string, string>,
  espnByName: Map<string, any>
): { espnTeamId?: string; method: string } {
  const k = normOddsTeamName(oddsName);

  // 1) explicit mapping file = SOURCE OF TRUTH (no guessing, no index validation)
  const mapped = existingMap[k];
  if (mapped) return { espnTeamId: String(mapped), method: "MAP" };

  // 2) Optional: offer suggestions ONLY for logging (do not auto-use)
  // Try direct ESPN-by-name match (often works when name is clean).
  const hit = espnByName.get(espnNorm(oddsName));
  if (hit?.id) return { espnTeamId: String(hit.id), method: "ESPN_BY_NAME" };

  return { method: "MISS" };
}

function topEspnSuggestions(oddsName: string, espnByName: Map<string, any>) {
  // keep it deterministic + cheap: just try a few "trim" variants
  const out: Array<{ cand: string; id?: string; name?: string }> = [];
  const base = String(oddsName ?? "").trim();
  const toks = base.split(/\s+/).filter(Boolean);

  const candidates = new Set<string>([base]);

  // strip mascot-ish tail: first 1..4 tokens
  for (let n = Math.min(4, toks.length); n >= 1; n--) {
    candidates.add(toks.slice(0, n).join(" "));
  }

  for (const cand of candidates) {
    const hit = espnByName.get(espnNorm(cand));
    if (hit?.id) out.push({ cand, id: String(hit.id), name: hit.name });
    if (out.length >= 5) break;
  }

  return out;
}

// ---- ESPN neutral-site detection ----
type EspnCompetitor = {
  id: string;
  homeAway: "home" | "away";
};
type EspnCompetition = {
  neutralSite: boolean;
  competitors: EspnCompetitor[];
};
type EspnEvent = {
  id: string;
  competitions: EspnCompetition[];
};

async function fetchEspnNeutralSites(dateStr: string): Promise<Map<string, boolean>> {
  // dateStr in YYYYMMDD format
  const espnDate = dateStr.replace(/-/g, "");
  const leagueCfg = LEAGUES[LEAGUE as LeagueId];
  const espnSportFamily = leagueCfg?.espnSportFamily ?? "basketball";
  const espnSport = leagueCfg?.espnSport ?? "mens-college-basketball";
  const espnGroupId = leagueCfg?.espnGroupId ?? "50";
  const url =
    `https://site.api.espn.com/apis/site/v2/sports/${espnSportFamily}` +
    `/${espnSport}/scoreboard?dates=${espnDate}&groups=${espnGroupId}&limit=200`;

  const neutralByTeamPair = new Map<string, boolean>();
  try {
    const res = await fetch(url, {
      headers: { "user-agent": "ncaam-model/1.0 (personal project)" },
    });
    if (!res.ok) {
      console.warn(`⚠️  ESPN scoreboard fetch failed (${res.status}) — neutral site detection skipped`);
      return neutralByTeamPair;
    }
    const json = (await res.json()) as { events?: EspnEvent[] };
    for (const event of json.events ?? []) {
      const comp = event.competitions?.[0];
      if (!comp) continue;
      const neutralSite = comp.neutralSite ?? false;
      const home = comp.competitors?.find((c) => c.homeAway === "home");
      const away = comp.competitors?.find((c) => c.homeAway === "away");
      if (home?.id && away?.id) {
        neutralByTeamPair.set(`${home.id}|${away.id}`, neutralSite);
      }
    }
    const neutralCount = [...neutralByTeamPair.values()].filter(Boolean).length;
    console.log(`ESPN scoreboard: ${neutralByTeamPair.size} games, ${neutralCount} neutral-site`);
  } catch (err) {
    console.warn(`⚠️  ESPN fetch error — neutral site detection skipped:`, err);
  }
  return neutralByTeamPair;
}

// ---------------- main ----------------
async function main() {
  // Safety: skip if snapshot already exists (avoids burning API credits on re-runs).
  // Set FORCE=1 to overwrite an existing file.
  if (SKIP_IF_EXISTS && fileExists(OUT_FILE)) {
    console.log(`⏭  Snapshot already exists: ${OUT_FILE} (set FORCE=1 to overwrite)`);
    return;
  }

  // Live endpoint: used by the daily GitHub Action at 11am ET.
  // Historical endpoint: used for backfills when SNAPSHOT_TIME is set.
  // The historical response wraps games in { data: [...] } instead of a direct array.
  const url = SNAPSHOT_TIME
    ? `https://api.the-odds-api.com/v4/sports/${SPORT_KEY}/odds-history` +
      `?apiKey=${encodeURIComponent(ODDS_API_KEY!)}` +
      `&date=${encodeURIComponent(SNAPSHOT_TIME)}` +
      `&regions=${encodeURIComponent(REGIONS)}` +
      `&markets=${encodeURIComponent(MARKETS)}` +
      `&oddsFormat=american`
    : `https://api.the-odds-api.com/v4/sports/${SPORT_KEY}/odds` +
      `?apiKey=${encodeURIComponent(ODDS_API_KEY!)}` +
      `&regions=${encodeURIComponent(REGIONS)}` +
      `&markets=${encodeURIComponent(MARKETS)}` +
      `&oddsFormat=american`;

  if (SNAPSHOT_TIME) {
    console.log(`📅 Historical mode: DATE=${DATE}, SNAPSHOT_TIME=${SNAPSHOT_TIME}`);
  }

  const res = await fetch(url, {
    headers: {
      accept: "application/json",
      "user-agent": "ncaam-model/1.0 (personal project)",
    },
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Odds API failed (${res.status}): ${text.slice(0, 500)}`);
  }

  const raw = await res.json();
  // Historical endpoint wraps in { data: [...] }; live returns a direct array.
  const json: LiveOddsResponse = SNAPSHOT_TIME
    ? ((raw as { data?: OddsGame[] }).data ?? [])
    : (raw as LiveOddsResponse);
  const capturedAt = SNAPSHOT_TIME || new Date().toISOString();

  // Filter to only games starting on DATE in Eastern Time.
  // Midnight ET = 05:00 UTC in winter (EST) / 04:00 UTC during DST.
  // Using 05:00 UTC as the boundary is safe — no NCAAB games tip off between
  // midnight and 1am ET, so we never miss a real game with this cutoff.
  const dayStartUTC = new Date(`${DATE}T05:00:00Z`);
  const dayEndUTC   = new Date(dayStartUTC.getTime() + 24 * 60 * 60 * 1000);

  const dateFiltered = (json ?? []).filter((g) => {
    const ct = new Date(g.commence_time);
    return ct >= dayStartUTC && ct < dayEndUTC;
  });

  // Drop games that have already started — their spreads may reflect live in-game lines,
  // not true pregame openers. This matters most for NCAAW where lines post late in the day
  // and the 5pm retry can run after some games have already tipped off.
  const capturedAtMs = new Date(capturedAt).getTime();
  const filtered = dateFiltered.filter((g) => {
    const alreadyStarted = new Date(g.commence_time).getTime() <= capturedAtMs;
    if (alreadyStarted) {
      console.warn(
        `⚠️  Skipping already-started game: ${g.away_team} @ ${g.home_team}` +
        ` (tipped ${g.commence_time}, captured ${capturedAt})`
      );
    }
    return !alreadyStarted;
  });

  console.log(
    `API returned ${json.length} games; ${dateFiltered.length} on ${DATE} ET;` +
    ` ${filtered.length} not yet started`
  );

  // If there are no lines yet (e.g. NCAAW posted late), exit cleanly so we
  // don't write a 0-game file. The workflow's retry cron will try again later.
  if (filtered.length === 0) {
    console.warn("⚠️  No games found for this date — odds may not be posted yet. Exiting without writing.");
    return;
  }

  // Fetch ESPN neutral-site flags for today's games
  const neutralByTeamPair = await fetchEspnNeutralSites(DATE);

  // ESPN index (name lookup only)
  const espnIndex = loadEspnTeamsIndex(LEAGUE as LeagueId) as any;
  const espnByName: Map<string, any> = (espnIndex?.byName ?? new Map()) as any;

  // load mapping file
  const oddsMap = loadJson<Record<string, string>>(MAP_FILE, {});

  // teams for model computation
  const teamsMap = loadTeams(LEAGUE as LeagueId);

  const preferredBooks = ["draftkings", "fanduel", "betmgm"];

  const outGames: any[] = [];
  const seenEventIds = new Set<string>(); // guard against API returning the same event twice
  const misses: Array<{ side: "HOME" | "AWAY"; name: string; key: string }> =
    [];

  const injuryReport = loadInjuryReport(LEAGUE, DATE);

  for (const g of filtered) {
    if (seenEventIds.has(g.id)) {
      console.warn(`⚠️  Duplicate event skipped: ${g.id} (${g.away_team} @ ${g.home_team})`);
      continue;
    }
    seenEventIds.add(g.id);
    const spread = pickBookSpread(g, preferredBooks);
    const total = pickBookTotal(g, preferredBooks, spread?.book);

    const homeKey = normOddsTeamName(g.home_team);
    const awayKey = normOddsTeamName(g.away_team);

    const homeRes = resolveEspnTeamIdFromOddsName(
      g.home_team,
      oddsMap,
      espnByName
    );
    const awayRes = resolveEspnTeamIdFromOddsName(
      g.away_team,
      oddsMap,
      espnByName
    );

    if (!homeRes.espnTeamId)
      misses.push({ side: "HOME", name: g.home_team, key: homeKey });
    if (!awayRes.espnTeamId)
      misses.push({ side: "AWAY", name: g.away_team, key: awayKey });

    // --- model spread ---
    const homeTeamId = resolveTeamId({ provider: "theoddsapi", teamName: g.home_team, league: LEAGUE as LeagueId });
    const awayTeamId = resolveTeamId({ provider: "theoddsapi", teamName: g.away_team, league: LEAGUE as LeagueId });
    const homeTeam = homeTeamId ? teamsMap.get(homeTeamId) : undefined;
    const awayTeam = awayTeamId ? teamsMap.get(awayTeamId) : undefined;

    let modelData: {
      homeTeamId: string | null;
      awayTeamId: string | null;
      modelSpread: number | null;
      edge: number | null;
      signal: string;
      injuryNote?: string;
    } | null = null;

    // Warn if team IDs couldn't be resolved at all
    if (!homeTeamId)
      console.warn(`⚠️  NO TORVIK ID for home="${g.home_team}" — model will be null`);
    if (!awayTeamId)
      console.warn(`⚠️  NO TORVIK ID for away="${g.away_team}" — model will be null`);

    // Warn if team ID resolved but not found in teams.csv
    if (homeTeamId && !homeTeam)
      console.warn(`⚠️  TEAM NOT IN teams.csv: homeTeamId="${homeTeamId}" (${g.home_team})`);
    if (awayTeamId && !awayTeam)
      console.warn(`⚠️  TEAM NOT IN teams.csv: awayTeamId="${awayTeamId}" (${g.away_team})`);

    // Check if this game is at a neutral site (tournament, conference tourneys, etc.)
    // ESPN returns neutralSite:true for games not played at either team's home arena.
    // When neutral, HCA is 0 — neither team has a home advantage.
    const neutralSite =
      homeRes.espnTeamId && awayRes.espnTeamId
        ? (neutralByTeamPair.get(`${homeRes.espnTeamId}|${awayRes.espnTeamId}`)
           ?? neutralByTeamPair.get(`${awayRes.espnTeamId}|${homeRes.espnTeamId}`)
           ?? false)
        : false;

    if (neutralSite) {
      console.log(`  🏟  Neutral site: ${g.away_team} @ ${g.home_team} (HCA → 0)`);
    }

    if (homeTeam && awayTeam) {
      const hca = neutralSite ? 0 : (homeTeam.hca ?? 2);
      const eff = computeAnyEfficiencyModel(LEAGUE as LeagueId, homeTeam, awayTeam, hca, g.commence_time ?? DATE);

      // Warn if efficiency model couldn't run (missing adjO/adjD/tempo in Torvik data)
      if (!eff) {
        console.warn(
          `⚠️  EFFICIENCY FALLBACK: ${g.away_team} @ ${g.home_team}` +
          ` — missing adjO/adjD/tempo, using power rating spread instead`
        );
      }

      const rawModelSpread =
        eff?.modelSpread ??
        computeModelSpread(homeTeam.powerRating, awayTeam.powerRating, hca);
      const marketSpread = spread?.homePoint;
      const modelSpread = rawModelSpread;
      const edgeRaw = computeEdge(modelSpread, marketSpread);
      const edge = edgeRaw === undefined ? null : edgeRaw; // stored uncapped
      // CAUTION (edge 8+ or a 20+ point spread) is recorded but is not a play.
      // A play with a key player out becomes INJURY (shown, not a play).
      const flagged = applyInjuryFlag(
        computeSignal(edge, marketSpread, LEAGUE),
        injuryReport, homeRes.espnTeamId, awayRes.espnTeamId, edge,
        { home: g.home_team, away: g.away_team }
      );
      const signal = flagged.signal;
      if (flagged.note) console.log(`  🩹 ${g.away_team} @ ${g.home_team}: ${flagged.note}`);

      modelData = {
        homeTeamId: homeTeamId ?? null,
        awayTeamId: awayTeamId ?? null,
        modelSpread,
        edge,
        signal,
        ...(flagged.note ? { injuryNote: flagged.note } : {}),
      };
    }

    outGames.push({
      oddsEventId: g.id,
      commence_time: g.commence_time,
      home_team: g.home_team,
      away_team: g.away_team,

      home_espnTeamId: homeRes.espnTeamId ?? null,
      away_espnTeamId: awayRes.espnTeamId ?? null,
      home_resolve: homeRes.method,
      away_resolve: awayRes.method,
      neutralSite,

      opening: spread
        ? {
            book: spread.book,
            last_update: spread.last_update,
            homePoint: spread.homePoint,
            awayPoint: spread.awayPoint,
            homePrice: spread.homePrice,
            awayPrice: spread.awayPrice,
            ...(total
              ? {
                  total: total.point,
                  totalOverPrice: total.overPrice,
                  totalUnderPrice: total.underPrice,
                  ...(total.book !== spread.book ? { totalBook: total.book } : {}),
                }
              : {}),
          }
        : null,

      market: marketSummary(g),

      model: modelData,
    });
  }

  // Record which ratings this snapshot was built on, and shout if they're old —
  // picks made on stale ratings should be identifiable afterwards.
  const ratings = getRatingsStatus(LEAGUE);
  if (ratings.stale) {
    const msg = `Snapshot for ${DATE} was computed on STALE ratings. ${ratings.message ?? ""}`;
    console.log(process.env.GITHUB_ACTIONS ? `::warning::${msg}` : `⚠️  ${msg}`);
  }

  // Write output snapshot
  saveJson(OUT_FILE, {
    date: DATE,
    captured_at: capturedAt,
    ratings_updated_at: ratings.updatedAt,
    ratings_stale: ratings.stale,
    games: outGames,
  });

  console.log(`✅ Wrote opening snapshot: ${OUT_FILE}`);
  console.log(`Games: ${outGames.length}`);

  // ---- Dual-write to DB (best-effort, non-blocking) ----
  if (process.env.POSTGRES_URL) {
    try {
      const { syncOpenerToDb } = await import("@/db/dailySync");
      // Attach team ratings to each game for the model_predictions record
      const gamesForDb = outGames.map((g) => {
        const hId = g.model?.homeTeamId;
        const aId = g.model?.awayTeamId;
        const hTeam = hId ? teamsMap.get(hId) : undefined;
        const aTeam = aId ? teamsMap.get(aId) : undefined;
        return {
          ...g,
          model: g.model
            ? {
                ...g.model,
                homeAdjO:        hTeam?.adjO ?? null,
                homeAdjD:        hTeam?.adjD ?? null,
                homeTempo:       hTeam?.tempo ?? null,
                homeBarthag:     hTeam?.barthag ?? null,
                homePowerRating: hTeam?.powerRating ?? null,
                homeHca:         hTeam?.hca ?? null,
                awayAdjO:        aTeam?.adjO ?? null,
                awayAdjD:        aTeam?.adjD ?? null,
                awayTempo:       aTeam?.tempo ?? null,
                awayBarthag:     aTeam?.barthag ?? null,
                awayPowerRating: aTeam?.powerRating ?? null,
              }
            : null,
        };
      });
      await syncOpenerToDb(LEAGUE, DATE, capturedAt, gamesForDb);
      console.log(`✅ DB sync: ${outGames.length} game(s) written to ${LEAGUE}_games`);
    } catch (err) {
      console.warn("⚠️  DB sync failed (JSON file is unaffected):", err);
    }
  }

  if (misses.length) {
    // de-dupe misses by normalized key (this is what you will pin)
    const uniq = new Map<string, { side: string; name: string; key: string }>();
    for (const m of misses) {
      if (!uniq.has(m.key)) uniq.set(m.key, m);
    }

    console.error(
      `\n🚨 UNMAPPED ODDS TEAMS (${uniq.size}) — PIN THESE IN oddsTeamToEspnTeamId.json\n`
    );

    for (const m of [...uniq.values()].sort((a, b) =>
      a.key.localeCompare(b.key)
    )) {
      console.error(`PIN ME: ${m.side} | raw="${m.name}" | key="${m.key}"`);

      const sugg = topEspnSuggestions(m.name, espnByName);
      if (sugg.length) {
        for (const s of sugg) {
          console.error(
            `  suggestion: cand="${s.cand}" -> espnId=${s.id} ("${
              s.name ?? ""
            }")`
          );
        }
      } else {
        console.error(`  suggestion: (none from simple trims)`);
      }
      console.error("");
    }

    // The snapshot above is already written, so unmapped teams are a warning,
    // not a failed run — unless STRICT=1. (Exit code 2 used to fail the NCAAM
    // workflow, which then skipped its commit step and lost the snapshot.)
    if (process.env.GITHUB_ACTIONS) {
      console.log(
        `::warning::${uniq.size} odds team name(s) have no ESPN id — their results won't be graded: ` +
          [...uniq.values()].slice(0, 8).map((m) => m.name).join(", ")
      );
    }
    if (STRICT) process.exit(2);
  }
}

main().catch((e) => {
  console.error("❌ Failed:", e);
  process.exit(1);
});
