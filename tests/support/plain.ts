/** The only Latin words that a text for people may have. */
const ALLOWED = new Set(['ID']);

/** Technical words that no list of Latin ones can catch. */
const TECHNICAL = [
  /(?<![\w:№]|\d\.)[1-5]\d\d(?!\w|[.:]\d)/g, // bare HTTP codes
  /токен/gi,
];

export type Known = {
  /** Object codes, ids of the other side and texts written by people; they are removed first. */
  texts?: string[];
  /** Codes of the external system; each may stand next to its message as "(код …)" only. */
  codes?: string[];
};

/** Words that mean nothing to an operator; a text for people has none. */
export function technicalWords(text: string, { texts = [], codes = [] }: Known = {}): string[] {
  const labelled = codes.map((code) => `(код ${code})`);
  // the longest first: one known text may be a part of another
  const known = [...texts, ...labelled].sort((a, b) => b.length - a.length);
  const told = known.reduce((rest, part) => rest.replaceAll(part, ' '), text);
  const latin = told.match(/[a-z][a-z0-9_]*/gi) ?? [];
  return [
    ...latin.filter((word) => !ALLOWED.has(word)),
    ...TECHNICAL.flatMap((pattern) => told.match(pattern) ?? []),
  ];
}
