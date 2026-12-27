import type { TStreamDeliveryMetrics } from "../services/dependencies";

export class FakeStreamDeliveryMetrics implements TStreamDeliveryMetrics {
  deliveries: { provider: string; outcome: "success" | "failure"; seconds: number }[] = [];

  dropped: { streamId: string; provider: string | null; count: number }[] = [];

  recordDelivery = (params: { provider: string; outcome: "success" | "failure"; seconds: number }) => {
    this.deliveries.push(params);
  };

  recordDropped = (params: { streamId: string; provider: string | null; count: number }) => {
    this.dropped.push(params);
  };
}
