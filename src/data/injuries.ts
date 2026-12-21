// src/data/injuries.ts — loads a day's saved injury report (written by
// src/scripts/fetchInjuries.ts). Server-only (fs).
import fs from "node:fs";
import path from "node:path";
import type { InjuryReport } from "@/lib/injuryFlag";

export function injuriesFile(league: string, date: string): string {
  return path.join(process.cwd(), "src", "data", league, "injuries", `${date}.json`);
}

export function loadInjuryReport(league: string, date: string): InjuryReport | null {
  try {
    return JSON.parse(fs.readFileSync(injuriesFile(league, date), "utf-8")) as InjuryReport;
  } catch {
    return null;
  }
}
