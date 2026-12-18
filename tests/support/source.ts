import { readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const ROOT = resolve(import.meta.dirname, '../..');

/** Stands for `${…}` in a template: what comes there is not known from the source. */
export const HOLE = '\u0001';

export type Source = {
  /** From the root of the repository. */
  path: string;
  /** Every string of the code, a template in one piece; none of the comments. */
  strings: string[];
  /** What it imports, in any way that names the module with a string. */
  imports: string[];
};

type Node = { type: string; [key: string]: unknown };
type Parser = {
  parseSync(name: string, text: string): { program: Node; errors: { message: string }[] };
};
// the parser of the bundler that builds the web app
const vite = createRequire(join(ROOT, 'apps/web/package.json')).resolve('vite');
const { parseSync } = (await import(pathToFileURL(vite).href)) as Parser;

const isNode = (v: unknown): v is Node =>
  typeof v === 'object' && v !== null && typeof (v as Node).type === 'string';

/** Text of a string, of a template, or of both joined with "+"; null for anything else. */
function textOf(node: unknown): string | null {
  if (!isNode(node)) return null;
  if (node.type === 'Literal') return typeof node.value === 'string' ? node.value : null;
  if (node.type === 'TemplateLiteral') {
    const quasis = node.quasis as { value: { cooked: string | null; raw: string } }[];
    const expressions = node.expressions as unknown[];
    return quasis
      .map(({ value }, i) => {
        const hole = i < expressions.length ? (textOf(expressions[i]) ?? HOLE) : '';
        return (value.cooked ?? value.raw) + hole;
      })
      .join('');
  }
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const [left, right] = [textOf(node.left), textOf(node.right)];
    return left === null && right === null ? null : (left ?? HOLE) + (right ?? HOLE);
  }
  return null;
}

/** The expressions of a text that are not text themselves. */
function holesOf(node: Node): Node[] {
  if (textOf(node) === null) return [node];
  if (node.type === 'TemplateLiteral') return (node.expressions as Node[]).flatMap(holesOf);
  if (node.type === 'BinaryExpression')
    return [node.left, node.right].flatMap((n) => holesOf(n as Node));
  return [];
}

export function parseSource(path: string, text: string): Source {
  const { program, errors } = parseSync(path, text);
  if (errors.length > 0) throw new Error(`${path}: ${errors[0]?.message}`);
  const strings: string[] = [];
  const imports: string[] = [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (typeof value !== 'object' || value === null) return;
    const node = value as Node;
    if (/^(Import|Export).*(Declaration|Expression)$|^TSImportType$/.test(node.type)) {
      const from = textOf(node.source ?? node.argument);
      if (from !== null) imports.push(from);
    }
    if (node.type === 'CallExpression') {
      const { name } = node.callee as { name?: string };
      const from = textOf((node.arguments as unknown[])[0]);
      if (name === 'require' && from !== null) imports.push(from);
    }
    const text = isNode(node) ? textOf(node) : null;
    if (text !== null) strings.push(text);
    // a joined text is one string, not one more for each part; what fills its holes is visited
    else for (const inner of Object.values(node)) visit(inner);
    if (text !== null) for (const hole of holesOf(node)) visit(hole);
  };
  visit(program);
  return { path, strings, imports };
}

/** All code under a directory of the repository, tests and builds aside. */
export async function readSources(dir: string): Promise<Source[]> {
  const names = await readdir(join(ROOT, dir), { recursive: true });
  const code = names.filter(
    (name) => /\.[cm]?[jt]sx?$/.test(name) && !/(^|\/)(node_modules|dist)\//.test(name),
  );
  return Promise.all(
    code.map(async (name) => {
      const path = relative(ROOT, join(ROOT, dir, name));
      return parseSource(path, await readFile(join(ROOT, path), 'utf8'));
    }),
  );
}

const IDENTIFIER = `"?[a-z_][a-z0-9_]*"?`;

/**
 * Names on the left of "=" in the SET clause that the text begins with. HOLE is among them if the
 * clause has a computed part, or if the text ends before the clause does: more may be added to it.
 */
function assigned(sql: string): string[] {
  const names: string[] = [];
  let parentheses = 0;
  let cases = 0;
  let item = '';
  let previous = '';
  let ended = false;
  const take = () => {
    const left = /^\s*\(?([^=]*?)\)?\s*=/.exec(item)?.[1];
    // a part that assigns nothing cannot be read, and what cannot be read is not trusted
    names.push(...(left === undefined ? [HOLE] : left.split(',')).map((n) => n.trim()));
    item = '';
  };
  for (const [token] of sql.matchAll(/[(),;]|[^\s(),;]+|\s+/g)) {
    if (token === '(') parentheses++;
    if (token === ')') parentheses--;
    if (token === 'case') cases++;
    if (token === 'end') cases--;
    const top = parentheses === 0 && cases === 0;
    ended =
      parentheses < 0 || // of a statement inside WITH
      (top && /^(;|where|returning|when)$/.test(token)) ||
      (top && token === 'from' && previous !== 'distinct');
    if (ended) break;
    if (token.includes(HOLE)) names.push(HOLE);
    if (top && token === ',') take();
    else item += token;
    if (token.trim()) previous = token;
  }
  take();
  return ended ? names : [...names, HOLE];
}

/**
 * The columns that SQL in a string writes to a table, by UPDATE, INSERT, ON CONFLICT or MERGE.
 * HOLE among them means that the source does not tell: a computed table, column or clause.
 */
export function writtenColumns(text: string, table: string): string[] {
  const sql = text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/\s+/g, ' ')
    .toLowerCase();
  const columns: string[] = [];
  const isTable = (name: string | undefined) => {
    const plain = (name ?? '').replaceAll('"', '').replace(/^public\./, '');
    return plain === table || plain.includes(HOLE);
  };
  const name = `((?:${IDENTIFIER}\\.)?(?:${IDENTIFIER}|${HOLE})[a-z0-9_${HOLE}]*)`;

  const update = new RegExp(`(?<!\\bfor |\\bkey |\\bdo )\\bupdate (?:only )?${name}`, 'g');
  for (const match of sql.matchAll(update)) {
    if (!isTable(match[1])) continue;
    const set = /^[^=]*? set /.exec(sql.slice(match.index + match[0].length));
    const from = match.index + match[0].length + (set?.[0].length ?? 0);
    columns.push(...(set ? assigned(sql.slice(from)) : [HOLE]));
  }
  for (const match of sql.matchAll(new RegExp(`\\b(insert|merge) into ${name}`, 'g'))) {
    if (!isTable(match[2])) continue;
    const rest = sql.slice(match.index + match[0].length);
    const list = /^(?: as [a-z_]+)? ?\(([^()]*)\)/.exec(rest)?.[1];
    if (match[1] === 'insert') columns.push(...(list?.split(',') ?? [HOLE]).map((n) => n.trim()));
    // the next statement of the same text may be read as a part of this one, which is harmless
    for (const set of rest.matchAll(/\bupdate set /g)) {
      const from = match.index + match[0].length + set.index + set[0].length;
      columns.push(...assigned(sql.slice(from)));
    }
  }
  return columns.map((c) => c.replaceAll('"', '').replace(/^.*\./, ''));
}
