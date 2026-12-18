// A row's version is Postgres's xmin: the id of the transaction that last wrote the row. Every UPDATE gives the row a
// new one, so a save that matches on the xmin it read is refused once anything else wrote the row in between (for
// SPIFFE that includes a login refreshing the cached bundle). Replicas carry the same xmin as the primary.
export const VERSION_COLUMN = "xmin";

// The columns to select or return for a row a model is built from.
export const WITH_VERSION = ["*", VERSION_COLUMN];

export type TVersionedRow = { xmin?: string | number | null };

// The version as the model carries it, without the system column.
export const takeVersion = <TRow extends TVersionedRow>(row: TRow) => {
  const { xmin, ...rest } = row;
  return { ...rest, version: xmin === undefined || xmin === null ? null : String(xmin) };
};
