// A list like "," is not empty as a string but names nothing, so count entries rather than characters.
const hasListEntry = (list?: string | null) => Boolean(list?.split(",").some((entry) => entry.trim()));

// Zones are shared by every GCP customer, so a zone alone does not tie the identity to an owner. A project
// does, because a project ID belongs to one customer. Zones can only narrow a service account or project.
export const hasGcpTrustBinding = ({
  type,
  allowedServiceAccounts,
  allowedProjects
}: {
  type: string;
  allowedServiceAccounts?: string | null;
  allowedProjects?: string | null;
}) => {
  if (hasListEntry(allowedServiceAccounts)) return true;
  if (type === "iam") return false;
  return hasListEntry(allowedProjects);
};

export const GCP_TRUST_BINDING_REQUIRED_MESSAGE =
  "Configure at least one allowed GCP service account, or for GCE identities an allowed project.";
