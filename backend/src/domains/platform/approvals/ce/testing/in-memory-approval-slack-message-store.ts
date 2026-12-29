import { ApprovalSlackMessage } from "../models/approval-slack-message";
import { TApprovalSlackMessageStore } from "../services/dependencies";
import { clone, InMemoryApprovalsState } from "./in-memory-approvals-state";

export class InMemoryApprovalSlackMessageStore implements TApprovalSlackMessageStore {
  constructor(private readonly state: InMemoryApprovalsState) {}

  private get rows() {
    return this.state.rows.slackMessages;
  }

  async create(message: ApprovalSlackMessage): Promise<void> {
    const record = message.toJSON();
    if (this.rows.has(record.id)) throw new Error(`Approval request slack message ${record.id} already exists`);
    this.rows.set(record.id, { ...clone(record), seq: this.state.nextSeq() });
  }

  async findById(id: string): Promise<ApprovalSlackMessage | null> {
    const row = this.rows.get(id);
    return row ? ApprovalSlackMessage.restore(clone(row)) : null;
  }

  async listByRequestIds({
    orgId,
    approvalRequestIds
  }: {
    orgId: string;
    approvalRequestIds: string[];
  }): Promise<ApprovalSlackMessage[]> {
    return [...this.rows.values()]
      .filter((row) => row.orgId === orgId && approvalRequestIds.includes(row.approvalRequestId))
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.seq - b.seq)
      .map((row) => ApprovalSlackMessage.restore(clone(row)));
  }

  async deleteById(id: string): Promise<void> {
    this.rows.delete(id);
  }
}
