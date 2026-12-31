// src/data/availabilityReports.ts
//
// Official conference player availability reports, as published by HD
// Intelligence (the NCAA's and several conferences' reporting provider) on the
// public pages at par.hdintelligence-app.com — the same JSON those pages load,
// no key required. Required for conference games in these leagues; empty
// ("{}") on days with no conference games.
//
// Each feed returns an object of reports; a report has footer.date (game date,
// YYYY-MM-DD) and games[] — one entry per team with teamName and rows[] of
// { name: "<jersey> <First Last>", status }. Conferences format their pages a
// little differently, so the parser walks the JSON for any { teamName, <array
// of { name, status }> } rather than assuming one exact shape.

const BASE = "https://par.hdintelligence-app.com";

const FEEDS: Record<"mbb" | "wbb", Record<string, string>> = {
  mbb: {
    SEC: "/api/PV8l!c$3Cmbb",
    ACC: "/api/PV8l!c@Cmbb",
    "Big Ten": "/api/53PV8lI$h8!0mbb",
    "Big 12": "/api/53PV8lI$h8!2mbb",
    "Big East": "/api/53PV8lI$h8Embb",
    "Atlantic 10": "/api/53PV8lI$hA!0mbb",
    "Missouri Valley": "/api/53PV8lI$hmVcmbb",
    NCAA: "/api/ncaa-publish-mbb",
  },
  wbb: {
    SEC: "/api/PV8l!c$3Cwbb",
    ACC: "/api/PV8l!c@Cwbb",
    "Big Ten": "/api/53PV8lI$h8!0wbb",
    "Big 12": "/api/53PV8lI$h8!2wbb",
    "Big East": "/api/53PV8lI$h8Ewbb",
    "Atlantic 10": "/api/53PV8lI$hA!0wbb",
    "Missouri Valley": "/api/53PV8lI$hmVcwbb",
    NCAA: "/api/ncaa-publish-wbb",
  },
};

export type ReportedPlayer = { name: string; jersey: string | null; status: string };
export type TeamReport = {
  conference: string;
  teamName: string;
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
  for (const [conference, path] of Object.entries(FEEDS[gender])) {
    try {
      const res = await fetch(BASE + path, {
        headers: { accept: "application/json", "user-agent": "ncaam-model/1.0 (personal project)" },
      });
      if (!res.ok) {
        counts.push(`${conference} HTTP ${res.status}`);
        continue;
      }
      const text = await res.text();
      let json: unknown = null;
      try { json = JSON.parse(text); } catch { counts.push(`${conference} non-JSON(${text.length}b)`); continue; }
      const found = parseAvailabilityFeed(json, conference);
      const today = found.filter((t) => !t.gameDate || t.gameDate === date);
      all.push(...today);
      // today's teams / all teams found / bytes, plus the game dates seen — so an
      // empty feed can be told apart from a format the parser doesn't recognize.
      const dates = [...new Set(found.map((t) => t.gameDate ?? "?"))].slice(0, 4).join("|");
      counts.push(`${conference} ${today.length}/${found.length}/${text.length}b${dates ? ` [${dates}]` : ""}`);
      if (text.length > 20 && !found.length) log(`  ${conference} unparsed sample: ${text.slice(0, 300)}`);
    } catch (err) {
      counts.push(`${conference} error`);
      log(`  availability feed ${conference}: ${(err as Error)?.message ?? err}`);
    }
  }
  log(`Availability reports (${gender}, ${date}): ${counts.join(", ")}`);
  return all;
}
