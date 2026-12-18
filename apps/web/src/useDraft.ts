import { useEffect, useState } from 'react';

export type TaskFields = { title: string; object_code: string; instructions: string };
/** The key stands for one intention to create a task (P-01, A-02). */
export type Draft = { userId: string; key: string; fields: TaskFields };

const PREFIX = 'draft:';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const hasOnlyStrings = (v: unknown, names: string[]) =>
  isRecord(v) &&
  Object.keys(v).length === names.length &&
  names.every((name) => typeof v[name] === 'string');

/** Exactly the shape that `write` leaves; the fields go to the server as they are. */
function isDraft(v: unknown): v is Draft {
  return (
    isRecord(v) &&
    typeof v.userId === 'string' &&
    typeof v.key === 'string' &&
    UUID.test(v.key) &&
    hasOnlyStrings(v.fields, ['title', 'object_code', 'instructions'])
  );
}

/** What this user has typed, or null. The caller checks the rest of the shape. */
function readOwn(name: string, userId: string): Record<string, unknown> | null {
  try {
    const stored: unknown = JSON.parse(sessionStorage.getItem(name) ?? 'null');
    return isRecord(stored) && stored.userId === userId ? stored : null;
  } catch {
    return null;
  }
}

function read(name: string, userId: string): Draft | null {
  const draft = readOwn(name, userId);
  return isDraft(draft) ? draft : null;
}

function write(name: string, draft: Draft | { userId: string; reason: string }) {
  try {
    sessionStorage.setItem(name, JSON.stringify(draft));
  } catch {
    // storage is full or forbidden: the draft lives only while the form is open
  }
}

/** Called on every login: what another person typed in this tab must not be left behind. */
export function dropForeignDrafts(userId: string) {
  for (const name of Object.keys(sessionStorage)) {
    if (name.startsWith(PREFIX) && !readOwn(name, userId)) sessionStorage.removeItem(name);
  }
}

const reasonName = (slot: string) => `${PREFIX}reason:${slot}`;

/** The reason of one action on one record. It outlives everything but the success of the action. */
export function useReason(userId: string, slot: string) {
  const [reason, setReason] = useState(() => {
    const stored = readOwn(reasonName(slot), userId)?.reason;
    return typeof stored === 'string' ? stored : '';
  });
  const save = (next: string) => {
    write(reasonName(slot), { userId, reason: next });
    setReason(next);
  };
  return [reason, save] as const;
}
/** Removes the reason that was sent, but not one that has been typed since, here or by another user. */
export function forgetReason(userId: string, slot: string, sent: string) {
  const name = reasonName(slot);
  if (readOwn(name, userId)?.reason === sent) sessionStorage.removeItem(name);
}

/**
 * Fields and idempotency key of one form. They outlive a reload, a failed request and a new login
 * of the same user. `clear`, which the form calls after 200 or 201, removes them; the user can also
 * take a new key with `renewKey` or `restart`.
 */
export function useDraft(userId: string, slot: string, initial: TaskFields) {
  const name = PREFIX + slot;
  const [draft, setDraft] = useState<Draft>(
    () => read(name, userId) ?? { userId, key: crypto.randomUUID(), fields: initial },
  );
  // the key is kept from the moment the form opens
  // biome-ignore lint/correctness/useExhaustiveDependencies: later changes are written by `save`
  useEffect(() => write(name, draft), []);

  const save = (next: Draft) => {
    write(name, next); // before the request that uses it
    setDraft(next);
    return next;
  };
  return {
    draft,
    setField: (field: keyof TaskFields, value: string) =>
      save({ ...draft, fields: { ...draft.fields, [field]: value } }),
    /** A separate task: only on an explicit decision of the user. */
    renewKey: () => save({ ...draft, key: crypto.randomUUID() }),
    /** Forgets the text and takes a new key: also only on an explicit decision. */
    restart: () => save({ userId, key: crypto.randomUUID(), fields: initial }),
    /** Removes the draft that was sent, but not one that the user has changed since. */
    clear: (sent: Draft) => {
      if (JSON.stringify(read(name, userId)) === JSON.stringify(sent)) {
        sessionStorage.removeItem(name);
      }
    },
  };
}
