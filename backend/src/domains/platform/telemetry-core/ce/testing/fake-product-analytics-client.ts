/* eslint-disable class-methods-use-this */
import type { TCapturedEvent, TOrgGroupProperties, TProductAnalyticsClient } from "../services/dependencies";

export class FakeProductAnalyticsClient implements TProductAnalyticsClient {
  readonly captured: TCapturedEvent[] = [];

  readonly identified: { distinctId: string; properties: Record<string, unknown> }[] = [];

  readonly groups: TOrgGroupProperties[] = [];

  // How many group updates each flush sent.
  readonly flushedGroupCounts: number[] = [];

  isShutDown = false;

  flushError: Error | null = null;

  capture(event: TCapturedEvent): void {
    this.captured.push(event);
  }

  identify(person: { distinctId: string; properties: Record<string, unknown> }): void {
    this.identified.push(person);
  }

  setGroupProperties({ organizationId, properties }: TOrgGroupProperties): void {
    this.groups.push({ organizationId, properties });
  }

  async flush(): Promise<void> {
    if (this.flushError) throw this.flushError;
    this.flushedGroupCounts.push(this.groups.length - this.flushedGroupCounts.reduce((sum, count) => sum + count, 0));
  }

  onError(): () => void {
    return () => undefined;
  }

  isPermanentRefusal(): boolean {
    return false;
  }

  async shutdown(): Promise<void> {
    this.isShutDown = true;
  }
}
