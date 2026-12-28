import { TEmailDispatchMetrics } from "../services/dependencies";

export class FakeEmailDispatchMetrics implements TEmailDispatchMetrics {
  readonly requests: Parameters<TEmailDispatchMetrics["recordRequest"]>[0][] = [];

  readonly distinct: Parameters<TEmailDispatchMetrics["recordDistinct"]>[0][] = [];

  recordRequest(input: Parameters<TEmailDispatchMetrics["recordRequest"]>[0]): void {
    this.requests.push(input);
  }

  recordDistinct(input: Parameters<TEmailDispatchMetrics["recordDistinct"]>[0]): void {
    this.distinct.push(input);
  }
}
