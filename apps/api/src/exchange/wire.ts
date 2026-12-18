import { isStorable } from '../validation.js';

/** The largest body either side may send us. */
export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_ID_LENGTH = 200; // ids are indexed, and PostgreSQL limits the size of an index entry

export const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
/** Text that can be stored as it is. */
export const isText = (v: unknown): v is string =>
  typeof v === 'string' && v !== '' && isStorable(v);
export const isId = (v: unknown): v is string => isText(v) && v.length <= MAX_ID_LENGTH;

/** Returns undefined, which JSON cannot express, for bytes that are not UTF-8 or not JSON. */
export function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
}
