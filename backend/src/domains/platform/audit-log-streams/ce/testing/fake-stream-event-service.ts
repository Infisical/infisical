import type { TStreamActivityTarget, TStreamEventPayload, TStreamEventService } from "../services/dependencies";

// Targets are whatever a test sets; enqueued rows are kept in order.
export class FakeStreamEventService implements TStreamEventService {
  targets: TStreamActivityTarget[] = [];

  readonly enqueued: { streamId: string; orgId: string; payload: TStreamEventPayload }[] = [];

  async listActivityTargets(orgId: string): Promise<TStreamActivityTarget[]> {
    return this.targets.filter((target) => target.orgId === orgId);
  }

  async enqueueStreamEvents(rows: { streamId: string; orgId: string; payload: TStreamEventPayload }[]): Promise<void> {
    this.enqueued.push(...rows);
  }
}
