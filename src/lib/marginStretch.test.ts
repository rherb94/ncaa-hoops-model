import { marginStretchFor } from "./marginStretch";

describe("marginStretchFor", () => {
  it("is 1.2 for NCAAM from Nov through Dec 15", () => {
    expect(marginStretchFor("ncaam", "2026-11-03")).toBe(1.2);
    expect(marginStretchFor("ncaam", "2026-12-15")).toBe(1.2);
  });
  it("tapers to 1.0 by Jan 10", () => {
    const dec28 = marginStretchFor("ncaam", "2026-12-28");
    expect(dec28).toBeLessThan(1.2);
    expect(dec28).toBeGreaterThan(1.0);
    expect(marginStretchFor("ncaam", "2027-01-10")).toBe(1);
    expect(marginStretchFor("ncaam", "2027-02-15")).toBe(1);
  });
  it("uses the ET date of an ISO start time", () => {
    // 11:30pm ET Dec 15 is already Dec 16 in UTC
    expect(marginStretchFor("ncaam", "2026-12-16T04:30:00Z")).toBe(1.2);
  });
  it("leaves other leagues alone", () => {
    expect(marginStretchFor("ncaaw", "2026-11-20")).toBe(1);
    expect(marginStretchFor("cfb", "2026-11-20")).toBe(1);
  });
});
