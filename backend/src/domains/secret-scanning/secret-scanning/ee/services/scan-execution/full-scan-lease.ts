import type { TFullScanLeaseCache } from "../dependencies";

// The resource's lease, as one run holds it.
export class FullScanLease {
  private isHeld = false;

  constructor(
    private readonly fullScanLeaseCache: TFullScanLeaseCache,
    private readonly owner: { resourceId: string; scanId: string }
  ) {}

  async acquireOrRenew(): Promise<boolean> {
    this.isHeld = await this.fullScanLeaseCache.acquire(this.owner);
    return this.isHeld;
  }

  async releaseIfHeld(): Promise<void> {
    if (this.isHeld) await this.fullScanLeaseCache.release(this.owner);
  }
}
