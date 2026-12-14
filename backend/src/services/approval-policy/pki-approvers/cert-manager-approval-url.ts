import { TApprovalRequests } from "@app/db/schemas";
import { getConfig } from "@app/lib/config/env";

export const buildCertManagerApprovalUrl = (request: Pick<TApprovalRequests, "id" | "organizationId" | "type">) =>
  `${getConfig().SITE_URL}/organizations/${request.organizationId}/cert-manager/approvals/${request.id}?policyType=${encodeURIComponent(request.type)}&from=root-requests`;
