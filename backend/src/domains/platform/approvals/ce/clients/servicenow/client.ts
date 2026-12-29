import { AxiosRequestConfig } from "axios";
import { UnrecoverableError } from "bullmq";

import { ExternalSystemError } from "@app/domains/lib/errors";
import {
  AppConnectionProvider,
  TAppConnection,
  TServiceNowConnection
} from "@app/domains/platform/app-connections/ce/module";
import { logger } from "@app/lib/logger";
import { safeRequest } from "@app/lib/validator/safe-request";

import {
  DelegatedApprovalCallbackEvent,
  DelegatedApprovalDecision,
  DelegatedApprovalPolicyType
} from "../../models/delegated-enums";
import { ApprovalPolicyType } from "../../models/enums";
import {
  TDelegatedApprovalDecisionReadResult,
  TDelegatedApprovalDispatchDetails,
  TDelegatedApprovalDispatchInput,
  TDelegatedApprovalDispatchResult,
  TDelegatedApprovalProvider,
  TDelegatedApprovalReadDecisionInput
} from "../../services/dependencies";
import {
  SERVICENOW_ACCESS_REQUEST_PATH,
  SERVICENOW_DISPATCH_MAX_CONTENT_LENGTH,
  SERVICENOW_DISPATCH_TIMEOUT_MS,
  SERVICENOW_PERMISSIONS_MAX_CHARS
} from "./constants";
import { ServiceNowDecision, ServiceNowRequestOperation, ServiceNowRequestType } from "./enums";
import { toLoggedServiceNowRequestError, unwrapServiceNowResult } from "./errors";
import {
  ServiceNowAccessRequestPayloadSchema,
  ServiceNowAccessRequestResponseSchema,
  ServiceNowAccessResponseRecordSchema
} from "./schemas";
import { TServiceNowAccessRequestOutcome, TServiceNowAccessRequestPayload } from "./types";

export class ServiceNowApprovalClient implements TDelegatedApprovalProvider {
  // eslint-disable-next-line class-methods-use-this
  async dispatch(
    input: TDelegatedApprovalDispatchInput,
    connection: TAppConnection
  ): Promise<TDelegatedApprovalDispatchResult> {
    ServiceNowApprovalClient.assertConnection(connection);

    const { instanceUrl } = connection.credentials;
    const payload = ServiceNowApprovalClient.buildAccessRequestPayload(input);

    let status: number;
    let data: unknown;
    try {
      const response = await safeRequest.post<unknown>(
        `${instanceUrl}${SERVICENOW_ACCESS_REQUEST_PATH}`,
        payload,
        ServiceNowApprovalClient.buildRequestConfig(connection.credentials, {
          headers: { "Content-Type": "application/json" },
          validateStatus: (code) => (code >= 200 && code < 300) || code === 409
        })
      );
      status = response.status;
      data = response.data;
    } catch (error) {
      throw toLoggedServiceNowRequestError(error, {
        instanceUrl,
        connectionId: connection.id,
        operation: ServiceNowRequestOperation.Dispatch,
        action: "Failed to send delegated approval request to ServiceNow",
        delegatedRequestId: input.delegatedRequestId,
        approvalRequestId: input.approvalRequestId
      });
    }

    const outcome = ServiceNowApprovalClient.parseAccessRequestResponse(status, data);

    if (outcome.duplicate) {
      logger.warn(
        `ServiceNow already held a record for this delegated approval request from an earlier attempt [delegatedRequestId=${input.delegatedRequestId}] [approvalRequestId=${input.approvalRequestId}] [sysId=${outcome.sysId}]`
      );
    }

    if (!outcome.recordNumber) {
      logger.warn(
        `ServiceNow did not return a record number for this delegated approval request [delegatedRequestId=${input.delegatedRequestId}] [approvalRequestId=${input.approvalRequestId}] [sysId=${outcome.sysId}]`
      );
      return { providerRequestId: outcome.sysId };
    }

    return {
      providerRequestId: outcome.sysId,
      providerDetails: { type: DelegatedApprovalPolicyType.ServiceNow, recordNumber: outcome.recordNumber }
    };
  }

  // eslint-disable-next-line class-methods-use-this
  async fetchDecision(
    input: TDelegatedApprovalReadDecisionInput,
    connection: TAppConnection
  ): Promise<TDelegatedApprovalDecisionReadResult> {
    ServiceNowApprovalClient.assertConnection(connection);

    const { instanceUrl } = connection.credentials;

    let data: unknown;
    try {
      const response = await safeRequest.get<unknown>(
        `${instanceUrl}${SERVICENOW_ACCESS_REQUEST_PATH}/${encodeURIComponent(input.providerRequestId)}`,
        ServiceNowApprovalClient.buildRequestConfig(connection.credentials)
      );
      data = response.data;
    } catch (error) {
      throw toLoggedServiceNowRequestError(error, {
        instanceUrl,
        connectionId: connection.id,
        operation: ServiceNowRequestOperation.Read,
        action: "Failed to read the delegated approval decision from ServiceNow",
        delegatedRequestId: input.delegatedRequestId,
        approvalRequestId: input.approvalRequestId
      });
    }

    return ServiceNowApprovalClient.parseDecision(data);
  }

  private static assertConnection(connection: TAppConnection): asserts connection is TServiceNowConnection {
    if (connection.app !== AppConnectionProvider.ServiceNow) {
      throw new UnrecoverableError(`App Connection with ID '${connection.id}' is not a ServiceNow Connection.`);
    }
  }

  private static buildRequestConfig(
    { username, password }: TServiceNowConnection["credentials"],
    overrides: Partial<AxiosRequestConfig> = {}
  ): AxiosRequestConfig {
    return {
      auth: { username, password },
      timeout: SERVICENOW_DISPATCH_TIMEOUT_MS,
      maxContentLength: SERVICENOW_DISPATCH_MAX_CONTENT_LENGTH,
      "axios-retry": { retries: 0 },
      ...overrides,
      headers: { Accept: "application/json", ...overrides.headers }
    };
  }

  private static toOptionalText(value: string | null | undefined) {
    const text = value?.trim() ?? "";
    return text || null;
  }

  private static buildRequestTypeFields(details: TDelegatedApprovalDispatchDetails) {
    switch (details.policyType) {
      case ApprovalPolicyType.SecretAccess:
        return {
          event: DelegatedApprovalCallbackEvent.SecretsManagementAccessRequest,
          request_type: ServiceNowRequestType.SecretAccess,
          environment: details.environment,
          secret_path: details.secretPath,
          permissions: details.permissions,
          is_temporary: details.isTemporary,
          ...(details.isTemporary && details.temporaryRange ? { temporary_range: details.temporaryRange } : {})
        };
      default: {
        const { policyType } = details as { policyType: string };
        throw new UnrecoverableError(`ServiceNow cannot review '${policyType}' requests.`);
      }
    }
  }

  static buildAccessRequestPayload(input: TDelegatedApprovalDispatchInput): TServiceNowAccessRequestPayload {
    const parsed = ServiceNowAccessRequestPayloadSchema.safeParse({
      request_id: input.approvalRequestId,
      callback_url: input.callback.url,
      callback_token: input.callback.token,
      product_type: input.productType,
      ...(input.project ? { project_id: input.project.id, project_name: input.project.name } : {}),
      requestor_email: input.requester.email,
      ...(input.requester.name ? { requestor_name: input.requester.name } : {}),
      ...(input.justification ? { justification: input.justification } : {}),
      ...ServiceNowApprovalClient.buildRequestTypeFields(input.details)
    });

    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");
      throw new UnrecoverableError(
        `The request does not meet what the Infisical Approvals ServiceNow application accepts (${issues}).`
      );
    }

    return parsed.data;
  }

  static parseAccessRequestResponse(status: number, data: unknown): TServiceNowAccessRequestOutcome {
    const parsed = ServiceNowAccessRequestResponseSchema.safeParse(unwrapServiceNowResult(data));
    const sysId = parsed.success ? parsed.data.sys_id : null;
    const recordNumber = parsed.success ? ServiceNowApprovalClient.toOptionalText(parsed.data.request_number) : null;

    if (status === 409) {
      if (!sysId) {
        throw new UnrecoverableError(
          "ServiceNow reported that it already holds this request but did not return the record ID."
        );
      }
      return { sysId, recordNumber, duplicate: true };
    }

    if (!sysId) {
      throw new ExternalSystemError({
        message: "ServiceNow accepted the request but returned a response without the record ID."
      });
    }

    return { sysId, recordNumber, duplicate: false };
  }

  // The application stamps `decision` before it posts the callback and never changes it afterwards,
  // so it alone says whether the request was decided; `state` only describes where the record is.
  static parseDecision(data: unknown): TDelegatedApprovalDecisionReadResult {
    const parsed = ServiceNowAccessResponseRecordSchema.safeParse(unwrapServiceNowResult(data));
    if (!parsed.success) {
      throw new ExternalSystemError({
        message: "ServiceNow returned the access request in a form Infisical could not read."
      });
    }

    const { data: record } = parsed.data;
    const recorded = ServiceNowApprovalClient.toOptionalText(record.decision)?.toLowerCase() ?? null;

    if (!recorded) {
      return {
        status: "pending",
        reason: `ServiceNow has not recorded a decision for this request yet${record.state ? ` (state: ${record.state})` : ""}.`
      };
    }

    const decision = {
      [ServiceNowDecision.Approved]: DelegatedApprovalDecision.Approved,
      [ServiceNowDecision.Rejected]: DelegatedApprovalDecision.Rejected
    }[recorded as ServiceNowDecision];
    if (!decision) {
      throw new UnrecoverableError(`ServiceNow recorded a decision Infisical does not recognise ('${recorded}').`);
    }

    const permissions = record.permissions ?? "";
    if (permissions.length >= SERVICENOW_PERMISSIONS_MAX_CHARS) {
      throw new UnrecoverableError(
        "The permission list on the ServiceNow record was cut short, so Infisical cannot verify what was approved. Split the request into smaller ones."
      );
    }

    return {
      status: "decided",
      decision,
      approvalRequestId: ServiceNowApprovalClient.toOptionalText(record.request_id),
      permissions: permissions.split(/\r?\n/),
      approvedBy: (record.approvals ?? []).map((name) => name.trim()).filter(Boolean),
      decidedAt: ServiceNowApprovalClient.toOptionalText(record.decision_date),
      notes: ServiceNowApprovalClient.toOptionalText(record.decision_notes)
    };
  }
}
