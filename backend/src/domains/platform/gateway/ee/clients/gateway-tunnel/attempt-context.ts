import { AsyncLocalStorage } from "node:async_hooks";

import { TGatewayAttempt, TGatewayAttemptContext } from "../../services/dependencies";

/**
 * A side channel rather than an error type, because providers rewrap whatever the gateway layer
 * throws and destroy any marker on the exception. Async-local so one attempt cannot see another's.
 */
export class GatewayAttemptContext implements TGatewayAttemptContext {
  private readonly storage = new AsyncLocalStorage<TGatewayAttempt>();

  run<T>(attempt: TGatewayAttempt, fn: () => Promise<T>): Promise<T> {
    return this.storage.run(attempt, fn);
  }

  markTransportFailure(): void {
    const attempt = this.storage.getStore();
    if (attempt) attempt.transportFailed = true;
  }

  /** Once any tunnel comes up the target may have been reached, so the attempt is not replayable. */
  markTunnelEstablished(): void {
    const attempt = this.storage.getStore();
    if (attempt) attempt.tunnelEstablished = true;
  }
}
