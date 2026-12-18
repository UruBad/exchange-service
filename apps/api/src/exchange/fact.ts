import { isStorable } from '../validation.js';

const STATUSES = ['accepted', 'running', 'succeeded', 'failed'] as const;
export type ExternalStatus = (typeof STATUSES)[number];
export type Result = { summary: string; reference: string };
export type Failure = { code: string; message: string };

/** The whole state of an operation as the external system reports it. */
export type Fact = {
  operationId: string;
  version: number;
  status: ExternalStatus;
  result: Result | null;
  error: Failure | null;
};
export type FactSource = 'send_response' | 'callback' | 'state_query' | 'reconciliation';
export type Disposition = 'applied' | 'stale' | 'duplicate' | 'conflict';

const MAX_VERSION = 2_147_483_647; // integer in PostgreSQL
const MAX_ID_LENGTH = 200; // ids are indexed, and PostgreSQL limits the size of an index entry

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === 'string' && v !== '' && isStorable(v);
const isAbsent = (v: unknown) => v === undefined || v === null;

/**
 * Reads the body every channel of the external system uses. Returns null if it cannot be trusted:
 * a required field is missing or wrong, or the outcome does not match the status.
 * Unknown fields are ignored and not kept.
 */
export function parseFact(input: unknown): Fact | null {
  if (!isObject(input)) return null;
  const { operation_id, version, result, error } = input;
  const status = STATUSES.find((s) => s === input.status);
  if (!isText(operation_id) || operation_id.length > MAX_ID_LENGTH || !status) return null;
  if (typeof version !== 'number' || !Number.isInteger(version)) return null;
  if (version < 1 || version > MAX_VERSION) return null;

  const fact: Fact = { operationId: operation_id, version, status, result: null, error: null };
  if (status === 'succeeded') {
    if (!isObject(result) || !isText(result.summary) || !isText(result.reference)) return null;
    fact.result = { summary: result.summary, reference: result.reference };
  } else if (!isAbsent(result)) return null;
  if (status === 'failed') {
    if (!isObject(error) || !isText(error.code) || !isText(error.message)) return null;
    fact.error = { code: error.code, message: error.message };
  } else if (!isAbsent(error)) return null;
  return fact;
}
