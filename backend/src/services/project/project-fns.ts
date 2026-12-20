import { Knex } from "knex";

import { AccessScope, OrgMembershipRole, ProjectMembershipRole } from "@app/db/schemas";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { Actor, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TIdentityService } from "@app/domains/platform/machine-identities/ce/module";
import { crypto } from "@app/lib/crypto/cryptography";

import { AddUserToWsDTO } from "./project-types";

export const assignWorkspaceKeysToMembers = ({ members, decryptKey, userPrivateKey }: AddUserToWsDTO) => {
  if (!decryptKey.sender.publicKey) {
    throw new Error("Decrypt key sender public key not found");
  }

  const plaintextProjectKey = crypto.encryption().asymmetric().decrypt({
    ciphertext: decryptKey.encryptedKey,
    nonce: decryptKey.nonce,
    publicKey: decryptKey.sender.publicKey,
    privateKey: userPrivateKey
  });

  const newWsMembers = members.map(({ orgMembershipId, userPublicKey }) => {
    const { ciphertext: inviteeCipherText, nonce: inviteeNonce } = crypto
      .encryption()
      .asymmetric()
      .encrypt(plaintextProjectKey, userPublicKey, userPrivateKey);

    return {
      orgMembershipId,
      workspaceEncryptedKey: inviteeCipherText,
      workspaceEncryptedNonce: inviteeNonce
    };
  });

  return newWsMembers;
};

type TCreateProjectKeyDTO = {
  publicKey: string;
  privateKey: string;
  plainProjectKey?: string;
};

export const createProjectKey = ({ publicKey, privateKey, plainProjectKey }: TCreateProjectKeyDTO) => {
  // 3. Create a random key that we'll use as the project key.
  const randomBytes = plainProjectKey || crypto.randomBytes(16).toString("hex");

  // 4. Encrypt the project key with the users key pair.
  const { ciphertext: encryptedProjectKey, nonce: encryptedProjectKeyIv } = crypto
    .encryption()
    .asymmetric()
    .encrypt(randomBytes, publicKey, privateKey);

  return { key: encryptedProjectKey, iv: encryptedProjectKeyIv };
};

// A custom slug the project doesn't have is skipped. With nothing left the member gets no-access: a membership needs a
// role, and that grants what a roleless one did.
export const toProjectMembershipRoles = (slugs: string[], roleIdsBySlug: Map<string, string>) => {
  const isBuiltIn = (slug: string) => Object.values(ProjectMembershipRole).includes(slug as ProjectMembershipRole);
  const assignable = slugs.filter((slug) => isBuiltIn(slug) || roleIdsBySlug.has(slug));
  return {
    roles: (assignable.length ? assignable : [ProjectMembershipRole.NoAccess]).map((role) => ({
      role,
      isTemporary: false
    })),
    customRoleIds: new Map(
      assignable.filter((slug) => !isBuiltIn(slug)).map((slug) => [slug, roleIdsBySlug.get(slug) as string])
    )
  };
};

// A machine identity owned by the project, as a template creates it: in the org with no access, in the project with
// the template's roles.
export const addProjectManagedIdentity = async (
  {
    machineIdentityService,
    membershipService
  }: {
    machineIdentityService: Pick<TIdentityService, "within">;
    membershipService: Pick<TMembershipService, "within">;
  },
  {
    orgId,
    projectId,
    name,
    roles,
    roleIdsBySlug
  }: { orgId: string; projectId: string; name: string; roles: string[]; roleIdsBySlug: Map<string, string> },
  tx: Knex
) => {
  const identity = await machineIdentityService
    .within(sealKnexTransaction(tx))
    .createIdentity({ name, orgId, projectId });
  const memberships = membershipService.within(sealKnexTransaction(tx));
  const actor = Actor.identity(identity.id);
  await memberships.addMembers({
    scope: { scope: AccessScope.Organization, orgId },
    actors: [actor],
    roles: [{ role: OrgMembershipRole.NoAccess, isTemporary: false }],
    customRoleIds: new Map()
  });
  const {
    added: [membership]
  } = await memberships.addMembers({
    scope: { scope: AccessScope.Project, orgId, projectId },
    actors: [actor],
    ...toProjectMembershipRoles(roles, roleIdsBySlug)
  });
  return { identity, membership };
};
