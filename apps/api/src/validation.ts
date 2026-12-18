const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);

/** PostgreSQL stores neither U+0000 nor a lone surrogate. */
export const isStorable = (text: string) =>
  !text.includes('\u0000') && !/\p{Surrogate}/u.test(text);
