import { parseAvailabilityFeed } from "./availabilityReports";
import { isOutStatus } from "@/lib/injuryFlag";

// Shaped like the SEC feed the public page renders: an object of reports, each
// with footer.date and games[] of { teamName, rows: [{ name, status }] }.
const feed = {
  r1: {
    ReportType: "Gameday Report",
    publishDate: "2027-01-03",
    footer: { date: "2027-01-03", time: "12:00", location: "Tuscaloosa, AL" },
    games: [
      { teamName: "Alabama", rows: [
        { name: "3 Jane Guard", status: "Out" },
        { name: "11 Sam Wing", status: "Out - (1st Half)" },
        { name: "24 Al Big", status: "Questionable" },
      ] },
      { teamName: "Auburn", rows: [] },
      { teamName: "TBD", rows: [{ name: "0 Nobody", status: "Out" }] },
    ],
  },
  r2: { footer: { date: "2027-01-04" }, games: [{ teamName: "Kentucky", rows: [{ name: "Joe Forward", status: "Doubtful" }] }] },
};

describe("parseAvailabilityFeed", () => {
  const teams = parseAvailabilityFeed(feed, "SEC");
  it("finds every team with its game date and report type", () => {
    const bama = teams.find((t) => t.teamName === "Alabama")!;
    expect(bama.gameDate).toBe("2027-01-03");
    expect(bama.reportType).toBe("Gameday Report");
    expect(bama.players).toHaveLength(3);
    expect(teams.find((t) => t.teamName === "Kentucky")!.gameDate).toBe("2027-01-04");
  });
  it("splits the jersey number off the name", () => {
    const p = teams.find((t) => t.teamName === "Alabama")!.players[0];
    expect(p).toEqual({ jersey: "3", name: "Jane Guard", status: "Out" });
    expect(teams.find((t) => t.teamName === "Kentucky")!.players[0].jersey).toBeNull();
  });
});

describe("isOutStatus", () => {
  it("treats Out/Doubtful as out, first-half-only and the rest as not", () => {
    expect(isOutStatus("Out")).toBe(true);
    expect(isOutStatus("Doubtful")).toBe(true);
    expect(isOutStatus("Out - (1st Half)")).toBe(false);
    expect(isOutStatus("Questionable")).toBe(false);
    expect(isOutStatus("Game Time Decision")).toBe(false);
  });
});
