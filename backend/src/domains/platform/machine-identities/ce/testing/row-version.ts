// The in-memory stores' stand-in for Postgres's xmin: a new value on every write to the row.
export const nextVersion = (version: string | null) => String(Number(version ?? 0) + 1);
