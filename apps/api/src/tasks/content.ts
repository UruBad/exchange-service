import { createHash } from 'node:crypto';

export type Content = { title: string; object_code: string; instructions: string };

/** The form in which text is stored, measured and compared. */
export const normalizeText = (text: string) => text.normalize('NFC').trim();

// A JSON array keeps the field borders: moving text between fields changes the hash.
const sha256 = (fields: (string | null)[]) =>
  createHash('sha256').update(JSON.stringify(fields)).digest('hex');

const textFields = (c: Content) => [c.title, c.object_code, c.instructions].map(normalizeText);

/** What an idempotency key stands for: the same key with another hash is refused. */
export function contentHash(input: Content & { corrects_task_id?: string | null }): string {
  return sha256([...textFields(input), input.corrects_task_id?.toLowerCase() ?? null]);
}

/** What the "similar task" warning compares; the link to an original is not part of it. */
export function similarityHash(input: Content): string {
  return sha256(textFields(input));
}

/** Two int4 for an advisory lock on similar tasks of one author. */
export function similarityLockKey(authorId: string, input: Content): [number, number] {
  const hash = Buffer.from(sha256([authorId, similarityHash(input)]), 'hex');
  return [hash.readInt32BE(0), hash.readInt32BE(4)];
}
