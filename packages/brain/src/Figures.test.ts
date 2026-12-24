import { assert, it } from "@effect/vitest";
import { figuresOf, keptFigures } from "./Figures.js";

/** Whether a figure in one text is the same as one in the other. */
const shares = (a: string, b: string) => {
  const kept = keptFigures(b);
  return figuresOf(a).some((figure) => figure.same.some((key) => kept.includes(key)));
};
const written = (text: string) => figuresOf(text).map((figure) => figure.written);

it("finds the figures that tell where a text came from, and only those", () => {
  assert.deepStrictEqual(
    written(
      "Lotte closed €271k against a 300,000 EUR quota (4.2% up), see DEC-163 and REQ-2026-07: 11,400 texts to 231 clinics."
    ),
    ["€271k", "300,000 EUR", "4.2%", "DEC-163", "REQ-2026-07", "11,400"]
  );
  assert.deepStrictEqual(written("From note_abcdefghijklmnopqrstuvwx."), [
    "note_abcdefghijklmnopqrstuvwx"
  ]);
  // Dates, times, years, small numbers, names, and numbers in words are shared by chance.
  assert.deepStrictEqual(
    written(
      "On 2026-12-24 at 16:30, 30 June 2027, in 2025, 12 people from A-team waited 3 days for eleven thousand texts, v2.3."
    ),
    []
  );
});

it("knows one figure in every way people write it", () => {
  for (const [a, b] of [
    ["€2,340", "2.340 EUR"],
    ["€40k", "40,000 euros"],
    ["£40k", "40 000 GBP"],
    ["CZK 2.75M", "2,750,000 Kč"],
    ["$1.2 million", "USD 1,200,000"],
    ["€0.041", "0,041 €"],
    ["€45.50", "45,5 EUR"],
    ["7 %", "7 Percent"],
    ["8.125%", "8,125 %"],
    ["40 000,00 EUR", "€40,000"],
    ["€40 000,50", "40,000.50 euros"],
    ["eur 40k", "40,000 Euros"],
    ["$3 Million", "3m usd"],
    ["~3,400 pet owners", "3400 owners"],
    // A bare large number and the same amount of money are one figure.
    ["between 34,000 and 41,000 a year", "€34,000"],
    ["€34,000", "34 000 a year"]
  ] as const)
    assert.isTrue(shares(a, b), `${a} is ${b}`);
});

it("keeps different figures apart, the same number in another currency included", () => {
  for (const [a, b] of [
    ["129 Kč", "€129"],
    ["£40k", "€40,000"],
    ["€0.041", "€41"],
    ["€45k", "€45"],
    ["7%", "€7"],
    ["8.125%", "8125%"],
    ["€40 000,50", "€40,000"],
    ["DEC-163", "DEC-164"],
    ["€1,500", "€1.50"]
  ] as const)
    assert.isFalse(shares(a, b), `${a} is not ${b}`);
});
