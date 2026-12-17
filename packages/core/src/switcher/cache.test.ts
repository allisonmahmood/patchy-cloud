import { describe, expect, it } from "vitest";
import { arrive, forgetKept, readKept, writeKept } from "./cache.js";
import type { SwitcherList } from "./list.js";

/** A tab's storage, in memory, that can refuse like a full or denied one. */
const storage = (refuse = false) => {
  const items = new Map<string, string>();
  const fail = () => {
    if (refuse) throw new DOMException("No room", "QuotaExceededError");
  };
  return {
    items,
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    key: (index: number) => [...items.keys()][index] ?? null,
    getItem: (key: string) => (fail(), items.get(key) ?? null),
    setItem: (key: string, value: string) => (fail(), void items.set(key, value)),
    removeItem: (key: string) => (fail(), void items.delete(key))
  } satisfies Storage & { items: Map<string, string> };
};

const who = { viewer: "usr_ada", company: "cmp_harbor" };
const list: SwitcherList = {
  viewer: { id: "usr_ada", companyId: "cmp_harbor", role: "member" },
  company: { handle: "harbor", name: "Harbor Works" },
  whatsNewUnseen: 2,
  patches: [
    {
      id: "p1",
      name: "site-notes",
      title: "Site notes",
      tier: 2,
      mine: true,
      openedAt: "2026-11-06T10:00:00.000Z",
      score: 1.5
    }
  ],
  shared: [
    {
      id: "p9",
      company: { handle: "pine", name: "Pine Studio" },
      name: "moodboard",
      title: "",
      tier: 1
    }
  ]
};

describe("the switcher's entry", () => {
  it("keeps one viewer's list and pointers, and reads them back", () => {
    const tab = storage();
    writeKept(tab, { ...who, list, savedAt: 5, current: "p1", previous: "p9" });
    expect(tab.items.size).toBe(1);
    expect(readKept(tab, who)).toEqual({ ...who, list, savedAt: 5, current: "p1", previous: "p9" });
  });

  it("keeps the list when one icon comes from a newer release", () => {
    const tab = storage();
    const patches = [{ ...list.patches[0]!, icon: { glyph: "future" } }];
    const shared = [{ ...list.shared[0]!, icon: { glyph: "chart" } }];
    writeKept(tab, { ...who, list: { ...list, patches, shared }, savedAt: 5 });
    expect(readKept(tab, who).list).toEqual({ ...list, shared });
  });

  it("holds row metadata only", () => {
    const tab = storage();
    writeKept(tab, { ...who, list, savedAt: 5, current: "p1" });
    const stored = JSON.parse(tab.items.get("patchy.switcher")!);
    expect(Object.keys(stored).sort()).toEqual([
      "company",
      "current",
      "list",
      "savedAt",
      "v",
      "viewer"
    ]);
    expect(JSON.stringify(stored)).not.toMatch(/https?:|token|@/);
  });

  it("removes another viewer's or another company's entry, pointers and all", () => {
    const tab = storage();
    for (const other of [
      { ...who, viewer: "usr_ben" },
      { ...who, company: "cmp_pine" }
    ]) {
      writeKept(tab, { ...who, list, savedAt: 5, current: "p1", previous: "p0" });
      expect(readKept(tab, other)).toEqual(other);
      expect(tab.items.size).toBe(0);
    }
  });

  it("removes an entry whose list or pointers don't read back, rather than keep its pointers", () => {
    const tab = storage();
    const write = (entry: object) =>
      tab.items.set(
        "patchy.switcher",
        JSON.stringify({ v: 1, ...who, current: "p1", previous: "p0", ...entry })
      );
    for (const broken of [
      { list: { ...list, patches: [{ id: 3 }] }, savedAt: 5 },
      { list: { ...list, viewer: { ...list.viewer, id: "usr_ben" } }, savedAt: 5 },
      { list: { ...list, viewer: { ...list.viewer, companyId: "cmp_pine" } }, savedAt: 5 },
      { list, savedAt: "yesterday" },
      { list },
      { savedAt: 5 },
      { current: 7 }
    ]) {
      write(broken);
      expect(readKept(tab, who), JSON.stringify(broken)).toEqual(who);
      expect(tab.items.size, JSON.stringify(broken)).toBe(0);
    }
  });

  it("keeps pointers on their own, as before a first list lands", () => {
    const tab = storage();
    writeKept(tab, { ...who, current: "p1", previous: "p0" });
    expect(readKept(tab, who)).toEqual({ ...who, current: "p1", previous: "p0" });
    expect(tab.items.size).toBe(1);
  });

  it("removes an older version or unreadable JSON, and keeps nothing in refusing storage", () => {
    const tab = storage();
    tab.items.set("patchy.switcher", JSON.stringify({ v: 0, ...who, current: "p1" }));
    expect(readKept(tab, who)).toEqual(who);
    expect(tab.items.size).toBe(0);
    tab.items.set("patchy.switcher", "{");
    expect(readKept(tab, who)).toEqual(who);
    expect(tab.items.size).toBe(0);
    const full = storage(true);
    expect(() => writeKept(full, { ...who, list, savedAt: 5 })).not.toThrow();
    expect(readKept(full, who)).toEqual(who);
    expect(() => forgetKept(full)).not.toThrow();
    expect(readKept(undefined, who)).toEqual(who);
  });

  it("forgets everything at once", () => {
    const tab = storage();
    writeKept(tab, { ...who, list, savedAt: 5, current: "p1", previous: "p9" });
    forgetKept(tab);
    expect(readKept(tab, who)).toEqual(who);
  });

  it("moves the tab's patch to previous only when another patch's shell opens", () => {
    const start = { ...who, current: "p1", previous: "p0" };
    expect(arrive(start, "p1")).toBe(start);
    expect(arrive(start, "p2")).toEqual({ ...who, current: "p2", previous: "p1" });
    expect(arrive(who, "p2")).toEqual({ ...who, current: "p2", previous: undefined });
  });
});
