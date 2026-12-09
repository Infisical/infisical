import { IdentityAuthMethod } from "@app/hooks/api/identities/enums";

import type { MethodId } from "./catalog";

export type ProtoState = "empty" | "optimal" | "stressed";

export type ProtoIdentity = {
  id: string;
  name: string;
  authMethod: IdentityAuthMethod;
  role: string;
  lastLogin?: string;
};

export type ProtoClient = { method: MethodId; label: string; lastSeen: string };

export type ProtoProject = {
  projectId: string;
  projectSlug: string;
  siteUrl: string;
  isCloud: boolean;
  environments: { slug: string; name: string }[];
  identities: ProtoIdentity[];
  clients: ProtoClient[];
  serviceTokens: number;
};

const teams = ["payments", "checkout", "ledger", "risk", "identity", "search", "billing"];
const jobs = ["github-actions-deploy", "k8s-operator", "terraform-plan", "nightly-batch-runner"];
const regions = ["eu-west-1", "us-east-1", "ap-southeast-2"];
const methods = [
  IdentityAuthMethod.OIDC_AUTH,
  IdentityAuthMethod.KUBERNETES_AUTH,
  IdentityAuthMethod.UNIVERSAL_AUTH,
  IdentityAuthMethod.AWS_AUTH
];
const ages = ["4 minutes ago", "2 hours ago", "Yesterday", "Nov 28", "Oct 3"];

export const PROTO: Record<ProtoState, ProtoProject> = {
  empty: {
    projectId: "0b6c1f4e-3d52-4a8e-9a57-5f1d2c7e8b90",
    projectSlug: "new-service",
    siteUrl: "https://app.infisical.com",
    isCloud: true,
    environments: [{ slug: "dev", name: "Development" }],
    identities: [],
    clients: [],
    serviceTokens: 0
  },
  optimal: {
    projectId: "6f2a9c1e-8b47-4d3a-b1c5-2e9f7a4d6c13",
    projectSlug: "payments-api",
    siteUrl: "https://app.infisical.com",
    isCloud: true,
    environments: [
      { slug: "dev", name: "Development" },
      { slug: "staging", name: "Staging" },
      { slug: "prod", name: "Production" }
    ],
    identities: [
      {
        id: "4c1d7e2a-9f3b-4a6c-8d15-7b2e9c4f1a60",
        name: "github-actions-deploy",
        authMethod: IdentityAuthMethod.OIDC_AUTH,
        role: "Developer",
        lastLogin: "12 minutes ago"
      },
      {
        id: "a83f5b6d-2c4e-4f19-b7a2-1d6e8c3f9b47",
        name: "k8s-prod-operator",
        authMethod: IdentityAuthMethod.KUBERNETES_AUTH,
        role: "Viewer",
        lastLogin: "2 hours ago"
      },
      {
        id: "e2b94c7f-6a1d-4e83-9c5b-3f7a2d8e1c05",
        name: "terraform-ci",
        authMethod: IdentityAuthMethod.UNIVERSAL_AUTH,
        role: "Viewer",
        lastLogin: "Dec 6"
      }
    ],
    clients: [
      { method: "cli", label: "CLI", lastSeen: "8 minutes ago" },
      {
        method: "kubernetes",
        label: "Kubernetes Operator",
        lastSeen: "2 hours ago"
      },
      { method: "iac", label: "Terraform", lastSeen: "Dec 6" },
      { method: "sdk", label: "Node.js SDK", lastSeen: "Dec 2" }
    ],
    serviceTokens: 1
  },
  stressed: {
    projectId: "d94e7a3b-5c18-4f62-a0d9-8b3c6e1f7a24",
    projectSlug: "platform-engineering-shared-runtime-configuration-eu-west",
    siteUrl: "https://secrets.internal.platform-engineering.acme-corporation.example.com",
    isCloud: false,
    environments: [
      "Development",
      "QA automation (ephemeral preview environments)",
      "Staging EU West",
      "Staging US East",
      "Performance and load testing",
      "Production EU West",
      "Production US East",
      "Production APAC Southeast",
      "Disaster recovery",
      "Compliance sandbox",
      "Partner integration testing",
      "Demo",
      "Training",
      "Legacy datacenter migration"
    ].map((name) => ({
      name,
      slug: name
        .toLowerCase()
        .replace(/[^a-z]+/g, "-")
        .replace(/-$/, "")
    })),
    identities: Array.from({ length: 64 }, (_, index) => ({
      id: `${(index + 17).toString(16).padStart(8, "0")}-7c2e-4b91-a3d6-5e8f1c9b${index.toString(16).padStart(4, "0")}`,
      name: `${teams[index % teams.length]}-${jobs[index % jobs.length]}-${regions[index % 3]}-${String(index + 1).padStart(2, "0")}`,
      authMethod: methods[index % methods.length],
      role: index % 5 === 0 ? "Secrets reader (production, restricted)" : "Viewer",
      lastLogin: index % 7 === 6 ? undefined : ages[index % ages.length]
    })),
    clients: [
      { method: "cli", label: "CLI", lastSeen: "1 minute ago" },
      {
        method: "kubernetes",
        label: "Kubernetes Operator",
        lastSeen: "4 minutes ago"
      },
      { method: "iac", label: "Terraform", lastSeen: "2 hours ago" },
      { method: "sdk", label: "Node.js SDK", lastSeen: "Yesterday" },
      { method: "sdk", label: "Python SDK", lastSeen: "Nov 28" }
    ],
    serviceTokens: 9
  }
};
