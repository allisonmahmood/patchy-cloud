/**
 * The figures in a text: what tells which note it came from, such as an amount or a contract
 * code. A note keeps the ones it holds, so a save can be asked whether only narrower notes do.
 *
 * A figure is a currency amount, a percentage, a number of four digits or more or with a k, M or
 * bn, a code in capitals such as REQ-2026-07, or a note's id. Dates, times, years, small plain
 * numbers and words such as top-10 are not: too many notes share one by chance. Neither are
 * names, nor a figure written in words.
 */

export interface Figure {
  /** As the text writes it. */
  readonly written: string;
  /** What a note holding it keeps. */
  readonly kept: ReadonlyArray<string>;
  /** What another note keeps when it holds the same figure, however either writes it. */
  readonly same: ReadonlyArray<string>;
}

const NUMBER = String.raw`\d{1,3}(?:[.,]\d{3})+(?:[.,]\d+)?|\d{1,3}(?:[ \u00a0\u202f]\d{3})+(?:[.,]\d+)?(?![\d.,]*\d)|\d+(?:[.,]\d+)?|\.\d+`;
const CODES = "EUR|GBP|USD|CZK|CHF|PLN|SEK|NOK|DKK|HUF|RON|JPY|INR|CAD|AUD";
/** Every other way a currency is written; a code is its own name. */
const CURRENCIES: Readonly<Record<string, string>> = {
  "€": "EUR",
  euro: "EUR",
  euros: "EUR",
  "£": "GBP",
  pound: "GBP",
  pounds: "GBP",
  $: "USD",
  us$: "USD",
  dollar: "USD",
  dollars: "USD",
  c$: "CAD",
  ca$: "CAD",
  a$: "AUD",
  au$: "AUD",
  "¥": "JPY",
  yen: "JPY",
  "₹": "INR",
  kč: "CZK",
  zł: "PLN"
};
const TIMES: Readonly<Record<string, number>> = {
  k: 1e3,
  thousand: 1e3,
  m: 1e6,
  million: 1e6,
  bn: 1e9,
  billion: 1e9
};

const NOTE_ID = /\bnote_[a-z0-9]{24}\b/gu;
const CODE = /(?<![\w-])(?=[A-Z0-9-]*\d)[A-Z][A-Z0-9]{0,6}(?:-[A-Z0-9]+)+(?![\w-])/gu;
const DATE = /(?<!\d)(?:19|20)\d\d-[01]\d-[0-3]\d(?!\d)/gu;
const PERCENT = new RegExp(String.raw`(?<![\w.,])(${NUMBER})\s?(?:%|per ?cent\b)`, "giu");
/** Where a word ends, in any alphabet: the K of Kč isn't a thousand. */
const END = String.raw`(?![\p{L}\p{N}_])`;
/** A currency before its number: a code, a symbol, or both, such as CAD$. */
const BEFORE = String.raw`(?<!\p{L})(?:${CODES})\s?[€£$¥₹]?|(?<!\p{L})(?:Kč|(?:US|CA?|AU?)\$)|[€£$¥₹]`;
/** And after it, where a symbol before the next number is that one's. */
const AFTER = String.raw`(?:${CODES}|Kč|zł|euros?|pounds?|dollars?|yen)${END}|[€£$¥₹](?!\s?\d)`;
const AMOUNT = new RegExp(
  String.raw`(?:(?<before>${BEFORE})\s?|(?<![\w.,]))(?<number>${NUMBER})` +
    String.raw`(?:\s?(?<word>thousand|million|billion)${END}|(?<apart>\s)?(?<times>k|m|bn)(?=${AFTER}|${END}))?` +
    String.raw`(?:\s?(?<after>${AFTER})|(?![.,]\d)${END})`,
  "giu"
);

/**
 * One spelling for a number: 12,480, 12.480 and 12 480 are 12480, and 0,036 is 0.036. A mark that
 * stands alone before three digits makes a thousand, except where `fraction` says it can't.
 */
const plain = (number: string, times: number, fraction = times > 1 || /\s/u.test(number)) => {
  const digits = number.replace(/\s/gu, "");
  const marks = [...digits.matchAll(/[.,]/gu)];
  const last = marks.at(-1);
  // The last mark is a decimal point when it differs from the ones before it, or when it stands
  // alone and what follows isn't three digits that make a thousand.
  const decimal =
    last !== undefined &&
    (marks.length > 1
      ? new Set(marks.map(([mark]) => mark)).size > 1
      : fraction || digits.length - last.index !== 4 || /^[0.]/u.test(digits));
  const whole = decimal ? digits.slice(0, last.index) : digits;
  const part = decimal ? digits.slice(last.index + 1) : "";
  const value = Number(`${whole.replace(/[.,]/gu, "")}.${part || "0"}`) * times;
  return Number(value.toPrecision(15));
};

/** Every figure in a text, each once, in the order they stand. */
export const figuresOf = (text: string): ReadonlyArray<Figure> => {
  const found = new Map<string, Figure & { readonly at: number }>();
  let left = text;
  // What one pattern takes, the next no longer sees, so a code's digits aren't also a number.
  const take = (
    pattern: RegExp,
    figure: (match: RegExpExecArray) => Omit<Figure, "written"> | null
  ) => {
    for (const match of [...left.matchAll(pattern)]) {
      const forms = figure(match);
      const written = match[0].trim();
      const [key = written] = forms?.kept ?? [];
      if (forms !== null && !found.has(key)) found.set(key, { written, ...forms, at: match.index });
      if (forms !== null || pattern === DATE)
        left =
          left.slice(0, match.index) +
          " ".repeat(match[0].length) +
          left.slice(match.index + match[0].length);
    }
  };
  const same = (key: string) => ({ kept: [key], same: [key] });
  take(NOTE_ID, ([id]) => same(id));
  take(CODE, ([code]) => same(code));
  take(DATE, () => null);
  take(PERCENT, ([, number = ""]) => same(`${plain(number, 1, true)}%`));
  take(AMOUNT, ({ groups = {} }) => {
    const { before, number = "", word, apart, times, after } = groups;
    const money = (before ?? after)?.toLowerCase();
    // €40 k is forty thousand, but 40 m of cable is forty.
    const scale = word ?? (money === undefined && apart !== undefined ? undefined : times);
    const value = plain(number, TIMES[scale?.toLowerCase() ?? ""] ?? 1);
    const large = value >= 1_000;
    if (money === undefined)
      return !large || (/^(?:19|20)\d\d$/u.test(number) && scale === undefined)
        ? null
        : { kept: [`${value}`], same: [`${value}`, `*:${value}`] };
    const amount = `${CURRENCIES[money] ?? money.slice(0, 3).toUpperCase()}:${value}`;
    // A large amount also matches the bare number, but never the same number of another currency.
    return large ? { kept: [amount, `*:${value}`], same: [amount, `${value}`] } : same(amount);
  });
  return [...found.values()]
    .sort((a, b) => a.at - b.at)
    .map(({ written, kept, same }) => ({ written, kept, same }));
};

/** What a note with this text keeps of its figures. */
export const keptFigures = (text: string) => [
  ...new Set(figuresOf(text).flatMap((figure) => figure.kept))
];
