# KMS domain

The KMS project roles and permission, which CMEK and KMIP build on. It depends on neither.

- **Roles:** KMS projects get the generic project roles plus `cryptographic-operator` (`kmsProjectRoles`), which
  `domains.ts` passes to Projects in `projectRoles`. The operator role is offered only in KMS projects, but a
  membership in another project type that holds it keeps its rules.
- **Every KMS project check** calls `kmsPermissionService.getKmsPermission`, which refuses a project of another
  type. Checks every project type shares go to Projects' `getProjectPermission` without a type.
