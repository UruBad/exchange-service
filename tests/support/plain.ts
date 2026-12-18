const UUID = /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi;
/** The code of the external system itself stays next to its message, labelled like this. */
const LABELLED = /\(код [^()]*\)/g;

const TECHNICAL = [
  /[a-z0-9]+(?:_[a-z0-9]+)+/gi, // names of fields and codes
  /\b(?:E[A-Z]{4,}|NETWORK|TIMEOUT|HTTP)\b/g, // network codes
  /(?<![\w:№]|\d\.)[1-5]\d\d(?!\w|[.:]\d)/g, // bare HTTP codes
  /JSON/gi,
  /токен/gi,
];

/** Words that mean nothing to an operator; a text for people has none. */
export const technicalWords = (text: string): string[] => {
  const told = text.replace(UUID, '').replace(LABELLED, '');
  return TECHNICAL.flatMap((pattern) => told.match(pattern) ?? []);
};
