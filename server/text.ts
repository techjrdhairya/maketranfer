// Text safety helpers: control, zero-width and bidi-override characters are how display names get faked.
// Built from numeric code points so no invisible characters live in the source file.
const RANGES: Array<[number, number]> = [
  [0x00, 0x1f], // C0 controls
  [0x7f, 0x9f], // DEL + C1 controls
  [0xad, 0xad], // soft hyphen
  [0x61c, 0x61c], // Arabic letter mark
  [0x180e, 0x180e], // Mongolian vowel separator
  [0x200b, 0x200f], // zero-width + direction marks
  [0x2028, 0x202f], // line/paragraph separators, bidi embeddings and overrides
  [0x2060, 0x206f], // word joiner, invisible operators, bidi isolates
  [0xfeff, 0xfeff], // BOM / zero-width no-break space
  [0xfff9, 0xfffc], // interlinear annotations, object replacement
];

const cls = '[' + RANGES.map(([a, b]) => (a === b ? String.fromCharCode(a) : `${String.fromCharCode(a)}-${String.fromCharCode(b)}`)).join('') + ']';
const ONE = new RegExp(cls);
const ALL = new RegExp(cls, 'g');

export const hasBadChars = (s: string) => ONE.test(s);
export const stripBadChars = (s: string) => s.replace(ALL, '');

// Look-alike letters (Cyrillic / Greek / digits) folded to Latin so "Мом" and "Mom" compare equal.
const FOLD: Record<string, string> = {
  а: 'a', в: 'b', с: 'c', е: 'e', н: 'h', і: 'i', ј: 'j', к: 'k', м: 'm', о: 'o', р: 'p', т: 't', у: 'y', х: 'x', ѕ: 's',
  α: 'a', β: 'b', ε: 'e', ι: 'i', κ: 'k', μ: 'm', ν: 'v', ο: 'o', ρ: 'p', τ: 't', υ: 'u', χ: 'x', γ: 'y',
  '0': 'o', '1': 'l', '|': 'l', '$': 's', '5': 's',
};
/** A comparison key for display names: invisible characters removed, NFKC, lower case, homoglyphs folded, spaces collapsed. */
export const skeleton = (s: string) =>
  Array.from(stripBadChars(s).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim())
    .map((c) => FOLD[c] || c)
    .join('');
