export type TAuditLogVolumeRecord = { rowCount: number };

// How many audit logs Postgres holds, and when that is enough to recommend moving them off it.
export class AuditLogVolume {
  static readonly WARNING_THRESHOLD = 350_000_000;

  // Growth past the last alert before alerting again.
  static readonly ALERT_ROW_INCREMENT = 10_000_000;

  private constructor(private readonly approximateRowCount: number) {}

  static restore(record: TAuditLogVolumeRecord): AuditLogVolume {
    return new AuditLogVolume(record.rowCount);
  }

  get rowCount(): number {
    return this.approximateRowCount;
  }

  get isOverWarningThreshold(): boolean {
    return this.approximateRowCount >= AuditLogVolume.WARNING_THRESHOLD;
  }

  // lastAlertedRowCount is 0 when no alert was sent within the alert key's lifetime.
  warrantsAlertSince(lastAlertedRowCount: number): boolean {
    if (!this.isOverWarningThreshold) return false;
    return !(
      lastAlertedRowCount > 0 && this.approximateRowCount < lastAlertedRowCount + AuditLogVolume.ALERT_ROW_INCREMENT
    );
  }

  toJSON(): TAuditLogVolumeRecord {
    return { rowCount: this.approximateRowCount };
  }
}
