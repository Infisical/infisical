import isEqual from "lodash.isequal";

// A model over one table row that remembers which columns its methods set since the row was read. A save writes only
// those, so it cannot put back a column another request changed after this one read the row (a template rotation's
// issuer, a token's revocation).
export abstract class TrackedRecord<TRecord extends object> {
  private current: TRecord;

  private readonly setFields = new Set<keyof TRecord>();

  protected constructor(record: TRecord) {
    this.current = record;
  }

  protected get record(): Readonly<TRecord> {
    return this.current;
  }

  // The columns set since the row was read, with their new values.
  changes(): Partial<TRecord> {
    const changes: Partial<TRecord> = {};
    this.setFields.forEach((field) => {
      changes[field] = this.current[field];
    });
    return changes;
  }

  // An undefined value leaves its column alone, as a field left out of an edit does.
  protected set(values: Partial<TRecord>): void {
    (Object.keys(values) as (keyof TRecord)[]).forEach((field) => {
      const value = values[field];
      if (value === undefined) return;
      this.current = { ...this.current, [field]: value };
      this.setFields.add(field);
    });
  }

  // For values already merged with the row as read, such as an access token policy: only the columns whose value moved
  // count as set, so an edit of one of them does not rewrite the others.
  protected setWhereChanged(values: Partial<TRecord>): void {
    const moved: Partial<TRecord> = {};
    (Object.keys(values) as (keyof TRecord)[]).forEach((field) => {
      if (!isEqual(values[field], this.current[field])) moved[field] = values[field];
    });
    this.set(moved);
  }
}
