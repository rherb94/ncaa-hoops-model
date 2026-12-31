// src/data/availabilityReports.ts
//
// Official conference player availability reports, as published by HD
// Intelligence (the reporting provider behind theacc.com's and other
// conferences' availability pages). Reads the same public, unauthenticated
// endpoint those pages use: POST app.hdintelligence.com/api/get-publish-public
// { sport, organization, conference }. On days without reports it returns
// { _nextReportDate }. Reports cover conference games only.
//
// Each feed returns an object of reports; a report has footer.date (game date,
// YYYY-MM-DD) and games[] — one entry per team with teamName and rows[] of
// { name: "<jersey> <First Last>", status }. Conferences format their pages a
// little differently, so the parser walks the JSON for any { teamName, <array
// of { name, status }> } rather than assuming one exact shape.

const BASE = "https://app.hdintelligence.com";

// Conference codes as the reporting app itself uses them (from its code and
// confirmed against the live endpoint on 2026-12-31: ACC, SEC, MVC and
// American answered; the rest are listed in the app and tried each run — a
// 400 just means that code isn't valid and is logged, not fatal).
const CONFERENCES = [
  "ACC", "SEC", "B12", "BE", "A10", "MVC", "American", "MWC", "Pac 12", "WCC",
  "ASUN", "America East", "Big Sky", "Big South", "Big West", "CAA", "CUSA",
  "Horizon League", "Ivy League", "MAC", "Ohio Valley", "Patriot League",
  "SoCon", "Summit League", "Sun Belt", "WAC", "B10",
];
const SPORT = { mbb: "Men's Basketball", wbb: "Women's Basketball" } as const;

export type ReportedPlayer = { name: string; jersey: string | null; status: string };
export type TeamReport = {
  conference: string;
  teamName: string;
  /** The report's display name when it differs (e.g. "FAU" vs "Fla. Atlantic"). */
  displayName?: string | null;
  gameDate: string | null;
  reportType: string | null;
  players: ReportedPlayer[];
};

function splitName(raw: string): { name: string; jersey: string | null } {
  const parts = raw.trim().split(/\s+/);
  if (parts.length > 1 && /^#?\d{1,2}$/.test(parts[0])) {
    return { jersey: parts[0].replace("#", ""), name: parts.slice(1).join(" ") };
  }
  return { jersey: null, name: raw.trim() };
}

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped third-party JSON */
function collect(node: any, conference: string, ctx: { date: string | null; type: string | null }, out: TeamReport[]) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const x of node) collect(x, conference, ctx, out);
    return;
  }
  const next = {
    date: (typeof node.footer?.date === "string" ? node.footer.date : null) ?? ctx.date,
    type: (typeof node.ReportType === "string" ? node.ReportType : null) ?? ctx.type,
  };
  if (typeof node.teamName === "string") {
    const rows = Object.values(node).find(
      (v) => Array.isArray(v) && v.some((r: any) => r && typeof r.name === "string" && typeof r.status === "string")
    ) as any[] | undefined;
    if (rows) {
      out.push({
        conference,
        teamName: node.teamName,
        displayName: typeof node.teamDisplayName === "string" ? node.teamDisplayName : null,
        gameDate: next.date,
        reportType: next.type,
        players: rows
          .filter((r) => r && typeof r.name === "string" && r.name.trim())
          .map((r) => ({ ...splitName(r.name), status: String(r.status ?? "") })),
      });
      return;
    }
  }
  for (const v of Object.values(node)) collect(v, conference, next, out);
}
/* eslint-enable @typescript-eslint/no-explicit-any */

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped third-party JSON */
function firstRow(node: any): unknown {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node.rows) && node.rows.length) {
    const r = node.rows[0];
    return r && typeof r === "object"
      ? Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === "string" && v.length > 60 ? v.slice(0, 20) + "…" : v]))
      : r;
  }
  for (const v of Object.values(node)) {
    const hit = firstRow(v);
    if (hit) return hit;
  }
  return null;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

/** Team reports found anywhere in one feed's JSON. */
export function parseAvailabilityFeed(json: unknown, conference: string): TeamReport[] {
  const out: TeamReport[] = [];
  collect(json, conference, { date: null, type: null }, out);
  return out;
}

/** Team reports for games on `date` (YYYY-MM-DD) across all feeds. Never throws. */
export async function fetchAvailabilityReports(
  gender: "mbb" | "wbb",
  date: string,
  log: (msg: string) => void = () => {}
): Promise<TeamReport[]> {
  const all: TeamReport[] = [];
  const counts: string[] = [];
  let rowSampleLogged = false;
  await Promise.all(
    CONFERENCES.map(async (conference) => {
      try {
        const res = await fetch(`${BASE}/api/get-publish-public`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            "user-agent": "ncaam-model/1.0 (personal project)",
          },
          body: JSON.stringify({ sport: SPORT[gender], organization: conference, conference }),
        });
        if (!res.ok) {
          if (res.status !== 400) counts.push(`${conference} HTTP ${res.status}`);
          return; // 400 = not a valid code for this sport
        }
        const json = (await res.json()) as Record<string, unknown>;
        const found = parseAvailabilityFeed(json, conference);
        const today = found.filter((t) => !t.gameDate || t.gameDate === date);
        all.push(...today);
        const dates = [...new Set(found.map((t) => t.gameDate ?? "?"))].join("|");
        counts.push(`${conference} ${today.length}/${found.length}${dates ? ` [${dates}]` : ""}`);
        // Show one raw player row the first time, to confirm the row format.
        if (!rowSampleLogged) {
          const row = firstRow(json);
          if (row) {
            rowSampleLogged = true;
            log(`  sample report row (${conference}): ${JSON.stringify(row).slice(0, 300)}`);
          }
        }
      } catch (err) {
        counts.push(`${conference} error`);
        log(`  availability feed ${conference}: ${(err as Error)?.message ?? err}`);
      }
    })
  );
  log(`Availability reports (${gender}, ${date}): ${counts.sort().join(", ") || "no valid feeds"}`);
  return all;
}
