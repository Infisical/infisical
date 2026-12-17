import { type TPermissionRequestEntry } from "@app/helpers/permissionRequest";

import {
  AGENT_VAULT_SUBJECTS,
  APPROVAL_SUBJECTS,
  CERT_MANAGER_SUBJECTS,
  IAC_SUBJECTS,
  KMS_KEY_SUBJECTS,
  ORG_SUBJECTS,
  PROJECT_SUBJECTS,
  type PermissionSubject,
  SECRET_SCANNING_SUBJECTS
} from "./roles/catalog";

export type MissingPermission =
  | { scope: "org" | "project"; action: string; subject: string }
  | { scope: "label"; action: string; subject: string };

const PROJECT_CATALOG: PermissionSubject[] = [
  ...PROJECT_SUBJECTS,
  ...KMS_KEY_SUBJECTS,
  ...CERT_MANAGER_SUBJECTS,
  ...SECRET_SCANNING_SUBJECTS,
  ...AGENT_VAULT_SUBJECTS,
  ...IAC_SUBJECTS,
  ...APPROVAL_SUBJECTS
];

const orgTitles = new Set(ORG_SUBJECTS.map((item) => item.title.toLowerCase()));
const SHARED_TITLES = new Set(
  PROJECT_CATALOG.map((item) => item.title.toLowerCase()).filter((title) => orgTitles.has(title))
);

const humanize = (value: string) => {
  const words = value.replace(/[-_]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

export const orgPermission = (action: string, subject: string): MissingPermission => ({
  scope: "org",
  action,
  subject
});

export const projectPermission = (action: string, subject: string): MissingPermission => ({
  scope: "project",
  action,
  subject
});

export const labelledPermission = (action: string, subject: string): MissingPermission => ({
  scope: "label",
  action,
  subject
});

export const permissionLabel = (missing: MissingPermission) => {
  if (missing.scope === "label") return { action: missing.action, subject: missing.subject };
  const entry = (missing.scope === "org" ? ORG_SUBJECTS : PROJECT_CATALOG).find(
    (item) => item.subject === missing.subject
  );
  return {
    action:
      entry?.actions.find((item) => item.value === missing.action)?.label ??
      humanize(missing.action),
    subject: entry?.title ?? humanize(missing.subject)
  };
};

export const permissionRequestEntry = (missing: MissingPermission): TPermissionRequestEntry => {
  const label = permissionLabel(missing);
  if (missing.scope === "label") return { ...label, verbatim: true };
  return {
    ...label,
    scope: SHARED_TITLES.has(label.subject.toLowerCase()) ? missing.scope : undefined
  };
};
