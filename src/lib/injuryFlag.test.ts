import { applyInjuryFlag, isKeyAbsence } from "./injuryFlag";
import type { InjuryReport } from "./injuryFlag";

const report: InjuryReport = {
  date: "2026-12-21",
  fetched_at: "2026-12-21T15:00:00Z",
  teams: {
    "150": { updated_at: "x", players: [
      { id: "1", name: "Star Guard", status: "Out", minutes: 31.2, points: 17.4, games: 11 },
      { id: "2", name: "Bench Big", status: "Out", minutes: 8, points: 2, games: 10 },
    ] },
    "153": { updated_at: "x", players: [
      { id: "3", name: "Season Ender", status: "Out", minutes: 0, points: 0, games: 0 },
      { id: "4", name: "Sore Ankle", status: "Day-To-Day", minutes: 30, points: 12, games: 11 },
    ] },
  },
};

describe("isKeyAbsence", () => {
  it("needs Out/Doubtful status, 20+ mpg and 3+ games", () => {
    expect(isKeyAbsence(report.teams["150"].players[0])).toBe(true);
    expect(isKeyAbsence(report.teams["150"].players[1])).toBe(false); // bench minutes
    expect(isKeyAbsence(report.teams["153"].players[0])).toBe(false); // out all season
    expect(isKeyAbsence(report.teams["153"].players[1])).toBe(false); // day-to-day
    expect(isKeyAbsence({ id: null, name: "x", status: "Doubtful", minutes: 25, games: 5 })).toBe(true);
  });
});

describe("applyInjuryFlag", () => {
  // team 150 has a key absence (Star Guard); 153 doesn't.
  it("flags a play when the key absence is on the side the model picks", () => {
    // home=150, edge<0 → picking HOME (150)
    const r = applyInjuryFlag("LEAN", report, "150", "153", -4, { home: "Home U", away: "Away St" });
    expect(r.signal).toBe("INJURY");
    expect(r.note).toContain("Star Guard");
    // away=150, edge>0 → picking AWAY (150)
    expect(applyInjuryFlag("STRONG", report, "153", "150", 6).signal).toBe("INJURY");
  });
  it("keeps the play when the key absence is on the opponent", () => {
    // home=150 injured, edge>0 → picking AWAY (153)
    const r = applyInjuryFlag("LEAN", report, "150", "153", 3.5, { home: "Home U", away: "Away St" });
    expect(r.signal).toBe("LEAN");
    expect(r.note).toContain("works in this pick's favor");
  });
  it("leaves non-plays and clean games alone", () => {
    expect(applyInjuryFlag("NONE", report, "150", "153", -1).signal).toBe("NONE");
    expect(applyInjuryFlag("CAUTION", report, "150", "153", -9).signal).toBe("CAUTION");
    expect(applyInjuryFlag("STRONG", report, "153", "999", -6).signal).toBe("STRONG");
    expect(applyInjuryFlag("STRONG", null, "150", "153", -6).signal).toBe("STRONG");
  });
});
