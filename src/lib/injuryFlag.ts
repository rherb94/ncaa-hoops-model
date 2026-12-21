// src/lib/injuryFlag.ts
// Decides when an injury makes a play untrustworthy. Pure (no fs) so the
// slate route, scripts and client code can all share it.
//
// Why: team ratings (Torvik) don't know who is playing tonight; the sportsbook
// does. When a rotation player is ruled out, the line moves and the model's
// "edge" is often just that absence. So a would-be play with a key player out
// on either team is shown as INJURY — not a play, not counted — like CAUTION.
//
// A "key" absence is a player listed Out (or Doubtful) who has played real
// minutes this season, so the ratings still credit the team with him:
//   • at least KEY_MIN_MINUTES per game, over at least KEY_MIN_GAMES games.
// A player who has been out all season isn't key: the ratings already reflect
// his absence. Day-to-day / questionable players are listed but don't flag.

export const KEY_MIN_MINUTES = 20;
export const KEY_MIN_GAMES = 3;

export type InjuredPlayer = {
  id: string | null;
  name: string;
  /** ESPN status text, e.g. "Out", "Day-To-Day". */
  status: string;
  detail?: string | null;
  /** Season averages, when ESPN provided them. */
  minutes?: number | null;
  points?: number | null;
  games?: number | null;
};

export type TeamInjuries = {
  updated_at: string;
  players: InjuredPlayer[];
};

/** One day's report, keyed by ESPN team id. */
export type InjuryReport = {
  date: string;
  fetched_at: string;
  source?: string;
  teams: Record<string, TeamInjuries>;
};

export function isOutStatus(status?: string | null): boolean {
  return !!status && /^(out|doubtful|suspended|suspension)/i.test(status.trim());
}

export function isKeyAbsence(p: InjuredPlayer): boolean {
  return (
    isOutStatus(p.status) &&
    (p.minutes ?? 0) >= KEY_MIN_MINUTES &&
    (p.games ?? 0) >= KEY_MIN_GAMES
  );
}

export function keyAbsences(report: InjuryReport | null | undefined, espnTeamId?: string | null): InjuredPlayer[] {
  if (!report || !espnTeamId) return [];
  return (report.teams[String(espnTeamId)]?.players ?? []).filter(isKeyAbsence);
}

function describe(p: InjuredPlayer): string {
  const mpg = p.minutes != null ? `${Math.round(p.minutes)} mpg` : null;
  const ppg = p.points != null ? `${p.points.toFixed(1)} ppg` : null;
  const stats = [mpg, ppg].filter(Boolean).join(", ");
  return stats ? `${p.name} (${stats})` : p.name;
}

/**
 * Applies the injury rule to an already-computed signal. Only plays (LEAN /
 * STRONG) are downgraded; NONE and CAUTION are left alone.
 */
export function applyInjuryFlag(
  signal: string,
  report: InjuryReport | null | undefined,
  homeEspnTeamId?: string | null,
  awayEspnTeamId?: string | null,
  teamNames?: { home?: string; away?: string }
): { signal: string; note?: string; out: { home: InjuredPlayer[]; away: InjuredPlayer[] } } {
  const out = {
    home: keyAbsences(report, homeEspnTeamId),
    away: keyAbsences(report, awayEspnTeamId),
  };
  if (signal !== "LEAN" && signal !== "STRONG") return { signal, out };
  if (!out.home.length && !out.away.length) return { signal, out };
  const parts: string[] = [];
  if (out.away.length) parts.push(`${teamNames?.away ?? "Away"}: ${out.away.map(describe).join(", ")}`);
  if (out.home.length) parts.push(`${teamNames?.home ?? "Home"}: ${out.home.map(describe).join(", ")}`);
  return {
    signal: "INJURY",
    note: `Key player out — ${parts.join("; ")}. The line likely already reflects this, so it isn't a play and isn't tracked.`,
    out,
  };
}
