# Certificate Manager domain

Holds usage counting (the `internal_cas`, `active_certs` and `wildcard_certs` counters, the quota reads issuance uses
(`countActiveCertificateQuota`, `getCertificateQuotaKeyStatus`) and the PKI breakdowns) and the certificate application
roles and permission.

- **Declared exception:** it reads tables no domain owns yet (`certificate_authorities`,
  `internal_certificate_authorities`, `certificates`, `pki_signers`, `projects`, `organizations`). Those move
  behind the owning domain's service once it exists.
- **No in-memory twin:** the counters are pure SQL, so they're only tested against Postgres
  (`*.integration-test.ts`). License tests its side with `FakeUsageCounter`.
- **Every application check** calls `applicationPermissionService.getApplicationPermission`. Projects builds it
  (`getResourcePermission`) from the actor's application memberships, with `ApplicationRoles` saying what each role
  grants. A custom application role is refused (`RuleViolationError`) and any other unknown slug is
  `ApplicationRoleInvalid`. A built-in project admin gets `projectAdminApplicationFallbackPermissions` on an
  application it holds no role on, and on top of the roles it holds; anyone else with no role is refused.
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
  (only when given `certificateDAL`), approval issuance, renewal (as `RenewalBlockedError`), import,
  assign-to-application, and the external CA issuance worker before it submits a new order.
