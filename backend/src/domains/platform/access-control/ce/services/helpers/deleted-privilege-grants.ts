import { TTransaction } from "@app/domains/lib/transactions";

// Runs in the transaction that deletes the privileges, with the approval grants they came from, so the grants close
// in the same commit as the access they recorded. Approvals registers it at startup: Access Control never imports
// Approvals (see "Approvals and Access Control share a transaction" in domains/AGENTS.md).
export type TPrivilegeGrantsDeletedHandler = (tx: TTransaction, grantIds: string[]) => Promise<void>;

export type TDeletedPrivilegeGrantsReporter = {
  report(grantIds: (string | null | undefined)[]): Promise<void>;
};

export class DeletedPrivilegeGrants {
  private handler: TPrivilegeGrantsDeletedHandler | null = null;

  register(handler: TPrivilegeGrantsDeletedHandler): void {
    if (this.handler) throw new Error("A handler for deleted privilege grants is already registered");
    this.handler = handler;
  }

  within(tx: TTransaction): TDeletedPrivilegeGrantsReporter {
    return { report: (grantIds) => this.report(tx, grantIds) };
  }

  private async report(tx: TTransaction, grantIds: (string | null | undefined)[]): Promise<void> {
    const ids = [...new Set(grantIds.filter((grantId): grantId is string => Boolean(grantId)))];
    if (!ids.length) return;
    // Deleting without closing the grants would leave them active with nothing behind them.
    if (!this.handler) throw new Error("No handler for deleted privilege grants is registered");
    await this.handler(tx, ids);
  }
}
