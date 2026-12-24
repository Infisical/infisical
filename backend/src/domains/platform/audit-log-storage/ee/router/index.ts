import { LogProvider } from "../models/audit-log-stream";
import { registerAuditLogStreamEndpoints } from "./audit-log-stream-endpoints";
import {
  AzureStreamSchemas,
  CriblStreamSchemas,
  CustomStreamSchemas,
  DatadogStreamSchemas,
  SplunkStreamSchemas,
  SumoLogicStreamSchemas
} from "./audit-log-stream-schemas";
import type { TAuditLogStreamRouterServices } from "./types";

export { registerAuditLogAiFilterRouter } from "./audit-log-ai-filter-router";
export { registerAuditLogStreamRouter } from "./audit-log-stream-router";
export { registerDeprecatedProjectAuditLogRouter } from "./deprecated-project-audit-log-router";
export { registerOrgAuditLogRouter } from "./org-audit-log-router";
export { registerProjectAuditLogSettingsRouter } from "./project-audit-log-settings-router";
export type { TAuditLogAiFilterRouterServices, TAuditLogRouterServices, TAuditLogStreamRouterServices } from "./types";

export const AUDIT_LOG_STREAM_REGISTER_ROUTER_MAP: Record<
  LogProvider,
  (server: FastifyZodProvider, deps: TAuditLogStreamRouterServices) => Promise<void>
> = {
  [LogProvider.Azure]: registerAuditLogStreamEndpoints(LogProvider.Azure, AzureStreamSchemas),
  [LogProvider.Custom]: registerAuditLogStreamEndpoints(LogProvider.Custom, CustomStreamSchemas),
  [LogProvider.Datadog]: registerAuditLogStreamEndpoints(LogProvider.Datadog, DatadogStreamSchemas),
  [LogProvider.Splunk]: registerAuditLogStreamEndpoints(LogProvider.Splunk, SplunkStreamSchemas),
  [LogProvider.Cribl]: registerAuditLogStreamEndpoints(LogProvider.Cribl, CriblStreamSchemas),
  [LogProvider.SumoLogic]: registerAuditLogStreamEndpoints(LogProvider.SumoLogic, SumoLogicStreamSchemas)
};
