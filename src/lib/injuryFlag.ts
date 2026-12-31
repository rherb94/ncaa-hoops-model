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
  if (!status) return false;
  const st = status.trim();
  // "Out - (1st Half)" means he plays most of the game: not out.
  if (/half/i.test(st)) return false;
  return /^(out|doubtful|suspended|suspension)/i.test(st);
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
 * STRONG) are touched, and only absences on the side the model would bet
 * count:
 *   • key player out on the PICKED team — the ratings overrate that team and
 *     the line has likely moved against it, so the "edge" is probably the
 *     injury → INJURY (not a play).
 *   • key player out on the OPPONENT — the ratings overrate the opponent and
 *     the model still likes our side, so the edge holds or grows → the play
 *     stands; the absence is noted.
 * Pick side follows the edge: edge < 0 → HOME, edge > 0 → AWAY.
 */
export function applyInjuryFlag(
  signal: string,
  report: InjuryReport | null | undefined,
  homeEspnTeamId: string | null | undefined,
  awayEspnTeamId: string | null | undefined,
  edge: number | null | undefined,
  teamNames?: { home?: string; away?: string }
): { signal: string; note?: string; out: { home: InjuredPlayer[]; away: InjuredPlayer[] } } {
  const out = {
    home: keyAbsences(report, homeEspnTeamId),
    away: keyAbsences(report, awayEspnTeamId),
  };
  if ((signal !== "LEAN" && signal !== "STRONG") || edge == null || edge === 0) return { signal, out };
  const pickHome = edge < 0;
  const pickedOut = pickHome ? out.home : out.away;
  const oppOut = pickHome ? out.away : out.home;
  const pickedName = (pickHome ? teamNames?.home : teamNames?.away) ?? "Picked team";
  const oppName = (pickHome ? teamNames?.away : teamNames?.home) ?? "Opponent";
  if (pickedOut.length) {
    return {
      signal: "INJURY",
      note:
        `Key player out on the side the model likes — ${pickedName}: ${pickedOut.map(describe).join(", ")}. ` +
        `The ratings still count that player and the line likely already reflects the absence, so this isn't a play and isn't tracked.`,
      out,
    };
  }
  if (oppOut.length) {
    return {
      signal,
      note: `${oppName} is missing ${oppOut.map(describe).join(", ")} — works in this pick's favor.`,
      out,
    };
  }
  return { signal, out };
}
