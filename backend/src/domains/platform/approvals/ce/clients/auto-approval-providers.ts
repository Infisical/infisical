import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";

import { TAutoApprovalProviderRegistry } from "../models/auto-approval-types";
import { INCIDENT_IO_AUTO_APPROVAL_PROVIDER } from "./incident-io/incident-io-auto-approval-provider";
import { JIRA_AUTO_APPROVAL_PROVIDER } from "./jira/jira-auto-approval-provider";
import { LINEAR_AUTO_APPROVAL_PROVIDER } from "./linear/linear-auto-approval-provider";

export const AUTO_APPROVAL_PROVIDER_REGISTRY: TAutoApprovalProviderRegistry = {
  [AppConnectionProvider.Jira]: JIRA_AUTO_APPROVAL_PROVIDER,
  [AppConnectionProvider.IncidentIo]: INCIDENT_IO_AUTO_APPROVAL_PROVIDER,
  [AppConnectionProvider.Linear]: LINEAR_AUTO_APPROVAL_PROVIDER
};
