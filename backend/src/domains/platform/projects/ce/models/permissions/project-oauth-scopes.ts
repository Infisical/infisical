import { RuleSet, TRuleLike } from "@app/domains/platform/access-control/ce/module";
import { OauthScope } from "@app/lib/auth/oauth-scopes";

import {
  ProjectPermissionActions,
  ProjectPermissionAppConnectionActions,
  ProjectPermissionApplicationActions,
  ProjectPermissionAuditLogsActions,
  ProjectPermissionCertificateActions,
  ProjectPermissionCertificateAuthorityActions,
  ProjectPermissionCertificatePolicyActions,
  ProjectPermissionCertificateProfileActions,
  ProjectPermissionCommitsActions,
  ProjectPermissionDynamicSecretActions,
  ProjectPermissionHsmConnectorActions,
  ProjectPermissionInsightsActions,
  ProjectPermissionPkiSyncActions,
  ProjectPermissionSecretActions,
  ProjectPermissionSub
} from "./project-permission-set";

const CASL_ALL_SUBJECT = "all";

// Despite its name, this action only lists dynamic secrets and their settings. Their stored inputs also need
// EditRootCredential, and come back redacted even then.
const LIST_DYNAMIC_SECRETS_RULE = {
  subject: ProjectPermissionSub.DynamicSecrets,
  actions: [ProjectPermissionDynamicSecretActions.ReadRootCredential]
};

// A delegated OAuth token keeps the user's rules only where a granted scope covers them.
export const PROJECT_OAUTH_SCOPE_RULES: Record<OauthScope, { subject: ProjectPermissionSub; actions: string[] }[]> = {
  [OauthScope.SecretsDescribe]: [
    // Not the legacy combined "read" action, which also grants secret values.
    { subject: ProjectPermissionSub.Secrets, actions: [ProjectPermissionSecretActions.DescribeSecret] },
    { subject: ProjectPermissionSub.SecretFolders, actions: [ProjectPermissionActions.Read] },
    { subject: ProjectPermissionSub.SecretImports, actions: [ProjectPermissionActions.Read] },
    // The MCP environment tools look an environment up by slug, which needs read.
    { subject: ProjectPermissionSub.Environments, actions: [ProjectPermissionActions.Read] },
    // Insights and audit logs show metadata about secrets, never their values.
    { subject: ProjectPermissionSub.Insights, actions: [ProjectPermissionInsightsActions.Read] },
    { subject: ProjectPermissionSub.AuditLogs, actions: [ProjectPermissionAuditLogsActions.Read] },
    { subject: ProjectPermissionSub.Commits, actions: [ProjectPermissionCommitsActions.Read] },
    LIST_DYNAMIC_SECRETS_RULE
  ],
  [OauthScope.SecretsRead]: [
    {
      subject: ProjectPermissionSub.Secrets,
      actions: [
        ProjectPermissionSecretActions.DescribeAndReadValue,
        ProjectPermissionSecretActions.DescribeSecret,
        ProjectPermissionSecretActions.ReadValue
      ]
    },
    { subject: ProjectPermissionSub.SecretFolders, actions: [ProjectPermissionActions.Read] },
    { subject: ProjectPermissionSub.SecretImports, actions: [ProjectPermissionActions.Read] },
    { subject: ProjectPermissionSub.Insights, actions: [ProjectPermissionInsightsActions.Read] },
    { subject: ProjectPermissionSub.AuditLogs, actions: [ProjectPermissionAuditLogsActions.Read] },
    { subject: ProjectPermissionSub.Commits, actions: [ProjectPermissionCommitsActions.Read] },
    LIST_DYNAMIC_SECRETS_RULE
  ],
  [OauthScope.SecretsWrite]: [
    {
      subject: ProjectPermissionSub.Secrets,
      actions: [
        ProjectPermissionSecretActions.Create,
        ProjectPermissionSecretActions.Edit,
        ProjectPermissionSecretActions.Delete
      ]
    },
    { subject: ProjectPermissionSub.SecretFolders, actions: [ProjectPermissionActions.Create] },
    {
      subject: ProjectPermissionSub.SecretImports,
      actions: [ProjectPermissionActions.Create, ProjectPermissionActions.Edit, ProjectPermissionActions.Delete]
    },
    {
      subject: ProjectPermissionSub.Environments,
      actions: [ProjectPermissionActions.Create, ProjectPermissionActions.Edit, ProjectPermissionActions.Delete]
    },
    // Lease is one action for creating, renewing and revoking leases, and creating one makes a new user at the
    // provider, so it is a write.
    {
      subject: ProjectPermissionSub.DynamicSecrets,
      actions: [
        ProjectPermissionDynamicSecretActions.CreateRootCredential,
        ProjectPermissionDynamicSecretActions.EditRootCredential,
        ProjectPermissionDynamicSecretActions.DeleteRootCredential,
        ProjectPermissionDynamicSecretActions.Lease
      ]
    }
  ],
  [OauthScope.CertificateManagerRead]: [
    { subject: ProjectPermissionSub.Certificates, actions: [ProjectPermissionCertificateActions.Read] },
    {
      subject: ProjectPermissionSub.CertificateAuthorities,
      actions: [ProjectPermissionCertificateAuthorityActions.Read]
    },
    { subject: ProjectPermissionSub.CertificateProfiles, actions: [ProjectPermissionCertificateProfileActions.Read] },
    { subject: ProjectPermissionSub.CertificatePolicies, actions: [ProjectPermissionCertificatePolicyActions.Read] },
    { subject: ProjectPermissionSub.PkiSyncs, actions: [ProjectPermissionPkiSyncActions.Read] },
    { subject: ProjectPermissionSub.Application, actions: [ProjectPermissionApplicationActions.List] }
  ],
  [OauthScope.CertificateManagerWrite]: [
    {
      subject: ProjectPermissionSub.Certificates,
      actions: [
        ProjectPermissionCertificateActions.Edit,
        ProjectPermissionCertificateActions.Delete,
        ProjectPermissionCertificateActions.ReadPrivateKey
      ]
    },
    {
      subject: ProjectPermissionSub.CertificateProfiles,
      actions: [
        ProjectPermissionCertificateProfileActions.Create,
        ProjectPermissionCertificateProfileActions.Delete,
        ProjectPermissionCertificateProfileActions.IssueCert,
        ProjectPermissionCertificateProfileActions.ManageApplicationAttachments
      ]
    },
    {
      subject: ProjectPermissionSub.CertificateAuthorities,
      actions: [
        ProjectPermissionCertificateAuthorityActions.Create,
        ProjectPermissionCertificateAuthorityActions.Delete,
        ProjectPermissionCertificateAuthorityActions.IssueCACertificate,
        ProjectPermissionCertificateAuthorityActions.SignIntermediate
      ]
    },
    {
      subject: ProjectPermissionSub.CertificatePolicies,
      actions: [ProjectPermissionCertificatePolicyActions.Create, ProjectPermissionCertificatePolicyActions.Delete]
    },
    { subject: ProjectPermissionSub.PkiSyncs, actions: [ProjectPermissionPkiSyncActions.Delete] },
    { subject: ProjectPermissionSub.Application, actions: [ProjectPermissionApplicationActions.Create] },
    { subject: ProjectPermissionSub.AppConnections, actions: [ProjectPermissionAppConnectionActions.Connect] },
    { subject: ProjectPermissionSub.HsmConnectors, actions: [ProjectPermissionHsmConnectorActions.Attach] }
  ]
};

const projectOauthAllowlist = (scopes: string[]) =>
  RuleSet.allowlistOf(scopes.flatMap((scope) => PROJECT_OAUTH_SCOPE_RULES[scope as OauthScope] ?? []));

// The legacy secrets "read" action grants what describeSecret and readValue grant together.
const splitLegacySecretRead = (actions: string[]) =>
  actions.includes(ProjectPermissionSecretActions.DescribeAndReadValue)
    ? [
        ...new Set([
          ...actions,
          ProjectPermissionSecretActions.DescribeSecret,
          ProjectPermissionSecretActions.ReadValue
        ])
      ]
    : actions;

// When the scopes allow only part of the legacy secrets "read" action, it is split on every rule that covers secrets,
// so Describe Only still lists names for a role that has only "read". Denies are split too: a whole "read" deny would
// not match the describeSecret allow the split creates, and the user would see names they are denied.
export const narrowToProjectOauthScopes = <T extends TRuleLike>(rules: RuleSet<T>, scopes: string[]): RuleSet<T> => {
  const allowed = projectOauthAllowlist(scopes);
  const secretActions = allowed.get(ProjectPermissionSub.Secrets);
  if (!secretActions || secretActions.has(ProjectPermissionSecretActions.DescribeAndReadValue)) {
    return rules.narrowTo(allowed);
  }
  const split = rules.rules.map((rule) => {
    const subjects = Array.isArray(rule.subject) ? rule.subject : [rule.subject];
    const coversSecrets = subjects.some(
      (subject) => subject === ProjectPermissionSub.Secrets || subject === CASL_ALL_SUBJECT
    );
    if (!coversSecrets) return rule;
    const actions = Array.isArray(rule.action) ? rule.action : [rule.action];
    const splitActions = splitLegacySecretRead(actions);
    return splitActions === actions ? rule : { ...rule, action: splitActions };
  });
  return RuleSet.of(split).narrowTo(allowed);
};
