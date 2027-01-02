import type { TProductAnalyticsClientFactory } from "../services/dependencies";
import { FakeProductAnalyticsClient } from "./fake-product-analytics-client";

export class FakeProductAnalyticsClientFactory implements TProductAnalyticsClientFactory {
  readonly shared = new FakeProductAnalyticsClient();

  readonly immediate = new FakeProductAnalyticsClient();

  readonly range = new FakeProductAnalyticsClient();

  readonly groupBatches = new FakeProductAnalyticsClient();

  createShared = () => this.shared;

  createForRange = () => this.range;

  createForGroupBatches = () => this.groupBatches;

  createImmediate = () => this.immediate;
}
