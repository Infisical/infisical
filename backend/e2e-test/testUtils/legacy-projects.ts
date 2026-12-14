import nodeCrypto from "node:crypto";

import { OrgMembershipRole, ProjectMembershipRole, ProjectType, ProjectVersion, TableName } from "@app/db/schemas";
import { crypto, SymmetricKeySize } from "@app/lib/crypto/cryptography";
import { generateUserSrpKeys } from "@app/lib/crypto/srp";

import { addUserMembership, createUser } from "./users";

// Who holds the project key, besides the member who reads the project through the API afterwards.
// - bot: an active project bot (the server unwraps it with the root key)
// - server-held-member: a member whose private key the server stored at login
// - password-member: a member whose private key only their password opens
// - none: nobody, which only a project without secrets can move with
export type TLegacyKeyHolder = "bot" | "server-held-member" | "password-member" | "none";

type TKeyPair = { publicKey: string; privateKey: string };

const encryptForProject = (plaintext: string, projectKey: string) => {
  const { ciphertext, iv, tag } = crypto
    .encryption()
    .symmetric()
    .encrypt({ plaintext, key: projectKey, keySize: SymmetricKeySize.Bits128 });
  return { ciphertext, iv, tag };
};

const wrapProjectKey = (projectKey: string, receiverPublicKey: string, sender: TKeyPair) =>
  crypto.encryption().asymmetric().encrypt(projectKey, receiverPublicKey, sender.privateKey);

// The user who shared the key, like the ghost user of a V2 project. Their public key is what opens every copy.
const createKeySender = async () => {
  const { userId } = await createUser("legacy-key-sender");
  const keys = await crypto.encryption().asymmetric().generateKeyPair();
  await testDb(TableName.UserEncryptionKey).insert({ userId, publicKey: keys.publicKey, encryptionVersion: 2 });
  return { userId, keys };
};

const giveMemberAKey = async (dto: {
  projectId: string;
  orgId: string;
  projectKey: string;
  sender: Awaited<ReturnType<typeof createKeySender>>;
  serverHeld: boolean;
}) => {
  const { userId, username } = await createUser("legacy-key-holder");
  const password = `pw-${nodeCrypto.randomUUID()}`;
  const keys = await generateUserSrpKeys(username, password);

  const serverHeld = dto.serverHeld
    ? crypto.encryption().symmetric().encryptWithRootEncryptionKey(keys.plainPrivateKey)
    : undefined;
  await testDb(TableName.UserEncryptionKey).insert({
    userId,
    encryptionVersion: 2,
    publicKey: keys.publicKey,
    encryptedPrivateKey: keys.encryptedPrivateKey,
    iv: keys.encryptedPrivateKeyIV,
    tag: keys.encryptedPrivateKeyTag,
    protectedKey: keys.protectedKey,
    protectedKeyIV: keys.protectedKeyIV,
    protectedKeyTag: keys.protectedKeyTag,
    salt: keys.salt,
    verifier: keys.verifier,
    serverEncryptedPrivateKey: serverHeld?.ciphertext,
    serverEncryptedPrivateKeyIV: serverHeld?.iv,
    serverEncryptedPrivateKeyTag: serverHeld?.tag,
    serverEncryptedPrivateKeyEncoding: serverHeld?.encoding
  });

  await addUserMembership({ userId, orgId: dto.orgId, role: OrgMembershipRole.Member });
  await addUserMembership({ userId, orgId: dto.orgId, projectId: dto.projectId, role: ProjectMembershipRole.Member });

  const wrapped = wrapProjectKey(dto.projectKey, keys.publicKey, dto.sender.keys);
  await testDb(TableName.ProjectKeys).insert({
    projectId: dto.projectId,
    receiverId: userId,
    senderId: dto.sender.userId,
    encryptedKey: wrapped.ciphertext,
    nonce: wrapped.nonce
  });

  return { userId, password };
};

const giveBotTheKey = async (dto: {
  projectId: string;
  projectKey: string;
  isActive?: boolean;
  sender: Awaited<ReturnType<typeof createKeySender>>;
}) => {
  const botKeys = await crypto.encryption().asymmetric().generateKeyPair();
  const wrappedPrivateKey = crypto.encryption().symmetric().encryptWithRootEncryptionKey(botKeys.privateKey);
  const wrappedProjectKey = wrapProjectKey(dto.projectKey, botKeys.publicKey, dto.sender.keys);
  await testDb(TableName.ProjectBot).insert({
    name: "Infisical Bot",
    projectId: dto.projectId,
    isActive: dto.isActive ?? true,
    publicKey: botKeys.publicKey,
    encryptedPrivateKey: wrappedPrivateKey.ciphertext,
    iv: wrappedPrivateKey.iv,
    tag: wrappedPrivateKey.tag,
    algorithm: wrappedPrivateKey.algorithm,
    keyEncoding: wrappedPrivateKey.encoding,
    encryptedProjectKey: wrappedProjectKey.ciphertext,
    encryptedProjectKeyNonce: wrappedProjectKey.nonce,
    senderId: dto.sender.userId
  });
};

// Writes a V1 or V2 project row by row, the way the old end-to-end encrypted clients left them: no API can create
// one any more. The reader (normally the seed user) is made an admin so the project can be read back after it moves.
export const createLegacyProject = async (dto: {
  orgId: string;
  readerUserId: string;
  keyHolder: TLegacyKeyHolder;
  version?: ProjectVersion.V1 | ProjectVersion.V2;
}) => {
  const projectKey = nodeCrypto.randomBytes(16).toString("hex");
  const slug = `legacy-${nodeCrypto.randomUUID().slice(0, 8)}`;

  const [project] = await testDb(TableName.Project)
    .insert({
      name: slug,
      slug,
      orgId: dto.orgId,
      type: ProjectType.SecretManager,
      version: dto.version ?? ProjectVersion.V1
    })
    .returning("*");
  const [env] = await testDb(TableName.Environment)
    .insert({ name: "Development", slug: "dev", projectId: project.id, position: 1 })
    .returning("*");
  const [folder] = await testDb(TableName.SecretFolder)
    .insert({ name: "root", envId: env.id, parentId: null })
    .returning("*");
  const envIdByFolderId = new Map<string, string>([[folder.id as string, env.id as string]]);

  await addUserMembership({
    userId: dto.readerUserId,
    orgId: dto.orgId,
    projectId: project.id,
    role: ProjectMembershipRole.Admin
  });

  const sender = await createKeySender();
  const createdUserIds = [sender.userId];

  if (dto.keyHolder === "bot") {
    await giveBotTheKey({ projectId: project.id, projectKey, sender });
  } else if (dto.keyHolder === "server-held-member" || dto.keyHolder === "password-member") {
    const keyHolder = await giveMemberAKey({
      projectId: project.id,
      orgId: dto.orgId,
      projectKey,
      sender,
      serverHeld: dto.keyHolder === "server-held-member"
    });
    createdUserIds.push(keyHolder.userId);
  }

  // Writes the secret and one version per value, oldest first; the secret holds the last value. Without a folder it
  // goes in the dev root; with a user it is that user's personal override.
  const addSecret = async (secret: {
    key: string;
    values: string[];
    comment?: string;
    tagIds?: string[];
    folderId?: string;
    userId?: string;
    // No version rows at all, like a value an old integration wrote.
    withoutVersions?: boolean;
  }) => {
    const folderId = secret.folderId ?? (folder.id as string);
    const envId = envIdByFolderId.get(folderId);
    const owner = secret.userId ? { type: "personal", userId: secret.userId } : { type: "shared", userId: null };
    const key = encryptForProject(secret.key, projectKey);
    const comment = secret.comment ? encryptForProject(secret.comment, projectKey) : undefined;
    const encryptedFields = (value: string) => {
      const encryptedValue = encryptForProject(value, projectKey);
      return {
        secretKeyCiphertext: key.ciphertext,
        secretKeyIV: key.iv,
        secretKeyTag: key.tag,
        secretValueCiphertext: encryptedValue.ciphertext,
        secretValueIV: encryptedValue.iv,
        secretValueTag: encryptedValue.tag,
        secretCommentCiphertext: comment?.ciphertext,
        secretCommentIV: comment?.iv,
        secretCommentTag: comment?.tag
      };
    };

    const [inserted] = await testDb(TableName.Secret)
      .insert({
        folderId,
        version: secret.values.length,
        ...owner,
        ...encryptedFields(secret.values[secret.values.length - 1])
      })
      .returning("id");
    const secretId = (inserted as { id: string }).id;
    const versions = secret.withoutVersions
      ? []
      : await testDb(TableName.SecretVersion)
          .insert(
            secret.values.map((value, i) => ({
              secretId,
              folderId,
              envId,
              version: i + 1,
              ...owner,
              ...encryptedFields(value)
            }))
          )
          .returning("id");

    if (secret.tagIds?.length) {
      await testDb(TableName.JnSecretTag).insert(
        secret.tagIds.map((tagId) => ({ secretsId: secretId, secret_tagsId: tagId }))
      );
    }
    if (secret.tagIds?.length && versions.length) {
      await testDb(TableName.SecretVersionTag).insert(
        versions.flatMap(({ id }: { id: string }) =>
          (secret.tagIds ?? []).map((tagId) => ({ secret_versionsId: id, secret_tagsId: tagId }))
        )
      );
    }
    return secretId;
  };

  // A version left behind by a secret that was deleted.
  const addVersionOfDeletedSecret = async (secret: { key: string; value: string }) => {
    const key = encryptForProject(secret.key, projectKey);
    const value = encryptForProject(secret.value, projectKey);
    await testDb(TableName.SecretVersion).insert({
      secretId: nodeCrypto.randomUUID(),
      folderId: folder.id,
      envId: env.id,
      version: 1,
      secretKeyCiphertext: key.ciphertext,
      secretKeyIV: key.iv,
      secretKeyTag: key.tag,
      secretValueCiphertext: value.ciphertext,
      secretValueIV: value.iv,
      secretValueTag: value.tag
    });
  };

  // A new environment; returns its root folder.
  const addEnvironment = async (envSlug: string) => {
    const [newEnv] = await testDb(TableName.Environment)
      .insert({ name: envSlug, slug: envSlug, projectId: project.id, position: envIdByFolderId.size + 1 })
      .returning("*");
    const [root] = await testDb(TableName.SecretFolder)
      .insert({ name: "root", envId: newEnv.id, parentId: null })
      .returning("*");
    envIdByFolderId.set(root.id as string, newEnv.id as string);
    return root.id as string;
  };

  const addFolder = async (name: string, parentFolderId: string = folder.id as string) => {
    const envId = envIdByFolderId.get(parentFolderId);
    if (!envId) throw new Error(`Folder ${parentFolderId} is not part of this legacy project`);
    const [child] = await testDb(TableName.SecretFolder)
      .insert({ name, envId, parentId: parentFolderId })
      .returning("*");
    envIdByFolderId.set(child.id as string, envId);
    return child.id as string;
  };

  // Credentials of an integration created before V3, encrypted with the project key like the old server did.
  const addIntegrationAuth = async (credentials: { access?: string; accessId?: string; refresh?: string }) => {
    const encrypted = (prefix: "access" | "accessId" | "refresh", value?: string) => {
      if (!value) return {};
      const { ciphertext, iv, tag } = encryptForProject(value, projectKey);
      return { [`${prefix}Ciphertext`]: ciphertext, [`${prefix}IV`]: iv, [`${prefix}Tag`]: tag };
    };
    const [auth] = await testDb(TableName.IntegrationAuth)
      .insert({
        projectId: project.id,
        integration: "github",
        algorithm: "aes-256-gcm",
        keyEncoding: "utf8",
        ...encrypted("access", credentials.access),
        ...encrypted("accessId", credentials.accessId),
        ...encrypted("refresh", credentials.refresh)
      })
      .returning("id");
    return (auth as { id: string }).id;
  };

  // Another key holder, for projects whose bot or members disagree. A different projectKey makes a stale copy.
  const addBot = async (options: { projectKey?: string; isActive?: boolean } = {}) =>
    giveBotTheKey({
      projectId: project.id,
      projectKey: options.projectKey ?? projectKey,
      sender,
      isActive: options.isActive
    });

  const addMember = async (options: { serverHeld: boolean; projectKey?: string }) => {
    const member = await giveMemberAKey({
      projectId: project.id,
      orgId: dto.orgId,
      projectKey: options.projectKey ?? projectKey,
      sender,
      serverHeld: options.serverHeld
    });
    createdUserIds.push(member.userId);
    return member.userId;
  };

  const addTag = async (tagSlug: string) => {
    const [tag] = await testDb(TableName.SecretTag)
      .insert({ projectId: project.id, slug: tagSlug, color: "#000000" })
      .returning("id");
    return (tag as { id: string }).id;
  };

  return {
    projectId: project.id as string,
    folderId: folder.id as string,
    // For rows a spec builds by hand, such as one encrypted with another key.
    projectKey,
    senderUserId: sender.userId,
    encryptForProject: (plaintext: string) => encryptForProject(plaintext, projectKey),
    createdUserIds,
    addSecret,
    addVersionOfDeletedSecret,
    addEnvironment,
    addFolder,
    addIntegrationAuth,
    addBot,
    addMember,
    addTag
  };
};
