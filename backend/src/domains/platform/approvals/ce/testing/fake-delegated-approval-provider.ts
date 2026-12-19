/* eslint-disable class-methods-use-this */
import { TAppConnection } from "@app/domains/platform/app-connections/ce/module";

import {
  TDelegatedApprovalDecisionReadResult,
  TDelegatedApprovalDispatchInput,
  TDelegatedApprovalDispatchResult,
  TDelegatedApprovalProvider,
  TDelegatedApprovalReadDecisionInput
} from "../services/dependencies";

// Accepts every request and never decides. Use failDispatch / answerDecision (or set onDispatch / onFetchDecision)
// to change that. Every call is recorded.
export class FakeDelegatedApprovalProvider implements TDelegatedApprovalProvider {
  readonly dispatched: { input: TDelegatedApprovalDispatchInput; connection: TAppConnection }[] = [];

  readonly reads: { input: TDelegatedApprovalReadDecisionInput; connection: TAppConnection }[] = [];

  onDispatch: (input: TDelegatedApprovalDispatchInput) => Promise<TDelegatedApprovalDispatchResult> = async () => ({
    providerRequestId: "provider-record-1"
  });

  onFetchDecision: (input: TDelegatedApprovalReadDecisionInput) => Promise<TDelegatedApprovalDecisionReadResult> =
    async () => ({ status: "pending", reason: "No decision recorded yet." });

  failDispatch(error: Error) {
    this.onDispatch = async () => {
      throw error;
    };
  }

  answerDecision(result: TDelegatedApprovalDecisionReadResult) {
    this.onFetchDecision = async () => result;
  }

  dispatch = async (input: TDelegatedApprovalDispatchInput, connection: TAppConnection) => {
    this.dispatched.push({ input, connection });
    return this.onDispatch(input);
  };

  fetchDecision = async (input: TDelegatedApprovalReadDecisionInput, connection: TAppConnection) => {
    this.reads.push({ input, connection });
    return this.onFetchDecision(input);
  };
}
