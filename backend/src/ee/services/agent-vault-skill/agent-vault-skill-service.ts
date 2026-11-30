import { TAgentVaultSkillVersions } from "@app/db/schemas";
import { TAccessBundlePermissionService } from "@app/domains/agent-vault/agent-vault/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TActorContextService } from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermissionActions,
  ProjectPermissionAgentVaultAccessBundleActions,
  ProjectPermissionAgentVaultSkillActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { PgSqlLock } from "@app/keystore/keystore";
import { BadRequestError, ConflictError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TRoleDALFactory } from "@app/services/role/role-dal";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { TAgentVaultAccessBundleDALFactory } from "../agent-vault-access-bundle/agent-vault-access-bundle-dal";
import { TAgentVaultDelegationDALFactory } from "../agent-vault-delegation/agent-vault-delegation-dal";
import { findOnBehalfOfListScope } from "../agent-vault-delegation/agent-vault-on-behalf-of-fns";
import { isUniqueViolation } from "../agent-vault/agent-vault-db-error-fns";
import {
  agentVaultAccessBundleSubject,
  agentVaultSkillSubject,
  getAgentVaultPermission,
  getAgentVaultReachability,
  TAgentVaultReach,
  unionWithin,
  usableSkillIdsOf,
  withoutDeniedOnItsOwn,
  visibleIdsWithin
} from "../agent-vault/agent-vault-permission";
import { TAgentVaultReachDALFactory } from "../agent-vault/agent-vault-reach-dal";
import { bundleUseTargets, findRolesThatCanUse } from "../agent-vault/agent-vault-role-use-fns";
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
  agentVaultAccessBundleDAL: Pick<
    TAgentVaultAccessBundleDALFactory,
    "findByIdInProject" | "lockByIdInProject" | "countRoleHolders"
  >;
  roleDAL: Pick<TRoleDALFactory, "find">;
  accessBundlePermissionService: Pick<TAccessBundlePermissionService, "getAgentVaultPermission">;
  actorContextService: Pick<TActorContextService, "forPrincipal">;
  agentVaultReachDAL: Pick<
    TAgentVaultReachDALFactory,
    "findAccessBundleIds" | "findServiceIds" | "findSkillIds" | "findSkillIdsInAnyBundle"
  >;
  kmsDataKeyService: TKmsDataKeyService;
  agentVaultDelegationDAL: Pick<TAgentVaultDelegationDALFactory, "findForIdentity" | "coversUser">;
  userDAL: Pick<TUserDALFactory, "findOne">;
  orgDAL: Pick<TOrgDALFactory, "findEffectiveOrgMembership">;
};

export type TAgentVaultSkillServiceFactory = ReturnType<typeof agentVaultSkillServiceFactory>;

export const agentVaultSkillServiceFactory = ({
  agentVaultSkillDAL,
  agentVaultSkillVersionDAL,
  agentVaultSkillBundleDAL,
  agentVaultAccessBundleDAL,
  accessBundlePermissionService,
  actorContextService,
  agentVaultReachDAL,
  kmsDataKeyService,
  agentVaultDelegationDAL,
  userDAL,
  orgDAL,
  roleDAL
}: TAgentVaultSkillServiceFactoryDep) => {
  const getProjectCipher = (projectId: string) =>
    kmsDataKeyService.createCipherPairWithDataKey({ type: KmsDataKey.SecretManager, projectId });

  const $getPermission = async (scoped: TAgentVaultSkillScoped) =>
    (await getAgentVaultPermission({ accessBundlePermissionService }, scoped)).permission;

  const $authorize = async (scoped: TAgentVaultSkillScoped, action: ProjectPermissionAgentVaultSkillActions) => {
    const permission = await $getPermission(scoped);
    permission.assert({ action, subject: ProjectPermissionSub.AgentVaultSkills });
  };

  const skillNotFound = (skillId: string) => new NotFoundError({ message: `Skill with ID '${skillId}' not found` });

  const bundleNotFound = (accessBundleId: string) =>
    new NotFoundError({ message: `Access bundle with ID '${accessBundleId}' not found` });

  // The skills the caller can see: those they can read or use, and those a bundle they can use holds (null for all of
  // them). A read by id uses it as is, so a skill the caller can't see is a 404 whatever their roles, never a 403 that
  // would confirm the id exists.
  const $readScope = async (scoped: TAgentVaultSkillScoped) => {
    const reachability = await getAgentVaultReachability({ accessBundlePermissionService, agentVaultReachDAL }, scoped);
    const { permission } = reachability;
    const visibleSkillIds = unionWithin(
      await visibleIdsWithin(permission, {
        subjectType: ProjectPermissionSub.AgentVaultSkills,
        field: "skillId",
        loadIds: () => agentVaultReachDAL.findSkillIds(scoped.projectId)
      }),
      await usableSkillIdsOf({ agentVaultSkillBundleDAL, agentVaultReachDAL }, reachability, scoped.projectId)
    );
    return { reachability, visibleSkillIds };
  };

  // Checked on the skill itself, with no subject-wide check first. The route already answers 404 for a skill that
  // doesn't exist, so a refusal on one the caller can't see answers 404 too, or the 403 would confirm it exists; that
  // holds even for a caller with no rule on skills at all.
  const $authorizeSkill = async (
    scoped: TAgentVaultSkillScoped,
    action: ProjectPermissionAgentVaultSkillActions,
    skillId: string
  ) => {
    const permission = await $getPermission(scoped);
    const check = { action, ...agentVaultSkillSubject(skillId) };
    if (permission.cannot(check)) {
      const { visibleSkillIds } = await $readScope(scoped);
      if (visibleSkillIds !== null && !visibleSkillIds.includes(skillId.toLowerCase())) throw skillNotFound(skillId);
      permission.assert(check);
    }
    return permission;
  };

  // A list: someone who can't read or use any skill, or use any bundle, gets a 403 rather than an empty list.
  const $authorizeRead = async (scoped: TAgentVaultSkillScoped) => {
    const scope = await $readScope(scoped);
    const { permission } = scope.reachability;
    if (
      permission.cannot({
        action: ProjectPermissionAgentVaultSkillActions.Read,
        subject: ProjectPermissionSub.AgentVaultSkills
      }) &&
      permission.cannot({
        action: ProjectPermissionAgentVaultSkillActions.Use,
        subject: ProjectPermissionSub.AgentVaultSkills
      }) &&
      permission.cannot({
        action: ProjectPermissionAgentVaultAccessBundleActions.Use,
        subject: ProjectPermissionSub.AgentVaultAccessBundles
      })
    ) {
      permission.assert({
        action: ProjectPermissionAgentVaultSkillActions.Read,
        subject: ProjectPermissionSub.AgentVaultSkills
      });
    }
    return scope;
  };

  // Adding or removing a skill changes what a bundle hands out, so it is an edit of that bundle, as linking a service is.
  // addToBundle also checks each skill it adds.
  // A bundle the caller can't see answers 404, as a missing one does, so the refusal can't confirm it exists.
  const $authorizeBundleLink = async (scoped: TAgentVaultSkillScoped, accessBundleId: string) => {
    const permission = await $getPermission(scoped);
    const target = agentVaultAccessBundleSubject(accessBundleId);
    const edit = { action: ProjectPermissionAgentVaultAccessBundleActions.Edit, ...target };
    if (permission.cannot(edit)) {
      if (
        permission.cannot({ action: ProjectPermissionAgentVaultAccessBundleActions.Read, ...target }) &&
        permission.cannot({ action: ProjectPermissionAgentVaultAccessBundleActions.Use, ...target })
      ) {
        throw bundleNotFound(accessBundleId);
      }
      permission.assert(edit);
    }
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
    await $authorizeSkill(scoped, ProjectPermissionAgentVaultSkillActions.Edit, skillId);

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
    await $authorizeSkill(scoped, ProjectPermissionAgentVaultSkillActions.Edit, skillId);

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
  const listSkills = async ({ search, name, limit, offset, onBehalfOf, ...scoped }: TListSkillsDTO) => {
    const { reachability, visibleSkillIds } = await $authorizeRead(scoped);
    let scopeReach: TAgentVaultReach = reachability;
    let skillIds = visibleSkillIds;
    if (onBehalfOf) {
      const scope = await findOnBehalfOfListScope(
        {
          agentVaultDelegationDAL,
          userDAL,
          orgDAL,
          accessBundlePermissionService,
          actorContextService,
          agentVaultReachDAL
        },
        { ...scoped, onBehalfOf, callerReach: reachability }
      );
      scopeReach = scope.reach;
      // Mint refuses a skill either side denies on its own, so the list leaves those out.
      skillIds = await withoutDeniedOnItsOwn(
        scope.userPermission ? [reachability.permission, scope.userPermission] : [reachability.permission],
        "skill",
        await usableSkillIdsOf({ agentVaultSkillBundleDAL, agentVaultReachDAL }, scopeReach, scoped.projectId),
        () => agentVaultReachDAL.findSkillIds(scoped.projectId)
      );
    }

    const { skills, totalCount } = await agentVaultSkillDAL.findForList({
      projectId: scoped.projectId,
      skillIds,
      search,
      name,
      limit,
      offset
    });
    const bundlesBySkill = await agentVaultSkillBundleDAL.findBundlesForSkills(
      skills.map((skill) => skill.id),
      scopeReach.accessBundleIds
    );
    return {
      skills: skills.map((skill): TAgentVaultSkillWithBundles => ({
        ...projectSkill(skill),
        accessBundles: bundlesBySkill.get(skill.id) ?? []
      })),
      totalCount
    };
  };

  const getSkill = async ({ skillId, ...scoped }: TSkillByIdDTO) => {
    const { reachability, visibleSkillIds } = await $readScope(scoped);

    const skill = await $findSkill({ skillId, projectId: scoped.projectId });
    if (visibleSkillIds && !visibleSkillIds.includes(skill.id)) throw skillNotFound(skillId);
    const accessBundles = await agentVaultSkillBundleDAL.findBundlesForSkill(skill.id, reachability.accessBundleIds);
    const latest = await $findVersion({ skill, version: skill.latestVersion });

    const { decryptor } = await getProjectCipher(scoped.projectId);
    const files = deserializeSkillFiles(decryptor({ cipherTextBlob: latest.encryptedFiles }));
    return { skill: { ...projectSkill(skill), accessBundles, files }, version: latest.version };
  };

  // Who can put a skill in a session: roles that use it, or use a bundle that holds it. A skill the caller can't see is a
  // 404, as on a read.
  const listSkillRoles = async ({ skillId, ...scoped }: TSkillByIdDTO) => {
    const { reachability, visibleSkillIds } = await $readScope(scoped);
    const skill = await $findSkill({ skillId, projectId: scoped.projectId });
    if (visibleSkillIds && !visibleSkillIds.includes(skill.id)) throw skillNotFound(skillId);
    reachability.permission.assert({ action: ProjectPermissionActions.Read, subject: ProjectPermissionSub.Role });

    const bundles = await agentVaultSkillBundleDAL.findBundlesForSkill(skill.id, null);
    return {
      roles: await findRolesThatCanUse(
        { roleDAL, agentVaultAccessBundleDAL },
        {
          projectId: scoped.projectId,
          targets: [
            { subjectType: ProjectPermissionSub.AgentVaultSkills, field: "skillId", id: skill.id },
            ...bundleUseTargets(bundles.map((bundle) => bundle.id))
          ]
        }
      )
    };
  };

  // Every agent gets the built-in skill whatever it runs with, and it holds no project data, so any member of the
  // project can read it.
  const getBuiltinSkill = async (scoped: TAgentVaultSkillScoped) => {
    await $getPermission(scoped);
    const { id, name, description, sha256, files } = await getAgentVaultBuiltinSkill();
    return { id, name, description, sha256, files };
  };

  // Version history is for the people who can publish and restore, so it checks Edit rather than Read.
  const listVersions = async ({ skillId, ...scoped }: TSkillByIdDTO) => {
    await $authorizeSkill(scoped, ProjectPermissionAgentVaultSkillActions.Edit, skillId);

    const skill = await $findSkill({ skillId, projectId: scoped.projectId });
    const versions = await agentVaultSkillVersionDAL.findBySkillId(skill.id);
    return { versions: versions.map(projectVersion) };
  };

  // Someone who can't edit the skill reads only the latest version of one they can see; anything else is a 404, as for a
  // skill or version that does not exist.
  const getVersionFiles = async ({ skillId, version, ...scoped }: TSkillVersionDTO) => {
    const { reachability, visibleSkillIds } = await $readScope(scoped);

    const skill = await $findSkill({ skillId, projectId: scoped.projectId });
    if (visibleSkillIds && !visibleSkillIds.includes(skill.id)) throw skillNotFound(skillId);
    if (
      version !== skill.latestVersion &&
      reachability.permission.cannot({
        action: ProjectPermissionAgentVaultSkillActions.Edit,
        ...agentVaultSkillSubject(skill.id)
      })
    ) {
      throw new NotFoundError({ message: `Version ${version} of skill '${skill.name}' not found` });
    }
    const row = await $findVersion({ skill, version });

    const { decryptor } = await getProjectCipher(scoped.projectId);
    const files = deserializeSkillFiles(decryptor({ cipherTextBlob: row.encryptedFiles }));
    return { skill: projectSkill(skill), version: { ...projectVersion(row), files } };
  };

  // The bundle links go with the skill through the foreign key; their names are returned for the audit event.
  const deleteSkill = async ({ skillId, ...scoped }: TSkillByIdDTO) => {
    await $authorizeSkill(scoped, ProjectPermissionAgentVaultSkillActions.Delete, skillId);

    return agentVaultSkillDAL.transaction(async (tx) => {
      const locked = await agentVaultSkillDAL.lockByIdInProject({ id: skillId, projectId: scoped.projectId }, tx);
      if (!locked) throw skillNotFound(skillId);

      const skill = await agentVaultSkillDAL.findSummaryByIdInProject(
        { id: locked.id, projectId: scoped.projectId },
        tx
      );
      const accessBundles = await agentVaultSkillBundleDAL.findBundlesForSkill(locked.id, null, tx);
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

  // A bundle the caller cannot see is a 404, as in the access bundle service.
  const listBundleSkills = async ({ accessBundleId, ...scoped }: TBundleSkillsDTO) => {
    const { reachability } = await $readScope(scoped);
    const { permission } = reachability;

    const bundle = await agentVaultAccessBundleDAL.findByIdInProject({
      id: accessBundleId,
      projectId: scoped.projectId
    });
    const canSee =
      bundle &&
      (permission.can({
        action: ProjectPermissionAgentVaultAccessBundleActions.Read,
        ...agentVaultAccessBundleSubject(bundle.id)
      }) ||
        permission.can({
          action: ProjectPermissionAgentVaultAccessBundleActions.Use,
          ...agentVaultAccessBundleSubject(bundle.id)
        }));
    if (!bundle || !canSee) throw bundleNotFound(accessBundleId);

    return { skills: await agentVaultSkillBundleDAL.findSkillsForBundle(bundle.id) };
  };

  // The bundle is locked first, as every other bundle write does, then the skill, so a skill delete can't run
  // between the check and the insert.
  // All or nothing: one skill that's missing, or going over the bundle's limit, stops the rest. Skills already in the
  // bundle are skipped.
  const addToBundle = async ({ accessBundleId, skillIds, ...scoped }: TAddBundleSkillsDTO) => {
    await $authorizeBundleLink(scoped, accessBundleId);
    const requestedIds = [...new Set(skillIds.map((id) => id.toLowerCase()))];
    // Everyone who can use the bundle gets every skill in it, so adding a skill takes a role that lets the caller use it
    // directly. Using it through another bundle doesn't count: that bundle may hand it out only beside others that limit
    // it, and copying it alone would drop them.
    const { reachability, visibleSkillIds } = await $readScope(scoped);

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
          if (
            reachability.permission.cannot({
              action: ProjectPermissionAgentVaultSkillActions.Use,
              ...agentVaultSkillSubject(skill.id)
            })
          ) {
            // One the caller can't see answers as a missing one would, so the request can't confirm the id exists.
            if (visibleSkillIds !== null && !visibleSkillIds.includes(skill.id)) throw skillNotFound(id);
            throw new ForbiddenRequestError({
              message: `You can't add the skill '${skill.name}' to an access bundle, because none of your roles lets you use it directly. Using it through another access bundle doesn't count.`
            });
          }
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
    await $authorizeBundleLink(scoped, accessBundleId);

    return agentVaultSkillDAL.transaction(async (tx) => {
      const bundle = await agentVaultAccessBundleDAL.lockByIdInProject(
        { id: accessBundleId, projectId: scoped.projectId },
        tx
      );
      if (!bundle) throw bundleNotFound(accessBundleId);

      const skill = await agentVaultSkillDAL.findSummaryByIdInProject({ id: skillId, projectId: scoped.projectId }, tx);
      const [removed] = skill
        ? await agentVaultSkillBundleDAL.delete({ accessBundleId: bundle.id, skillId: skill.id }, tx)
        : [];
      // One answer for a missing skill and one outside the bundle, without its name: a bundle editor may not be able to
      // see every skill in the project.
      if (!skill || !removed) {
        throw new NotFoundError({
          message: `Skill with ID '${skillId}' isn't in the access bundle '${bundle.name}'.`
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
    listSkillRoles,
    getBuiltinSkill,
    listVersions,
    getVersionFiles,
    deleteSkill,
    listBundleSkills,
    addToBundle,
    removeFromBundle
  };
};
