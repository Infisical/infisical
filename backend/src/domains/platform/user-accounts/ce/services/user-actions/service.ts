import { TTransactionRunner } from "@app/domains/lib/transactions";

import { UserAction } from "../../models/user-action";
import { TUserActionStore, TUserActionStores } from "../dependencies";

export type TUserActionService = {
  // Idempotent: recording an action twice returns the first record.
  recordAction(input: { userId: string; action: string }): Promise<UserAction>;
  findAction(input: { userId: string; action: string }): Promise<UserAction | null>;
};

export class UserActionService implements TUserActionService {
  constructor(
    private readonly userActionStore: TUserActionStore,
    private readonly transactionRunner: TTransactionRunner<TUserActionStores>
  ) {}

  recordAction({ userId, action }: { userId: string; action: string }): Promise<UserAction> {
    return this.transactionRunner.run(async ({ stores }) => {
      const existing = await stores.userActionStore.find({ userId, action });
      return existing ?? stores.userActionStore.insert(UserAction.create({ userId, action }));
    });
  }

  findAction({ userId, action }: { userId: string; action: string }): Promise<UserAction | null> {
    return this.userActionStore.find({ userId, action });
  }
}
