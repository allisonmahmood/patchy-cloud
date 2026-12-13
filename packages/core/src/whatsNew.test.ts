import { describe, expect, it } from "vitest";
import {
  type Change,
  type Line,
  type Need,
  patchChangesBetween,
  type Release,
  releases,
  shownBy
} from "./whatsNew.js";

// The deploying agent edits the release list by hand; these are the rules a seen marker relies on.
describe("What's new releases", () => {
  it("number releases one above the last, newest first, never skipping or reusing an id", () => {
    expect(releases.map((release) => release.id)).toEqual(
      releases.map((_, index) => releases.length - index)
    );
  });

  it("date each release on a real day, never before the one under it", () => {
    for (const [index, release] of releases.entries()) {
      expect(release.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(new Date(`${release.date}T00:00:00Z`).toISOString().slice(0, 10)).toBe(release.date);
      expect(release.date >= (releases[index + 1]?.date ?? "")).toBe(true);
    }
  });

  it("record the full commit each release was written through, once", () => {
    for (const release of releases) expect(release.through).toMatch(/^[0-9a-f]{40}$/);
    expect(new Set(releases.map((release) => release.through)).size).toBe(releases.length);
  });

  it("give every release something to say, and every change its words and PRs", () => {
    for (const release of releases) {
      expect(release.changes.length + release.behindTheScenes.length).toBeGreaterThan(0);
      for (const change of release.changes) {
        expect(change.title.trim()).not.toBe("");
        expect(change.detail.trim()).not.toBe("");
        expect(change.prs.length).toBeGreaterThan(0);
        for (const pr of change.prs) expect(Number.isSafeInteger(pr) && pr > 0).toBe(true);
      }
      for (const line of release.behindTheScenes)
        expect((typeof line === "string" ? line : line.text).trim()).not.toBe("");
      for (const line of release.patchChanges) expect(line.trim()).not.toBe("");
    }
  });

  it("show a deployment only what it meets the needs of, each change at its own place", () => {
    const change = (title: string, needs?: ReadonlyArray<Need>): Change => ({
      kind: "New",
      title,
      detail: title,
      prs: [1],
      ...(needs === undefined ? {} : { needs })
    });
    const release = (
      id: number,
      changes: ReadonlyArray<Change>,
      behindTheScenes: ReadonlyArray<Line> = []
    ): Release => ({
      id,
      date: "2026-12-01",
      through: String(id).repeat(40),
      changes,
      behindTheScenes,
      patchChanges: []
    });
    const everyone = change("Everyone's");
    const list = [
      release(3, [change("Clerk's", ["allowsClerk"]), everyone]),
      release(
        2,
        [change("Clerk's", ["allowsClerk"])],
        [{ text: "Clerk's", needs: ["allowsClerk"] }]
      ),
      release(1, [], ["Everyone's", { text: "Patchy's team's", needs: ["reachesPatchysTeam"] }])
    ];
    expect(shownBy(list, (need) => need !== "allowsClerk")).toEqual([
      { id: 3, date: "2026-12-01", changes: [{ n: 1, change: everyone }], behindTheScenes: [] },
      { id: 1, date: "2026-12-01", changes: [], behindTheScenes: ["Everyone's", "Patchy's team's"] }
    ]);
    expect(shownBy(list, () => true).map(({ id }) => id)).toEqual([3, 2, 1]);
  });

  it("give a refresh the patch changes of the releases it crosses, oldest first", () => {
    const of = (id: number) => releases.find((release) => release.id === id)!.patchChanges;
    expect(patchChangesBetween(29, 31)).toEqual([
      ...of(30).map((change) => ({ release: 30, change })),
      ...of(31).map((change) => ({ release: 31, change }))
    ]);
    expect(patchChangesBetween(31, 31)).toEqual([]);
    expect(patchChangesBetween(31, 29)).toEqual([]);
  });
});
