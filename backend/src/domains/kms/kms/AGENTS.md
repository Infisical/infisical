# KMS domain

Holds the KMS project roles and permission for now. More moves in as KMS (CMEK, KMIP) moves into domains.

- `kmsInstanceCountService` gives the instance-wide KMIP client total. Declared read-only exception: `kmip_clients`,
  which no domain owns yet.
- **Roles:** KMS projects get the generic project roles plus `cryptographic-operator` (`kmsProjectRoles`), which
  `domains.ts` passes to Projects in `projectRoles`. The operator role is offered only in KMS projects, but a
  membership in another project type that holds it keeps its rules.
- **Every KMS project check** calls `kmsPermissionService.getKmsPermission`, which refuses a project of another
  type. Checks every project type shares go to Projects' `getProjectPermission` without a type.
