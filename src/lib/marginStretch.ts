// Early-season margin stretch (NCAAM spreads only).
//
// In November and December Torvik's ratings still lean heavily on preseason
// projections, so they understate how far apart teams are. In 2026-27 actual
// margins ran ~1.24x the model's neutral-court margin, and the market's lines
// sat at ~1.23x. Unstretched, the model underrated nearly every favorite and
// ~88% of plays were underdogs. Replaying the season (Nov 11 – Dec 8) with a
// 1.2x stretch cut losses from -11.7u to -8.4u and split plays roughly evenly
// between favorites and underdogs; a walk-forward fit (only earlier games)
// chose 1.20-1.25 on every date.
//
// The stretch applies to the margin before home court, and fades out as the
// ratings mature: 1.2 through Dec 15, linear down to 1.0 on Jan 10, then 1.0
// for the rest of the season. Re-check the fit before raising or extending it.

export const EARLY_STRETCH = 1.2;
const FULL_UNTIL = { month: 12, day: 15 }; // Dec 15
const TAPER_DAYS = 26;                      // Dec 15 -> Jan 10

/** ET calendar date (YYYY-MM-DD) for an ISO timestamp or date string. */
function etDate(when: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(when)) return when;
  const d = new Date(when);
  if (Number.isNaN(d.getTime())) return when.slice(0, 10);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(d);
}

/** Margin multiplier for a basketball game on this date (ISO time or YYYY-MM-DD). */
export function marginStretchFor(leagueId: string, when?: string | null): number {
  if (leagueId !== "ncaam" || !when) return 1;
  const date = etDate(when);
  const [y, m, d] = date.split("-").map(Number);
  if (!y || !m || !d) return 1;
  // Season runs Nov -> Apr. Nov 1 – Dec 15: full stretch.
  if (m === 11 || (m === 12 && d <= FULL_UNTIL.day)) return EARLY_STRETCH;
  // Dec 16 – Jan 10: taper. Days past Dec 15, counting into January.
  let past: number | null = null;
  if (m === 12) past = d - FULL_UNTIL.day;
  else if (m === 1) past = 31 - FULL_UNTIL.day + d;
  if (past !== null && past < TAPER_DAYS) {
    return Math.round((EARLY_STRETCH - ((EARLY_STRETCH - 1) * past) / TAPER_DAYS) * 1000) / 1000;
  }
  return 1;
}
