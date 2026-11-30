import { ProjectType } from "@app/db/schemas";

// What sets one product's projects apart from the others. Pure data: Project Management enforces it, so the order of
// checks, the error kinds and the locks stay the same for every product. Messages are the ones callers have always
// seen.
export type TProjectProductPolicy = {
  // The product's name in refusals.
  label: string;
  create:
    | {
        allowed: true;
        // Agent Vault only takes the default template.
        templateRefusal: string | null;
        // A create rule only: orgs that already hold several keep them.
        onePerOrgRefusal: string | null;
        defaultEnvironments: boolean;
      }
    | { allowed: false; refusal: string };
  // Counted against the plan's project limit on create and restore.
  countsTowardPlanLimit: boolean;
  update: { allowed: true; adminOnlyRefusal: string | null } | { allowed: false; refusal: string };
  delete: { allowed: true } | { allowed: false; refusal: string };
  roles: {
    // One role per membership, admin or member, and the project must keep an admin.
    adminMemberOnly: boolean;
    // Who a must-keep-an-admin refusal names. An org holds many Agent Vault projects, so it names the project.
    retainRefusalSubject: string;
  };
  // Secrets Manager sells temporary access separately; other products include it.
  temporaryAccessNeedsPlan: boolean;
  // Only Secrets Management projects can be restored after a delete.
  gracePeriod: boolean;
};

const ordinary = (label: string): TProjectProductPolicy => ({
  label,
  create: {
    allowed: true,
    templateRefusal: null,
    onePerOrgRefusal: null,
    defaultEnvironments: true
  },
  countsTowardPlanLimit: false,
  update: { allowed: true, adminOnlyRefusal: null },
  delete: { allowed: true },
  roles: { adminMemberOnly: false, retainRefusalSubject: label },
  temporaryAccessNeedsPlan: false,
  gracePeriod: false
});

export const PROJECT_PRODUCT_POLICIES: Record<ProjectType, TProjectProductPolicy> = {
  [ProjectType.SecretManager]: {
    ...ordinary("Secrets Management"),
    create: {
      allowed: true,
      templateRefusal: null,
      onePerOrgRefusal: null,
      defaultEnvironments: true
    },
    countsTowardPlanLimit: true,
    temporaryAccessNeedsPlan: true,
    gracePeriod: true
  },
  [ProjectType.CertificateManager]: {
    ...ordinary("Certificate Manager"),
    update: { allowed: true, adminOnlyRefusal: "Only admins can update Certificate Manager project settings" },
    roles: { adminMemberOnly: true, retainRefusalSubject: "Certificate Manager" }
  },
  [ProjectType.KMS]: ordinary("KMS"),
  [ProjectType.SecretScanning]: {
    ...ordinary("Secret Scanning"),
    create: {
      allowed: true,
      templateRefusal: null,
      onePerOrgRefusal: "Secret Scanning is limited to one project per organization at this time.",
      defaultEnvironments: true
    }
  },
  [ProjectType.PAM]: {
    ...ordinary("Privileged Access Manager"),
    create: {
      allowed: false,
      refusal:
        "Privileged Access Manager projects cannot be created directly. One is created for your organization automatically."
    },
    update: {
      allowed: false,
      refusal: "Privileged Access Manager is managed for your organization and cannot be renamed or reconfigured here."
    },
    // One per org, and deleting it would cascade the data migrated into it.
    delete: { allowed: false, refusal: "Privileged Access Manager projects cannot be deleted." },
    roles: { adminMemberOnly: true, retainRefusalSubject: "Privileged Access Manager" }
  },
  [ProjectType.AgentVault]: {
    ...ordinary("Agent Vault"),
    create: {
      allowed: true,
      templateRefusal: "Agent Vault projects don't use project templates",
      onePerOrgRefusal: null,
      defaultEnvironments: false
    },
    roles: { adminMemberOnly: true, retainRefusalSubject: "This project" }
  }
};

// A type not in the enum (an old row) gets none of the products' rules, as before.
export const projectProductPolicy = (projectType: string | null | undefined): TProjectProductPolicy =>
  (projectType && PROJECT_PRODUCT_POLICIES[projectType as ProjectType]) || ordinary(projectType ?? "Project");
