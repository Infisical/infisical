import { ResourceType, TAgentVaultSkillVersions } from "@app/db/schemas";
import { TAccessBundlePermissionService, TAgentVaultReach } from "@app/domains/agent-vault/agent-vault/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TActorContextService } from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermissionAgentVaultAccessBundleActions,
  ProjectPermissionAgentVaultSkillActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { PgSqlLock } from "@app/keystore/keystore";
import { BadRequestError, ConflictError, NotFoundError } from "@app/lib/errors";
import { TMembershipDALFactory } from "@app/services/membership/membership-dal";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { TAgentVaultAccessBundleDALFactory } from "../agent-vault-access-bundle/agent-vault-access-bundle-dal";
import { TAgentVaultDelegationDALFactory } from "../agent-vault-delegation/agent-vault-delegation-dal";
import { findOnBehalfOfListScope } from "../agent-vault-delegation/agent-vault-on-behalf-of-fns";
import { agentVaultGrantScope } from "../agent-vault-grant/agent-vault-grant-fns";
import { isUniqueViolation } from "../agent-vault/agent-vault-db-error-fns";
import { heldReachOf, skillIdsReachedThrough } from "../agent-vault/agent-vault-permission";
import { assertSkillNameNotReserved, getAgentVaultBuiltinSkill } from "./agent-vault-builtin-skill";
import { TAgentVaultSkillBundleDALFactory } from "./agent-vault-skill-bundle-dal";
import { TAgentVaultSkillDALFactory, TAgentVaultSkillSummaryRow } from "./agent-vault-skill-dal";
import {
  AGENT_VAULT_MAX_SKILLS,
  AGENT_VAULT_MAX_SKILLS_PER_BUNDLE,
  AGENT_VAULT_SKILL_MANIFEST,
  AGENT_VAULT_SKILL_VERSIONS_KEPT,
  deserializeSkillFiles,
  parseSkillHeader,
  replaceSkillHeaderName,
  validateSkillFiles
} from "./agent-vault-skill-fns";
import {
  TAgentVaultBundleSkill,
  TAgentVaultSkill,
  TAgentVaultSkillScoped,
  TAgentVaultSkillVersion,
  TAgentVaultSkillWithBundles,
  TAddBundleSkillsDTO,
  TBundleSkillDTO,
  TBundleSkillsDTO,
  TCreateSkillDTO,
  TListSkillsDTO,
  TSkillByIdDTO,
  TSkillVersionDTO,
  TUpdateSkillDTO
} from "./agent-vault-skill-types";
import { TAgentVaultSkillVersionDALFactory, TAgentVaultSkillVersionRow } from "./agent-vault-skill-version-dal";

type TAgentVaultSkillServiceFactoryDep = {
  agentVaultSkillDAL: TAgentVaultSkillDALFactory;
  agentVaultSkillVersionDAL: TAgentVaultSkillVersionDALFactory;
  agentVaultSkillBundleDAL: TAgentVaultSkillBundleDALFactory;
  agentVaultAccessBundleDAL: Pick<TAgentVaultAccessBundleDALFactory, "findByIdInProject" | "lockByIdInProject">;
  accessBundlePermissionService: Pick<
    TAccessBundlePermissionService,
    "getAgentVaultPermission" | "getAccessBundlePermission" | "getGrantedAccessBundlePermission" | "intersectReach"
  >;
  actorContextService: Pick<TActorContextService, "forPrincipal">;
  kmsDataKeyService: TKmsDataKeyService;
  agentVaultDelegationDAL: Pick<TAgentVaultDelegationDALFactory, "findForIdentity" | "coversUser">;
  userDAL: Pick<TUserDALFactory, "findOne">;
  orgDAL: Pick<TOrgDALFactory, "findEffectiveOrgMembership">;
  membershipDAL: Pick<TMembershipDALFactory, "delete">;
};

export type TAgentVaultSkillServiceFactory = ReturnType<typeof agentVaultSkillServiceFactory>;

export const agentVaultSkillServiceFactory = ({
  agentVaultSkillDAL,
  agentVaultSkillVersionDAL,
  agentVaultSkillBundleDAL,
  agentVaultAccessBundleDAL,
  accessBundlePermissionService,
  actorContextService,
  kmsDataKeyService,
  agentVaultDelegationDAL,
  userDAL,
  orgDAL,
  membershipDAL
}: TAgentVaultSkillServiceFactoryDep) => {
  const getProjectCipher = (projectId: string) =>
    kmsDataKeyService.createCipherPairWithDataKey({ type: KmsDataKey.SecretManager, projectId });

  const $getPermission = async (scoped: TAgentVaultSkillScoped) =>
    (await accessBundlePermissionService.getAgentVaultPermission({ actor: scoped.ctx, projectId: scoped.projectId }))
      .permission;

  const $authorize = async (scoped: TAgentVaultSkillScoped, action: ProjectPermissionAgentVaultSkillActions) => {
    const permission = await $getPermission(scoped);
    permission.assert({ action, subject: ProjectPermissionSub.AgentVaultSkills });
  };

  // A member sees only the skills they are granted and those on bundles they can reach, so the reach is null for an
  // admin.
  const $authorizeRead = async (scoped: TAgentVaultSkillScoped) => {
    const reachability = await accessBundlePermissionService.getAccessBundlePermission({
      actor: scoped.ctx,
      projectId: scoped.projectId
    });
    reachability.permission.assert({
      action: ProjectPermissionAgentVaultSkillActions.Read,
      subject: ProjectPermissionSub.AgentVaultSkills
    });
    return reachability;
  };

  // Also reads what the caller holds a grant on, directly or through a group, which leaves out an admin's role reach.
  const $authorizeGrantedRead = async (scoped: TAgentVaultSkillScoped) => {
    const reachability = await accessBundlePermissionService.getGrantedAccessBundlePermission({
      actor: scoped.ctx,
      projectId: scoped.projectId
    });
    reachability.permission.assert({
      action: ProjectPermissionAgentVaultSkillActions.Read,
      subject: ProjectPermissionSub.AgentVaultSkills
    });
    return reachability;
  };

  // Adding a skill changes what a bundle hands out, so it is a bundle edit, and the skill has to be one the caller can see.
  const $authorizeBundleLink = async (scoped: TAgentVaultSkillScoped) => {
    const permission = await $getPermission(scoped);
    permission.assert({
      action: ProjectPermissionAgentVaultSkillActions.Read,
      subject: ProjectPermissionSub.AgentVaultSkills
    });
    permission.assert({
      action: ProjectPermissionAgentVaultAccessBundleActions.Edit,
      subject: ProjectPermissionSub.AgentVaultAccessBundles
    });
  };

  const projectSkill = (row: TAgentVaultSkillSummaryRow): TAgentVaultSkill => ({
    id: row.id,
    name: row.name,
    description: row.description,
    latestVersion: row.latestVersion,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  });

  const projectVersion = (row: TAgentVaultSkillVersionRow): TAgentVaultSkillVersion => ({
    id: row.id,
    version: row.version,
    sha256: row.sha256,
    sizeBytes: row.sizeBytes,
    fileCount: row.fileCount,
    createdAt: row.createdAt
  });

  const skillNotFound = (skillId: string) => new NotFoundError({ message: `Skill with ID '${skillId}' not found` });

  const bundleNotFound = (accessBundleId: string) =>
    new NotFoundError({ message: `Access bundle with ID '${accessBundleId}' not found` });

  const duplicateNameMessage = (name: string) => `A skill named '${name}' already exists.`;

  const $findSkill = async ({ skillId, projectId }: { skillId: string; projectId: string }) => {
    const skill = await agentVaultSkillDAL.findSummaryByIdInProject({ id: skillId, projectId });
    if (!skill) throw skillNotFound(skillId);
    return skill;
  };

  const createSkill = async ({ files, ...scoped }: TCreateSkillDTO) => {
    await $authorize(scoped, ProjectPermissionAgentVaultSkillActions.Create);

    const validated = validateSkillFiles(files);
    assertSkillNameNotReserved(validated.name);
    const { encryptor } = await getProjectCipher(scoped.projectId);
    const encryptedFiles = encryptor({ plainText: validated.serialized }).cipherTextBlob;

    // Serialised per project so the count is authoritative. The unique index backs the name check.
    const write = () =>
      agentVaultSkillDAL.transaction(async (tx) => {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-call
        await tx.raw("SELECT pg_advisory_xact_lock(?)", [PgSqlLock.CreateAgentVaultSkill(scoped.projectId)]);

        const existing = await agentVaultSkillDAL.findByNameInProject(
          { name: validated.name, projectId: scoped.projectId },
          tx
        );
        if (existing) throw new ConflictError({ message: duplicateNameMessage(validated.name) });

        const skillCount = await agentVaultSkillDAL.countInProject(scoped.projectId, tx);
        if (skillCount >= AGENT_VAULT_MAX_SKILLS) {
          throw new BadRequestError({
            message: `This project already has ${AGENT_VAULT_MAX_SKILLS} skills, the most allowed. Delete an unused one first.`
          });
        }

        const skill = await agentVaultSkillDAL.create(
          { projectId: scoped.projectId, name: validated.name, description: validated.description },
          tx
        );
        const version = await agentVaultSkillVersionDAL.create(
          {
            skillId: skill.id,
            version: 1,
            encryptedFiles,
            sha256: validated.sha256,
            sizeBytes: validated.sizeBytes,
            fileCount: validated.fileCount
          },
          tx
        );
        return { skill, version };
      });

    let result;
    try {
      result = await write();
    } catch (err) {
      if (isUniqueViolation(err)) throw new ConflictError({ message: duplicateNameMessage(validated.name) });
      throw err;
    }

    return {
      skill: projectSkill({ ...result.skill, latestVersion: result.version.version }),
      version: projectVersion(result.version)
    };
  };

  // The skill row lock serialises publishes and restores per skill, so two can't take the same number and the
  // unchanged check is authoritative. A skill deleted while this waited is gone once the lock is granted, so the
  // caller gets a 404. The name is read under the lock too, so previousName is the name this write replaced, and a
  // restore, which must never rename, can tell that a publish renamed the skill after it read the name.
  const $writeVersion = async ({
    skillId,
    projectId,
    allowRename,
    baseVersion,
    content
  }: {
    skillId: string;
    projectId: string;
    allowRename: boolean;
    baseVersion?: number;
    content: Pick<TAgentVaultSkillVersions, "sha256" | "sizeBytes" | "fileCount"> & {
      encryptedFiles: Buffer;
      name: string;
      description: string;
    };
  }) => {
    const write = () =>
      agentVaultSkillDAL.transaction(async (tx) => {
        const current = await agentVaultSkillDAL.lockByIdInProject({ id: skillId, projectId }, tx);
        if (!current) throw skillNotFound(skillId);

        const latest = await agentVaultSkillVersionDAL.findLatest(skillId, tx);
        if (latest?.sha256 === content.sha256) {
          const skill = await agentVaultSkillDAL.findSummaryByIdInProject({ id: skillId, projectId }, tx);
          return { skill: skill!, version: latest, unchanged: true, previousName: undefined };
        }

        const latestVersion = latest?.version ?? 0;
        if (baseVersion !== undefined && latestVersion !== baseVersion) {
          throw new ConflictError({
            message: `Version ${latestVersion} was published after you opened this skill. Review it, then save again.`
          });
        }

        const renamed = current.name !== content.name;
        if (renamed && !allowRename) {
          throw new ConflictError({
            message: `Skill '${content.name}' was renamed to '${current.name}' while this version was being restored. Try again.`
          });
        }
        if (renamed) {
          const taken = await agentVaultSkillDAL.findByNameInProject({ name: content.name, projectId }, tx);
          if (taken) throw new ConflictError({ message: duplicateNameMessage(content.name) });
        }

        const next = latestVersion + 1;
        const version = await agentVaultSkillVersionDAL.create(
          {
            skillId,
            version: next,
            encryptedFiles: content.encryptedFiles,
            sha256: content.sha256,
            sizeBytes: content.sizeBytes,
            fileCount: content.fileCount
          },
          tx
        );
        await agentVaultSkillDAL.updateById(
          skillId,
          renamed ? { name: content.name, description: content.description } : { description: content.description },
          tx
        );
        await agentVaultSkillVersionDAL.deleteOlderThan(
          { skillId, version: next - AGENT_VAULT_SKILL_VERSIONS_KEPT + 1 },
          tx
        );
        const skill = await agentVaultSkillDAL.findSummaryByIdInProject({ id: skillId, projectId }, tx);
        return { skill: skill!, version, unchanged: false, previousName: renamed ? current.name : undefined };
      });

    try {
      return await write();
    } catch (err) {
      if (isUniqueViolation(err)) throw new ConflictError({ message: duplicateNameMessage(content.name) });
      throw err;
    }
  };

  const updateSkill = async ({ skillId, files, baseVersion, ...scoped }: TUpdateSkillDTO) => {
    await $authorize(scoped, ProjectPermissionAgentVaultSkillActions.Edit);

    const skill = await $findSkill({ skillId, projectId: scoped.projectId });
    const validated = validateSkillFiles(files);
    assertSkillNameNotReserved(validated.name);

    // Checked again under the lock. This read only spares an unchanged upload the encrypt.
    const latest = await agentVaultSkillVersionDAL.findLatest(skill.id);
    if (latest?.sha256 === validated.sha256) {
      return { skill: projectSkill(skill), version: projectVersion(latest), unchanged: true };
    }

    const { encryptor } = await getProjectCipher(scoped.projectId);
    const encryptedFiles = encryptor({ plainText: validated.serialized }).cipherTextBlob;

    const written = await $writeVersion({
      skillId: skill.id,
      projectId: scoped.projectId,
      allowRename: true,
      baseVersion,
      content: {
        encryptedFiles,
        sha256: validated.sha256,
        sizeBytes: validated.sizeBytes,
        fileCount: validated.fileCount,
        name: validated.name,
        description: validated.description
      }
    });

    return {
      skill: projectSkill(written.skill),
      version: projectVersion(written.version),
      unchanged: written.unchanged,
      previousName: written.previousName
    };
  };

  const $findVersion = async ({ skill, version }: { skill: TAgentVaultSkillSummaryRow; version: number }) => {
    const row = await agentVaultSkillVersionDAL.findByVersion({ skillId: skill.id, version });
    if (!row) throw new NotFoundError({ message: `Version ${version} of skill '${skill.name}' not found` });
    return row;
  };

  const restoreVersion = async ({ skillId, version, ...scoped }: TSkillVersionDTO) => {
    await $authorize(scoped, ProjectPermissionAgentVaultSkillActions.Edit);

    const skill = await $findSkill({ skillId, projectId: scoped.projectId });
    const source = await $findVersion({ skill, version });

    // Checked again under the lock. This read only spares restoring the latest content the decrypt.
    const latest = await agentVaultSkillVersionDAL.findLatest(skill.id);
    if (latest?.sha256 === source.sha256) {
      return {
        skill: projectSkill(skill),
        version: projectVersion(latest),
        fromVersion: source.version,
        unchanged: true
      };
    }

    // The description lives on the skill, not the version, so it is read back out of the restored SKILL.md. A
    // version saved under older header rules may no longer parse, and that must not block restoring it.
    const { decryptor, encryptor } = await getProjectCipher(scoped.projectId);
    const files = deserializeSkillFiles(decryptor({ cipherTextBlob: source.encryptedFiles }));
    const manifest = files.find((file) => file.path === AGENT_VAULT_SKILL_MANIFEST);
    let header: { name: string; description: string } | undefined;
    if (manifest) {
      try {
        header = parseSkillHeader(Buffer.from(manifest.contentBase64, "base64"));
      } catch {
        header = undefined;
      }
    }

    let content: Parameters<typeof $writeVersion>[0]["content"] = {
      encryptedFiles: source.encryptedFiles,
      sha256: source.sha256,
      sizeBytes: source.sizeBytes,
      fileCount: source.fileCount,
      name: skill.name,
      description: header?.description ?? skill.description
    };

    // A restore never renames: a version saved under an earlier name gets the current name written into its
    // SKILL.md, so the files an agent installs agree with the skill they came from.
    if (manifest && header && header.name !== skill.name) {
      const rewritten = replaceSkillHeaderName(Buffer.from(manifest.contentBase64, "base64"), skill.name);
      if (!rewritten) {
        throw new BadRequestError({
          message: `Version ${source.version} of skill '${skill.name}' names '${header.name}' in ${AGENT_VAULT_SKILL_MANIFEST}, and its 'name' line could not be changed to '${skill.name}'. Publish a new version instead.`
        });
      }
      const validated = validateSkillFiles(
        files.map((file) => (file === manifest ? { ...file, contentBase64: rewritten.toString("base64") } : file))
      );
      if (validated.name !== skill.name) {
        throw new BadRequestError({
          message: `Version ${source.version} of skill '${skill.name}' could not be restored under its current name. Publish a new version instead.`
        });
      }
      content = {
        encryptedFiles: encryptor({ plainText: validated.serialized }).cipherTextBlob,
        sha256: validated.sha256,
        sizeBytes: validated.sizeBytes,
        fileCount: validated.fileCount,
        name: skill.name,
        description: validated.description
      };
    }

    const written = await $writeVersion({
      skillId: skill.id,
      projectId: scoped.projectId,
      allowRename: false,
      content
    });

    return {
      skill: projectSkill(written.skill),
      version: projectVersion(written.version),
      fromVersion: source.version,
      unchanged: written.unchanged
    };
  };

  // On a user's behalf it lists the skills a session for them could name, scoped like the services list.
  // granted narrows which skills are listed, not the bundles each one shows, the same as the services list.
  const listSkills = async ({ search, name, granted, limit, offset, onBehalfOf, ...scoped }: TListSkillsDTO) => {
    const reachability = await $authorizeGrantedRead(scoped);
    let scopeReach: TAgentVaultReach = granted ? heldReachOf(reachability) : reachability;
    if (onBehalfOf) {
      ({ reach: scopeReach } = await findOnBehalfOfListScope(
        { agentVaultDelegationDAL, userDAL, orgDAL, accessBundlePermissionService, actorContextService },
        { ...scoped, onBehalfOf, callerReach: reachability }
      ));
    }

    const { skills, totalCount } = await agentVaultSkillDAL.findForList({
      projectId: scoped.projectId,
      skillIds: await skillIdsReachedThrough(agentVaultSkillBundleDAL, scopeReach),
      search,
      name,
      limit,
      offset
    });
    const bundlesBySkill = await agentVaultSkillBundleDAL.findBundlesForSkills(
      skills.map((skill) => skill.id),
      onBehalfOf ? scopeReach.accessBundleIds : reachability.accessBundleIds
    );
    const grantedIds = onBehalfOf ? (scopeReach.grantedSkillIds ?? []) : reachability.heldSkillIds;
    return {
      skills: skills.map((skill): TAgentVaultSkillWithBundles => ({
        ...projectSkill(skill),
        accessBundles: bundlesBySkill.get(skill.id) ?? [],
        isGranted: grantedIds.includes(skill.id)
      })),
      totalCount
    };
  };

  // A skill the member is granted neither directly nor on a bundle they can reach is a 404, never a 403, which would
  // confirm the id exists.
  const getSkill = async ({ skillId, ...scoped }: TSkillByIdDTO) => {
    const reachability = await $authorizeGrantedRead(scoped);

    const skill = await $findSkill({ skillId, projectId: scoped.projectId });
    const accessBundles = await agentVaultSkillBundleDAL.findBundlesForSkill(skill.id, reachability.accessBundleIds);
    const isGranted = reachability.heldSkillIds.includes(skill.id);
    if (reachability.accessBundleIds && !accessBundles.length && !isGranted) throw skillNotFound(skillId);
    const latest = await $findVersion({ skill, version: skill.latestVersion });

    const { decryptor } = await getProjectCipher(scoped.projectId);
    const files = deserializeSkillFiles(decryptor({ cipherTextBlob: latest.encryptedFiles }));
    return { skill: { ...projectSkill(skill), accessBundles, isGranted, files }, version: latest.version };
  };

  // Every agent gets the built-in skill whatever bundle it runs with, so a member doesn't need a bundle to read it.
  const getBuiltinSkill = async (scoped: TAgentVaultSkillScoped) => {
    await $authorize(scoped, ProjectPermissionAgentVaultSkillActions.Read);
    const { id, name, description, sha256, files } = await getAgentVaultBuiltinSkill();
    return { id, name, description, sha256, files };
  };

  // Version history is for the people who can publish and restore, so it checks Edit rather than Read.
  const listVersions = async ({ skillId, ...scoped }: TSkillByIdDTO) => {
    await $authorize(scoped, ProjectPermissionAgentVaultSkillActions.Edit);

    const skill = await $findSkill({ skillId, projectId: scoped.projectId });
    const versions = await agentVaultSkillVersionDAL.findBySkillId(skill.id);
    return { versions: versions.map(projectVersion) };
  };

  // A member reads only the latest version of a skill they can reach; anything else is a 404, as for a skill or
  // version that does not exist.
  const getVersionFiles = async ({ skillId, version, ...scoped }: TSkillVersionDTO) => {
    const { accessBundleIds, grantedSkillIds } = await $authorizeRead(scoped);

    const skill = await $findSkill({ skillId, projectId: scoped.projectId });
    if (accessBundleIds) {
      const isReachable =
        grantedSkillIds?.includes(skill.id) ||
        (await agentVaultSkillBundleDAL.isSkillReachable(skill.id, accessBundleIds));
      if (!isReachable) throw skillNotFound(skillId);
      if (version !== skill.latestVersion) {
        throw new NotFoundError({ message: `Version ${version} of skill '${skill.name}' not found` });
      }
    }
    const row = await $findVersion({ skill, version });

    const { decryptor } = await getProjectCipher(scoped.projectId);
    const files = deserializeSkillFiles(decryptor({ cipherTextBlob: row.encryptedFiles }));
    return { skill: projectSkill(skill), version: { ...projectVersion(row), files } };
  };

  // The bundle links go with the skill through the foreign key; their names are returned for the audit event. Its grants
  // have no foreign key, so they are deleted under the skill's row lock, the one granting it takes.
  const deleteSkill = async ({ skillId, ...scoped }: TSkillByIdDTO) => {
    await $authorize(scoped, ProjectPermissionAgentVaultSkillActions.Delete);

    return agentVaultSkillDAL.transaction(async (tx) => {
      const locked = await agentVaultSkillDAL.lockByIdInProject({ id: skillId, projectId: scoped.projectId }, tx);
      if (!locked) throw skillNotFound(skillId);

      const skill = await agentVaultSkillDAL.findSummaryByIdInProject(
        { id: locked.id, projectId: scoped.projectId },
        tx
      );
      const accessBundles = await agentVaultSkillBundleDAL.findBundlesForSkill(locked.id, null, tx);
      await membershipDAL.delete(agentVaultGrantScope(scoped.projectId, ResourceType.AgentVaultSkill, locked.id), tx);
      await agentVaultSkillDAL.deleteById(locked.id, tx);

      return { skill: projectSkill(skill!), removedFromBundles: accessBundles };
    });
  };

  const toBundleSkill = (
    skill: { id: string; name: string; description: string },
    latest: TAgentVaultSkillVersionRow | undefined
  ): TAgentVaultBundleSkill => ({
    id: skill.id,
    name: skill.name,
    description: skill.description,
    latestVersion: latest?.version ?? 0
  });

  // A bundle the caller cannot reach is a 404, as in the access bundle service.
  const listBundleSkills = async ({ accessBundleId, ...scoped }: TBundleSkillsDTO) => {
    const { accessBundleIds } = await $authorizeRead(scoped);

    const bundle = await agentVaultAccessBundleDAL.findByIdInProject({
      id: accessBundleId,
      projectId: scoped.projectId
    });
    // Postgres compares uuids case-insensitively but this list does not, so an uppercase id would miss.
    if (!bundle || (accessBundleIds && !accessBundleIds.includes(accessBundleId.toLowerCase()))) {
      throw bundleNotFound(accessBundleId);
    }

    return { skills: await agentVaultSkillBundleDAL.findSkillsForBundle(bundle.id) };
  };

  // The bundle is locked first, as every other bundle write does, then the skill, so a skill delete can't run
  // between the check and the insert.
  // All or nothing: one skill that's missing, or going over the bundle's limit, stops the rest. Skills already in the
  // bundle are skipped.
  const addToBundle = async ({ accessBundleId, skillIds, ...scoped }: TAddBundleSkillsDTO) => {
    await $authorizeBundleLink(scoped);
    const requestedIds = [...new Set(skillIds.map((id) => id.toLowerCase()))];

    const add = () =>
      agentVaultSkillDAL.transaction(async (tx) => {
        const bundle = await agentVaultAccessBundleDAL.lockByIdInProject(
          { id: accessBundleId, projectId: scoped.projectId },
          tx
        );
        if (!bundle) throw bundleNotFound(accessBundleId);

        // Locked in ID order, so two requests naming the same skills can't each hold one the other needs.
        const lockedById = new Map<string, { id: string; name: string; description: string }>();
        for (const id of [...requestedIds].sort()) {
          // eslint-disable-next-line no-await-in-loop
          const skill = await agentVaultSkillDAL.lockByIdInProject({ id, projectId: scoped.projectId }, tx);
          if (!skill) throw skillNotFound(id);
          lockedById.set(id, skill);
        }

        const toAdd: { id: string; name: string; description: string }[] = [];
        const skipped: { id: string; name: string }[] = [];
        for (const id of requestedIds) {
          const skill = lockedById.get(id) as { id: string; name: string; description: string };
          // eslint-disable-next-line no-await-in-loop
          if (await agentVaultSkillBundleDAL.findOne({ accessBundleId: bundle.id, skillId: skill.id }, tx)) {
            skipped.push({ id: skill.id, name: skill.name });
          } else {
            toAdd.push(skill);
          }
        }

        const bundleSkillCount = await agentVaultSkillBundleDAL.countForBundle(bundle.id, tx);
        if (bundleSkillCount + toAdd.length > AGENT_VAULT_MAX_SKILLS_PER_BUNDLE) {
          const room = Math.max(AGENT_VAULT_MAX_SKILLS_PER_BUNDLE - bundleSkillCount, 0);
          throw new BadRequestError({
            message:
              room === 0
                ? `This access bundle already has ${AGENT_VAULT_MAX_SKILLS_PER_BUNDLE} skills, the maximum. Remove one to add another.`
                : `This access bundle has ${bundleSkillCount} skills and can hold ${AGENT_VAULT_MAX_SKILLS_PER_BUNDLE}, so only ${room} more can be added.`
          });
        }

        const skills: TAgentVaultBundleSkill[] = [];
        for (const skill of toAdd) {
          // eslint-disable-next-line no-await-in-loop
          await agentVaultSkillBundleDAL.create({ accessBundleId: bundle.id, skillId: skill.id }, tx);
          // eslint-disable-next-line no-await-in-loop
          const latest = await agentVaultSkillVersionDAL.findLatest(skill.id, tx);
          skills.push(toBundleSkill(skill, latest));
        }
        return { skills, skipped, accessBundle: { id: bundle.id, name: bundle.name } };
      });

    try {
      return await add();
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ConflictError({
          message: "One of these skills was added to this access bundle at the same time. Try again."
        });
      }
      throw err;
    }
  };

  const removeFromBundle = async ({ accessBundleId, skillId, ...scoped }: TBundleSkillDTO) => {
    await $authorizeBundleLink(scoped);

    return agentVaultSkillDAL.transaction(async (tx) => {
      const bundle = await agentVaultAccessBundleDAL.lockByIdInProject(
        { id: accessBundleId, projectId: scoped.projectId },
        tx
      );
      if (!bundle) throw bundleNotFound(accessBundleId);

      const skill = await agentVaultSkillDAL.findSummaryByIdInProject({ id: skillId, projectId: scoped.projectId }, tx);
      if (!skill) throw skillNotFound(skillId);

      const [removed] = await agentVaultSkillBundleDAL.delete({ accessBundleId: bundle.id, skillId: skill.id }, tx);
      if (!removed) {
        throw new NotFoundError({
          message: `The skill '${skill.name}' isn't in the access bundle '${bundle.name}'.`
        });
      }

      const latest = await agentVaultSkillVersionDAL.findLatest(skill.id, tx);
      return { skill: toBundleSkill(skill, latest), accessBundle: { id: bundle.id, name: bundle.name } };
    });
  };

  return {
    createSkill,
    updateSkill,
    restoreVersion,
    listSkills,
    getSkill,
    getBuiltinSkill,
    listVersions,
    getVersionFiles,
    deleteSkill,
    listBundleSkills,
    addToBundle,
    removeFromBundle
  };
};
