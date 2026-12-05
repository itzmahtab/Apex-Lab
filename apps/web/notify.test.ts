import { describe, expect, it } from "vitest";
import { dueSessions } from "./notify";

const qatar = {
  season: "2026", round: "22", raceName: "Qatar Grand Prix",
  Qualifying: { date: "2026-11-28", time: "18:00:00Z" }, date: "2026-11-29", time: "16:00:00Z",
};
const at = (iso: string) => Date.parse(iso);

describe("dueSessions", () => {
  it("fires at the 5-minute mark for Qualifying and Race", () => {
    expect(dueSessions([qatar], at("2026-11-28T17:55:00Z")).map((d) => d.id)).toEqual(["2026-22-Qualifying"]);
    expect(dueSessions([qatar], at("2026-11-29T15:55:00Z")).map((d) => d.id)).toEqual(["2026-22-Race"]);
  });
  it("stays quiet too early and after the start", () => {
    expect(dueSessions([qatar], at("2026-11-29T15:50:00Z"))).toEqual([]);
    expect(dueSessions([qatar], at("2026-11-29T16:00:30Z"))).toEqual([]);
  });
});
