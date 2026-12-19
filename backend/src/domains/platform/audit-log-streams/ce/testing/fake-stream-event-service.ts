import type { TStreamActivityTarget, TStreamEventRow, TStreamEventService } from "../services/dependencies";

// Targets are whatever a test sets; enqueued rows are kept in order.
export class FakeStreamEventService implements TStreamEventService {
  targets: TStreamActivityTarget[] = [];

  readonly enqueued: TStreamEventRow[] = [];

  async listActivityTargets(orgId: string): Promise<TStreamActivityTarget[]> {
    return this.targets.filter((target) => target.orgId === orgId);
  }

  async enqueueStreamEvents(rows: TStreamEventRow[]): Promise<void> {
    this.enqueued.push(...rows);
  }
}
