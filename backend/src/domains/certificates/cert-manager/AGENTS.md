# Certificate Manager domain

Holds usage counting (the `internal_cas`, `active_certs` and `wildcard_certs` counters, the quota reads issuance uses
(`countActiveCertificateQuota`, `getCertificateQuotaKeyStatus`) and the PKI breakdowns) and the certificate application
roles and permission.

- **Declared exception:** it reads tables no domain owns yet (`certificate_authorities`,
  `internal_certificate_authorities`, `certificates`, `certificate_requests`, `pki_signers`, `projects`,
  `organizations`). Those move behind the owning domain's service once it exists.
- `certManagerInstanceCountService` gives instance-wide PKI totals. It also reads `pki_certificate_policies`,
  `pki_certificate_profiles`, `pki_applications`, `pki_syncs`, `pki_discovery_configs`, `pki_alerts_v2` and the
  `pki_*_enrollment_configs` tables, which no domain owns yet.
- **No in-memory twin for the counters:** they're pure SQL, so they're only tested against Postgres
  (`*.integration-test.ts`). License tests its side with `FakeUsageCounter`.
- **Certificate audit log filter (`CertManagerEeModule`):** `CertificateAuditLogFilterService` turns the audit log search's
  certificate value (ID, serial, thumbprint or common name) into the logs that mention the certificates it finds, their
  copies and their requests. A common name more than 1,000 certificates use is refused. The metadata keys it matches
  are checked against the audit event catalog at compile time (`certificate-log-filter.ts`), so a renamed field fails
  the build.
- **Every application check** calls `applicationPermissionService.getApplicationPermission`. Projects builds it
  (`getResourcePermission`) from the actor's application memberships, with `ApplicationRoles` saying what each role
  grants. A custom application role is refused (`RuleViolationError`) and any other unknown slug is
  `ApplicationRoleInvalid`. A built-in project admin gets `projectAdminApplicationFallbackPermissions` on an
  application it holds no role on, and on top of the roles it holds; anyone else with no role is refused.
  `ApplicationRoles.oauthScopeRules` says what an MCP connection keeps of those rules per `certificate-manager:*` scope; an
  action a new MCP tool needs on an application goes there too, or the tool is refused for every OAuth token.
  `PkiResourceRoles.oauthScopeRules` does the same for certificate authorities, policies and profiles.
- Signers are Code Signing's (`../code-signing/AGENTS.md`), even though they live in Certificate Manager projects.

## Resource caps

A new path that creates one of these rows calls the same check, or it is uncapped (Cloud only, `Pki*` limits):
- Applications, profiles, certificate policies (not the presets created with the project), PKI syncs, signers and
  discovery jobs: `assertCertManagerOrgResourceLimit` (`services/cert-manager-instance/cert-manager-resource-limit-fns.ts`).
  Certificate Manager export checks the policy and profile caps for the whole batch inside its transaction
  (`cert-manager-export-service.ts`).
- Approval policies of `PKI_APPROVAL_POLICY_TYPES` only: `approval-policy-service.ts` create. Policies a signer owns
  are not counted (`countPkiPoliciesInOrgTree`), because the signer cap covers them.
- Members per application: `pki-application-membership-service.ts` `addMember` and `addUserMembers`.
- Pending certificate requests: `assertPendingCertificateRequestsLimit`, in `holdCertificateRequestForApproval`,
  ACME's external CA path, v3 queued orders (`$orderCertificate`), SCEP queued issuance (`$issueOrQueueCertificate`)
  and external CA renewal (`certificate-renewal-service.ts`).
- Certificates per application: `assertCertificatesPerApplicationLimit`, through `validateCertificateRequestLicense`
  (only when given `certificateDAL`), approval issuance, import, assign-to-application, and the external CA issuance
  worker before it submits a new order. It counts live certificates only (active, not revoked, renewed away or
  expired), and a certificate with no application counts against its profile under the same limit. A renewal of a
  certificate that still counts is never checked, because a refused renewal lets a live certificate expire and the
  original drops out of the count once replaced. The certificate replaced is the end of the original's renewal chain,
  since an EST or SCEP client can renew from an already renewed certificate; a renewal of one that no longer counts (an expired self-signed
  certificate, or one that expired while its approval or queued order waited) is checked like a new one
  (`replacesLiveCertificate`, `$assertRenewalOfNonLiveCertificateWithinLimit`). Imports and
  assignments of a certificate that does not count skip it (`isLiveCertificate`).
- Export leaves the source project's rows out of its check (`countCertManagerRowsInOrgTree` `excludeProjectId`), so
  the batch is not counted twice while the copies are added.
