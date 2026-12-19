import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";

import { TAutoApprovalProviderRegistry } from "../models/auto-approval-types";
import { IncidentIoAutoApprovalClient } from "./incident-io/client";
import { JiraAutoApprovalClient } from "./jira/client";
import { LinearAutoApprovalClient } from "./linear/client";

export const AUTO_APPROVAL_PROVIDER_REGISTRY: TAutoApprovalProviderRegistry = {
  [AppConnectionProvider.Jira]: new JiraAutoApprovalClient(),
  [AppConnectionProvider.IncidentIo]: new IncidentIoAutoApprovalClient(),
  [AppConnectionProvider.Linear]: new LinearAutoApprovalClient()
};
