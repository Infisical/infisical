import { TTransactionRunner } from "@app/domains/lib/transactions";

import { Session } from "../../models/session";
import { TSessionDevice, TSessionStores } from "../dependencies";

// Session writes on the caller's transaction, for legacy flows that sign a user in or revoke an OAuth client's
// sessions together with their own writes.
export type TSessionTransaction = {
  findOrCreateSession(device: TSessionDevice): Promise<Session>;
  revokeSessionsByUserAgent(userAgent: string): Promise<Session[]>;
};

export class SessionTransaction implements TSessionTransaction {
  constructor(private readonly transactionRunner: TTransactionRunner<TSessionStores>) {}

  findOrCreateSession(device: TSessionDevice): Promise<Session> {
    return this.transactionRunner.run(
      async ({ stores }) =>
        (await stores.sessionStore.findByDevice(device)) ?? (await stores.sessionStore.insert(device))
    );
  }

  revokeSessionsByUserAgent(userAgent: string): Promise<Session[]> {
    return this.transactionRunner.run(({ stores }) => stores.sessionStore.deleteByUserAgent(userAgent));
  }
}
