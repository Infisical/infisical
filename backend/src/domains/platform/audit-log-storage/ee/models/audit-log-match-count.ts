export type TAuditLogMatchCountRecord = { count: number; truncated: boolean };

// How many logs match a filter, up to a ceiling. Past it the caller gets the cap and `truncated`, which a page counter
// shows as "10,000+".
export class AuditLogMatchCount {
  static readonly CAP = 10_000;

  // How many rows a count reads at most: one past the cap tells a full window from a larger one.
  static readonly READ_LIMIT = AuditLogMatchCount.CAP + 1;

  private constructor(
    private readonly matchCount: number,
    private readonly isTruncated: boolean
  ) {}

  static readonly NONE = new AuditLogMatchCount(0, false);

  static restore(record: TAuditLogMatchCountRecord): AuditLogMatchCount {
    return new AuditLogMatchCount(record.count, record.truncated);
  }

  // `matched` is how many rows a query stopped at, at most READ_LIMIT.
  static fromMatched(matched: number): AuditLogMatchCount {
    if (matched > AuditLogMatchCount.CAP) return new AuditLogMatchCount(AuditLogMatchCount.CAP, true);
    return new AuditLogMatchCount(matched, false);
  }

  toJSON(): TAuditLogMatchCountRecord {
    return { count: this.matchCount, truncated: this.isTruncated };
  }
}
