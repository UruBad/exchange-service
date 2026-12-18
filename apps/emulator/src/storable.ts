/** PostgreSQL cannot store U+0000, and a lone surrogate would be silently replaced. */
export const isStorable = (text: string) => !text.includes('\0') && !/\p{Surrogate}/u.test(text);
