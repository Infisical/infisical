/* eslint-disable @typescript-eslint/no-unsafe-call */
/* eslint-disable @typescript-eslint/return-await */
/* eslint-disable @typescript-eslint/no-unsafe-return */
import { Knex } from "knex";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TSecretFolderVersions, TSecretVersionsV2 } from "@app/db/schemas";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, NotFoundError } from "@app/lib/errors";

import { FolderModifiedEventV1 } from "../secret-folder/secret-folder-events";
import { SecretModifiedEventV1 } from "../secret-v2-bridge/secret-events";
import {
  ChangeType,
  CommitType,
  folderCommitServiceFactory,
  ResourceChange,
  ResourceType,
  TFolderCommitServiceFactory
} from "./folder-commit-service";

const mockSealKnexTransaction = vi.hoisted(() => vi.fn((tx: unknown) => ({ sealed: tx })));
vi.mock("@app/domains/lib/transactions", () => ({ sealKnexTransaction: mockSealKnexTransaction }));

// Mock config
vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({
    PIT_CHECKPOINT_WINDOW: 5,
    PIT_TREE_CHECKPOINT_WINDOW: 10
  })
}));

// Mock logger
vi.mock("@app/lib/logger", () => ({
  logger: {
    info: vi.fn(),
    error: vi.fn()
  }
}));

const reconcilePinnedImports = vi.fn().mockResolvedValue([]);

describe("folderCommitServiceFactory", () => {
  // Properly type the mock functions
  type TransactionCallback<T> = (trx: Knex) => Promise<T>;

  // Mock dependencies
  const mockFolderCommitDAL = {
    create: vi.fn().mockResolvedValue({}),
    findById: vi.fn().mockResolvedValue({}),
    findByFolderId: vi.fn().mockResolvedValue([]),
    findLatestCommit: vi.fn().mockResolvedValue({}),
    transaction: vi.fn().mockImplementation(<T>(callback: TransactionCallback<T>) => callback({} as Knex)),
    getNumberOfCommitsSince: vi.fn().mockResolvedValue(0),
    getEnvNumberOfCommitsSince: vi.fn().mockResolvedValue(0),
    findCommitsToRecreate: vi.fn().mockResolvedValue([]),
    findMultipleLatestCommits: vi.fn().mockResolvedValue([]),
    findLatestCommitBetween: vi.fn().mockResolvedValue({}),
    findAllCommitsBetween: vi.fn().mockResolvedValue([]),
    findLatestEnvCommit: vi.fn().mockResolvedValue({}),
    findLatestCommitByFolderIds: vi.fn().mockResolvedValue({})
  };

  const mockKmsService = {
    createCipherPairWithDataKey: vi.fn().mockResolvedValue({}),
    within: vi.fn()
  };

  const mockFolderCommitChangesDAL = {
    create: vi.fn().mockResolvedValue({}),
    findByCommitId: vi.fn().mockResolvedValue([]),
    insertMany: vi.fn().mockResolvedValue([])
  };

  const mockFolderCheckpointDAL = {
    create: vi.fn().mockResolvedValue({}),
    findByFolderId: vi.fn().mockResolvedValue([]),
    findLatestByFolderId: vi.fn().mockResolvedValue(null),
    findNearestCheckpoint: vi.fn().mockResolvedValue({})
  };

  const mockFolderCheckpointResourcesDAL = {
    insertMany: vi.fn().mockResolvedValue([]),
    findByCheckpointId: vi.fn().mockResolvedValue([])
  };

  const mockFolderTreeCheckpointDAL = {
    create: vi.fn().mockResolvedValue({}),
    findByProjectId: vi.fn().mockResolvedValue([]),
    findLatestByProjectId: vi.fn().mockResolvedValue({}),
    findNearestCheckpoint: vi.fn().mockResolvedValue({}),
    findLatestByEnvId: vi.fn().mockResolvedValue({})
  };

  const mockFolderTreeCheckpointResourcesDAL = {
    insertMany: vi.fn().mockResolvedValue([]),
    findByTreeCheckpointId: vi.fn().mockResolvedValue([])
  };

  const mockUserDAL = {
    findById: vi.fn().mockResolvedValue({})
  };

  const mockMachineIdentityService = {
    findById: vi.fn().mockResolvedValue({}),
    within: vi.fn()
  };

  const mockEventEmitter = {
    emit: vi.fn().mockResolvedValue(undefined)
  };

  const mockFolderDAL = {
    findSecretPathByFolderIds: vi.fn().mockResolvedValue([]),
    findByParentId: vi.fn().mockResolvedValue([]),
    findByProjectId: vi.fn().mockResolvedValue([]),
    deleteById: vi.fn().mockResolvedValue({}),
    create: vi.fn().mockResolvedValue({}),
    updateById: vi.fn().mockResolvedValue({}),
    update: vi.fn().mockResolvedValue({}),
    find: vi.fn().mockResolvedValue([]),
    findById: vi.fn().mockResolvedValue({}),
    findByEnvId: vi.fn().mockResolvedValue([]),
    findFoldersByRootAndIds: vi.fn().mockResolvedValue([]),
    countByEnvId: vi.fn().mockResolvedValue(0)
  };

  const mockFolderVersionDAL = {
    findLatestFolderVersions: vi.fn().mockResolvedValue({}),
    findLatestVersion: vi.fn().mockResolvedValue(null),
    findById: vi.fn().mockResolvedValue({}),
    deleteById: vi.fn().mockResolvedValue({}),
    create: vi.fn().mockResolvedValue({}),
    updateById: vi.fn().mockResolvedValue({}),
    find: vi.fn().mockResolvedValue({}), // Changed from [] to {} to match Object.values() expectation
    findByIdsWithLatestVersion: vi.fn().mockResolvedValue({})
  };

  const mockSecretVersionV2BridgeDAL = {
    findByIdAndPreviousVersion: vi.fn(),
    findLatestSharedVersionsByFolderId: vi.fn().mockResolvedValue([]),
    findById: vi.fn().mockResolvedValue({}),
    deleteById: vi.fn().mockResolvedValue({}),
    create: vi.fn().mockResolvedValue({}),
    updateById: vi.fn().mockResolvedValue({}),
    find: vi.fn().mockResolvedValue([]),
    findByIdsWithLatestVersion: vi.fn().mockResolvedValue({}),
    findLatestVersionMany: vi.fn().mockResolvedValue({})
  };

  const mockSecretV2BridgeDAL = {
    deleteById: vi.fn().mockResolvedValue({}),
    create: vi.fn().mockResolvedValue({}),
    updateById: vi.fn().mockResolvedValue({}),
    update: vi.fn().mockResolvedValue({}),
    insertMany: vi.fn().mockResolvedValue([]),
    sumSecretBytesInFolder: vi.fn().mockResolvedValue({ shared: 0, personalByUserId: {} }),
    invalidateSecretCacheByProjectId: vi.fn().mockResolvedValue({})
  };

  const mockProjectDAL = {
    findById: vi.fn().mockResolvedValue({}),
    findProjectByEnvId: vi.fn().mockResolvedValue({})
  };

  const mockFolderCommitQueueService = {
    scheduleTreeCheckpoint: vi.fn().mockResolvedValue({}),
    createFolderTreeCheckpoint: vi.fn().mockResolvedValue({})
  };

  const mockSecretsPermissionService = {
    getSecretsPermission: vi.fn().mockResolvedValue({})
  };

  const mockSecretTagDAL = {
    findSecretTagsByVersionId: vi.fn().mockResolvedValue([]),
    saveTagsToSecretV2: vi.fn().mockResolvedValue([]),
    findSecretTagsBySecretId: vi.fn().mockResolvedValue([]),
    deleteTagsToSecretV2: vi.fn().mockResolvedValue([]),
    saveTagsToSecretVersionV2: vi.fn().mockResolvedValue([])
  };

  const mockResourceMetadataDAL = {
    find: vi.fn().mockResolvedValue([]),
    insertMany: vi.fn().mockResolvedValue([]),
    delete: vi.fn().mockResolvedValue([])
  };

  let folderCommitService: TFolderCommitServiceFactory;

  beforeEach(() => {
    vi.clearAllMocks();
    mockProjectDAL.findById.mockResolvedValue({ id: "project-id", orgId: "org-id" });
    mockKmsService.within.mockImplementation(() => mockKmsService);
    mockSealKnexTransaction.mockImplementation((tx: unknown) => ({ sealed: tx }));

    folderCommitService = folderCommitServiceFactory({
      // @ts-expect-error - Mock implementation doesn't need all interface methods for testing
      folderCommitDAL: mockFolderCommitDAL,
      // @ts-expect-error - Mock implementation doesn't need all interface methods for testing
      folderCommitChangesDAL: mockFolderCommitChangesDAL,
      // @ts-expect-error - Mock implementation doesn't need all interface methods for testing
      folderCheckpointDAL: mockFolderCheckpointDAL,
      // @ts-expect-error - Mock implementation doesn't need all interface methods for testing
      folderCheckpointResourcesDAL: mockFolderCheckpointResourcesDAL,
      // @ts-expect-error - Mock implementation doesn't need all interface methods for testing
      folderTreeCheckpointDAL: mockFolderTreeCheckpointDAL,
      // @ts-expect-error - Mock implementation doesn't need all interface methods for testing
      folderTreeCheckpointResourcesDAL: mockFolderTreeCheckpointResourcesDAL,
      // @ts-expect-error - Mock implementation doesn't need all interface methods for testing
      userDAL: mockUserDAL,
      machineIdentityService: mockMachineIdentityService,
      // @ts-expect-error - Mock implementation doesn't need all interface methods for testing
      folderDAL: mockFolderDAL,
      // @ts-expect-error - Mock implementation doesn't need all interface methods for testing
      folderVersionDAL: mockFolderVersionDAL,
      // @ts-expect-error - Mock implementation doesn't need all interface methods for testing
      secretVersionV2BridgeDAL: mockSecretVersionV2BridgeDAL,
      projectDAL: mockProjectDAL,
      // @ts-expect-error - Mock implementation doesn't need all interface methods for testing
      secretV2BridgeDAL: mockSecretV2BridgeDAL,
      folderCommitQueueService: mockFolderCommitQueueService,
      secretsPermissionService: mockSecretsPermissionService as never,
      kmsDataKeyService: mockKmsService as never,
      secretTagDAL: mockSecretTagDAL,
      resourceMetadataDAL: mockResourceMetadataDAL,
      eventEmitter: mockEventEmitter,
      licenseService: { getPlan: vi.fn() }
    });
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  describe("createCommit", () => {
    it("should successfully create a commit with user actor", async () => {
      // Arrange
      const userData = { id: "user-id", username: "testuser" };
      const folderData = { id: "folder-id", envId: "env-id" };
      const commitData = { id: "commit-id", folderId: "folder-id" };

      mockUserDAL.findById.mockResolvedValue(userData);
      mockFolderDAL.findById.mockResolvedValue(folderData);
      mockFolderCommitDAL.create.mockResolvedValue(commitData);
      mockFolderCheckpointDAL.findLatestByFolderId.mockResolvedValue(null);
      mockFolderCommitDAL.findLatestCommit.mockResolvedValue({ id: "latest-commit-id" });
      mockFolderDAL.findByParentId.mockResolvedValue([]);
      mockSecretVersionV2BridgeDAL.findLatestSharedVersionsByFolderId.mockResolvedValue([]);

      const data = {
        actor: {
          type: ActorType.USER,
          metadata: { id: userData.id }
        },
        message: "Test commit",
        folderId: folderData.id,
        changes: [
          {
            type: CommitType.ADD,
            secretVersionId: "secret-version-1"
          }
        ]
      };

      // Act
      const result = await folderCommitService.createCommit(data);

      // Assert
      expect(mockUserDAL.findById).toHaveBeenCalledWith(userData.id, undefined);
      expect(mockFolderDAL.findById).toHaveBeenCalledWith(folderData.id, undefined);
      expect(mockFolderCommitDAL.create).toHaveBeenCalledWith(
        expect.objectContaining({
          actorType: ActorType.USER,
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          actorMetadata: expect.objectContaining({ name: userData.username }),
          message: data.message,
          folderId: data.folderId,
          envId: folderData.envId
        }),
        undefined
      );
      expect(mockFolderCommitChangesDAL.insertMany).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            folderCommitId: commitData.id,
            changeType: data.changes[0].type,
            secretVersionId: data.changes[0].secretVersionId
          })
        ]),
        undefined
      );
      expect(mockFolderCommitQueueService.scheduleTreeCheckpoint).toHaveBeenCalledWith(folderData.envId);
      expect(result).toEqual(commitData);
    });

    it("should fetch its own decryptor on the caller's transaction instead of calling KMS Core directly", async () => {
      // Setup
      const tx = { isTransaction: true } as unknown as Knex;
      const version = { key: "A", encryptedValue: Buffer.from("v"), skipMultilineEncoding: false, tags: [] };
      const decryptor = vi.fn(({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob);
      mockKmsService.createCipherPairWithDataKey.mockResolvedValueOnce({ decryptor });
      mockFolderDAL.findById.mockResolvedValue({ id: "folder-id", envId: "env-id" });
      mockProjectDAL.findProjectByEnvId.mockResolvedValue({ id: "project-id" });
      mockSecretVersionV2BridgeDAL.findByIdAndPreviousVersion.mockResolvedValue([version, { ...version }]);

      // Action
      const result = await folderCommitService.createCommit(
        {
          actor: { type: ActorType.PLATFORM },
          folderId: "folder-id",
          changes: [{ type: CommitType.ADD, isUpdate: true, secretVersionId: "secret-version-1" }]
        },
        tx
      );

      // Assert
      expect(result).toBeUndefined();
      expect(mockSealKnexTransaction).toHaveBeenCalledWith(tx);
      expect(mockKmsService.within).toHaveBeenCalledWith({ sealed: tx });
      expect(mockKmsService.createCipherPairWithDataKey).toHaveBeenCalledTimes(1);
      expect(decryptor).toHaveBeenCalled();
      expect(mockFolderCommitDAL.create).not.toHaveBeenCalled();
    });

    it("should successfully create a commit with identity actor", async () => {
      // Arrange
      const identityData = { id: "identity-id", name: "testidentity" };
      const folderData = { id: "folder-id", envId: "env-id" };
      const commitData = { id: "commit-id", folderId: "folder-id" };

      mockMachineIdentityService.findById.mockResolvedValue(identityData);
      mockFolderDAL.findById.mockResolvedValue(folderData);
      mockFolderCommitDAL.create.mockResolvedValue(commitData);
      mockFolderCheckpointDAL.findLatestByFolderId.mockResolvedValue(null);
      mockFolderCommitDAL.findLatestCommit.mockResolvedValue({ id: "latest-commit-id" });
      mockFolderDAL.findByParentId.mockResolvedValue([]);
      mockSecretVersionV2BridgeDAL.findLatestSharedVersionsByFolderId.mockResolvedValue([]);

      // Mock folderVersionDAL.find to return an object with folder version data
      mockFolderVersionDAL.find.mockResolvedValue({
        "folder-version-1": {
          id: "folder-version-1",
          folderId: "sub-folder-id",
          envId: "env-id",
          name: "Test Folder",
          version: 1
        }
      });

      const data = {
        actor: {
          type: ActorType.IDENTITY,
          metadata: { id: identityData.id }
        },
        message: "Test commit",
        folderId: folderData.id,
        changes: [
          {
            type: CommitType.ADD,
            folderVersionId: "folder-version-1"
          }
        ],
        omitIgnoreFilter: true
      };

      // Act
      const result = await folderCommitService.createCommit(data);

      // Assert
      expect(mockMachineIdentityService.findById).toHaveBeenCalledWith(identityData.id);
      expect(mockFolderDAL.findById).toHaveBeenCalledWith(folderData.id, undefined);
      expect(mockFolderCommitDAL.create).toHaveBeenCalledWith(
        expect.objectContaining({
          actorType: ActorType.IDENTITY,
          // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
          actorMetadata: expect.objectContaining({ name: identityData.name }),
          message: data.message,
          folderId: data.folderId,
          envId: folderData.envId
        }),
        undefined
      );
      expect(mockFolderCommitChangesDAL.insertMany).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            folderCommitId: commitData.id,
            changeType: data.changes[0].type,
            folderVersionId: data.changes[0].folderVersionId
          })
        ]),
        undefined
      );
      expect(mockFolderCommitQueueService.scheduleTreeCheckpoint).toHaveBeenCalledWith(folderData.envId);
      expect(result).toEqual(commitData);
    });

    it("should read an identity actor's name on the caller's transaction", async () => {
      // Setup
      const tx = { isTransaction: true } as unknown as Knex;
      const findIdentityOnTx = vi.fn().mockResolvedValue({ id: "identity-id", name: "testidentity" });
      mockMachineIdentityService.within.mockReturnValue({ findById: findIdentityOnTx });
      mockFolderDAL.findById.mockResolvedValue({ id: "folder-id", envId: "env-id" });
      mockFolderCommitDAL.create.mockResolvedValue({ id: "commit-id", folderId: "folder-id" });
      mockFolderCheckpointDAL.findLatestByFolderId.mockResolvedValue(null);
      mockFolderCommitDAL.findLatestCommit.mockResolvedValue({ id: "latest-commit-id" });
      mockFolderDAL.findByParentId.mockResolvedValue([]);
      mockSecretVersionV2BridgeDAL.findLatestSharedVersionsByFolderId.mockResolvedValue([]);
      mockFolderVersionDAL.find.mockResolvedValue({
        "folder-version-1": {
          id: "folder-version-1",
          folderId: "sub-folder-id",
          envId: "env-id",
          name: "F",
          version: 1
        }
      });

      // Action
      await folderCommitService.createCommit(
        {
          actor: { type: ActorType.IDENTITY, metadata: { id: "identity-id" } },
          message: "Test commit",
          folderId: "folder-id",
          changes: [{ type: CommitType.ADD, folderVersionId: "folder-version-1" }],
          omitIgnoreFilter: true
        },
        tx
      );

      // Assert
      expect(mockMachineIdentityService.within).toHaveBeenCalledWith({ sealed: tx });
      expect(findIdentityOnTx).toHaveBeenCalledWith("identity-id");
      expect(mockMachineIdentityService.findById).not.toHaveBeenCalled();
      expect(mockFolderCommitDAL.create).toHaveBeenCalledWith(
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        expect.objectContaining({ actorMetadata: expect.objectContaining({ name: "testidentity" }) }),
        tx
      );
    });

    it.each([
      {
        name: "a folder update",
        changes: [{ type: CommitType.ADD, isUpdate: true, folderVersionId: "folder-version-1" }],
        expected: "Updated 1 folder"
      },
      {
        name: "a folder deletion",
        changes: [{ type: CommitType.DELETE, folderVersionId: "folder-version-1" }],
        expected: "Deleted 1 folder"
      },
      {
        name: "mixed secret and folder changes",
        changes: [
          { type: CommitType.ADD, secretVersionId: "secret-version-1" },
          { type: CommitType.ADD, secretVersionId: "secret-version-2" },
          { type: CommitType.ADD, folderVersionId: "folder-version-1" },
          { type: CommitType.DELETE, secretVersionId: "secret-version-3" }
        ],
        expected: "Created 2 secrets and 1 folder, deleted 1 secret"
      }
    ])("should summarize $name when no message is provided", async ({ changes, expected }) => {
      // Arrange
      const folderData = { id: "folder-id", envId: "env-id" };
      const commitData = { id: "commit-id", folderId: "folder-id" };

      mockFolderDAL.findById.mockResolvedValue(folderData);
      mockFolderCommitDAL.create.mockResolvedValue(commitData);
      mockFolderCheckpointDAL.findLatestByFolderId.mockResolvedValue(null);
      mockFolderCommitDAL.findLatestCommit.mockResolvedValue({ id: "latest-commit-id" });
      mockFolderDAL.findByParentId.mockResolvedValue([]);
      mockSecretVersionV2BridgeDAL.findLatestSharedVersionsByFolderId.mockResolvedValue([]);
      mockFolderVersionDAL.find.mockResolvedValue({});

      // Act
      await folderCommitService.createCommit({
        actor: { type: ActorType.PLATFORM },
        folderId: folderData.id,
        changes,
        omitIgnoreFilter: true
      });

      // Assert
      expect(mockFolderCommitDAL.create).toHaveBeenCalledWith(
        expect.objectContaining({ message: expected }),
        undefined
      );
    });

    it("should summarize changes when the provided message is only whitespace", async () => {
      // Arrange
      const folderData = { id: "folder-id", envId: "env-id" };
      const commitData = { id: "commit-id", folderId: "folder-id" };

      mockFolderDAL.findById.mockResolvedValue(folderData);
      mockFolderCommitDAL.create.mockResolvedValue(commitData);
      mockFolderCheckpointDAL.findLatestByFolderId.mockResolvedValue(null);
      mockFolderCommitDAL.findLatestCommit.mockResolvedValue({ id: "latest-commit-id" });
      mockFolderDAL.findByParentId.mockResolvedValue([]);
      mockSecretVersionV2BridgeDAL.findLatestSharedVersionsByFolderId.mockResolvedValue([]);
      mockFolderVersionDAL.find.mockResolvedValue({});

      // Act
      await folderCommitService.createCommit({
        actor: { type: ActorType.PLATFORM },
        message: "   ",
        folderId: folderData.id,
        changes: [{ type: CommitType.ADD, folderVersionId: "folder-version-1" }],
        omitIgnoreFilter: true
      });

      // Assert
      expect(mockFolderCommitDAL.create).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Created 1 folder" }),
        undefined
      );
    });

    it("should throw NotFoundError when folder does not exist", async () => {
      // Arrange
      mockFolderDAL.findById.mockResolvedValue(null);

      const data = {
        actor: {
          type: ActorType.PLATFORM
        },
        message: "Test commit",
        folderId: "non-existent-folder",
        changes: []
      };

      // Act & Assert
      await expect(folderCommitService.createCommit(data)).rejects.toThrow(NotFoundError);
      expect(mockFolderDAL.findById).toHaveBeenCalledWith("non-existent-folder", undefined);
    });
  });

  describe("addCommitChange", () => {
    it("should successfully add a change to an existing commit", async () => {
      // Arrange
      const commitData = { id: "commit-id", folderId: "folder-id" };
      const changeData = { id: "change-id", folderCommitId: "commit-id" };

      mockFolderCommitDAL.findById.mockResolvedValue(commitData);
      mockFolderCommitChangesDAL.create.mockResolvedValue(changeData);

      const data = {
        folderCommitId: commitData.id,
        changeType: CommitType.ADD,
        secretVersionId: "secret-version-1"
      };

      // Act
      const result = await folderCommitService.addCommitChange(data);

      // Assert
      expect(mockFolderCommitDAL.findById).toHaveBeenCalledWith(commitData.id, undefined);
      expect(mockFolderCommitChangesDAL.create).toHaveBeenCalledWith(data, undefined);
      expect(result).toEqual(changeData);
    });

    it("should throw BadRequestError when neither secretVersionId nor folderVersionId is provided", async () => {
      // Arrange
      const data = {
        folderCommitId: "commit-id",
        changeType: CommitType.ADD
      };

      // Act & Assert
      await expect(folderCommitService.addCommitChange(data)).rejects.toThrow(BadRequestError);
    });

    it("should rethrow KMS Core domain errors unchanged", async () => {
      // Arrange
      const error = new EntityNotFoundError({ message: "KMS key not found" });
      mockFolderCommitDAL.findById.mockRejectedValue(error);

      // Act & Assert
      await expect(
        folderCommitService.addCommitChange({
          folderCommitId: "commit-id",
          changeType: CommitType.ADD,
          secretVersionId: "secret-version-1"
        })
      ).rejects.toBe(error);
    });

    it("should throw NotFoundError when commit does not exist", async () => {
      // Arrange
      mockFolderCommitDAL.findById.mockResolvedValue(null);

      const data = {
        folderCommitId: "non-existent-commit",
        changeType: CommitType.ADD,
        secretVersionId: "secret-version-1"
      };

      // Act & Assert
      await expect(folderCommitService.addCommitChange(data)).rejects.toThrow(NotFoundError);
      expect(mockFolderCommitDAL.findById).toHaveBeenCalledWith("non-existent-commit", undefined);
    });
  });

  // Note: reconstructFolderState is an internal function not exposed in the public API
  // We'll test it indirectly through compareFolderStates

  describe("compareFolderStates", () => {
    it("should mark all resources as creates when currentCommitId is not provided", async () => {
      // Arrange
      const targetCommitId = "target-commit-id";
      const targetCommit = { id: targetCommitId, commitId: 1, folderId: "folder-id" };

      mockFolderCommitDAL.findById.mockResolvedValue(targetCommit);
      // Mock how compareFolderStates would process the results internally
      mockFolderCheckpointDAL.findNearestCheckpoint.mockResolvedValue({ id: "checkpoint-id", commitId: "hash-0" });
      mockFolderCheckpointResourcesDAL.findByCheckpointId.mockResolvedValue([
        { secretVersionId: "secret-version-1", referencedSecretId: "secret-1" },
        { folderVersionId: "folder-version-1", referencedFolderId: "folder-1" }
      ]);
      mockFolderCommitDAL.findCommitsToRecreate.mockResolvedValue([]);
      mockProjectDAL.findProjectByEnvId.mockResolvedValue({
        id: "project-id",
        name: "test-project"
      });

      // Act
      const result = await folderCommitService.compareFolderStates({
        targetCommitId
      });

      // Assert
      expect(mockFolderCommitDAL.findById).toHaveBeenCalledWith(targetCommitId, undefined);

      // Verify we get resources marked as create
      expect(result).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            changeType: "create",
            commitId: targetCommit.commitId
          })
        ])
      );
    });
  });

  describe("createFolderCheckpoint", () => {
    it("should successfully create a checkpoint when force is true", async () => {
      // Arrange
      const folderCommitId = "commit-id";
      const folderId = "folder-id";
      const checkpointData = { id: "checkpoint-id", folderCommitId };

      mockFolderDAL.findByParentId.mockResolvedValue([{ id: "subfolder-id" }]);
      mockFolderVersionDAL.findLatestFolderVersions.mockResolvedValue({ "subfolder-id": { id: "folder-version-1" } });
      mockSecretVersionV2BridgeDAL.findLatestSharedVersionsByFolderId.mockResolvedValue([{ id: "secret-version-1" }]);
      mockFolderCheckpointDAL.create.mockResolvedValue(checkpointData);

      // Act
      const result = await folderCommitService.createFolderCheckpoint({
        folderId,
        folderCommitId,
        force: true
      });

      // Assert
      expect(mockFolderCheckpointDAL.create).toHaveBeenCalledWith({ folderCommitId }, undefined);
      expect(mockFolderCheckpointResourcesDAL.insertMany).toHaveBeenCalled();
      expect(result).toBe(folderCommitId);
    });
  });

  describe("deepRollbackFolder", () => {
    it("should throw NotFoundError when commit doesn't exist", async () => {
      // Arrange
      const targetCommitId = "non-existent-commit";
      const envId = "env-id";
      const actorId = "user-id";
      const actorType = ActorType.USER;
      const projectId = "project-id";

      // Mock the transaction to properly handle the error
      mockFolderCommitDAL.transaction.mockImplementation(async (callback) => {
        return await callback({} as Knex);
      });

      // Mock findById to return null inside the transaction
      mockFolderCommitDAL.findById.mockResolvedValue(null);

      // Act & Assert
      await expect(
        folderCommitService.deepRollbackFolder(
          targetCommitId,
          envId,
          actorId,
          actorType,
          projectId,
          reconcilePinnedImports
        )
      ).rejects.toThrow(NotFoundError);
    });
  });

  describe("deepRollbackFolder decryptor fetch", () => {
    it("fetches the decryptor once before the concurrent per-folder comparisons", async () => {
      // Setup
      const decryptor = vi.fn((arg: { cipherTextBlob: Buffer }) => arg.cipherTextBlob);
      const events: string[] = [];
      mockKmsService.createCipherPairWithDataKey.mockImplementation(async () => {
        events.push("kms");
        return { decryptor };
      });
      mockFolderCommitDAL.transaction.mockImplementation(async (callback) => callback({} as Knex));
      mockFolderCommitDAL.findById.mockImplementation(async (id: string) => ({
        id,
        commitId: BigInt(id === "target" ? 1 : 10),
        envId: "env-id"
      }));
      mockFolderTreeCheckpointDAL.findNearestCheckpoint.mockResolvedValue({ id: "cp", commitId: BigInt(0) });
      mockFolderTreeCheckpointResourcesDAL.findByTreeCheckpointId.mockResolvedValue([
        { folderId: "f1", commitId: BigInt(5), folderCommitId: "c1" },
        { folderId: "f2", commitId: BigInt(6), folderCommitId: "c2" },
        { folderId: "f3", commitId: BigInt(7), folderCommitId: "c3" }
      ]);
      mockFolderCommitDAL.findAllCommitsBetween.mockResolvedValue([]);
      mockFolderCheckpointDAL.findNearestCheckpoint.mockResolvedValue({ id: "folder-cp", commitId: BigInt(0) });
      mockFolderCommitDAL.findCommitsToRecreate.mockResolvedValue([]);
      mockFolderCheckpointResourcesDAL.findByCheckpointId.mockResolvedValue([]);
      (mockFolderCommitDAL as Record<string, unknown>).findPreviousCommitTo = vi.fn(async (folderId: string) => {
        events.push(`prev-${folderId}`);
        return { id: `prev-${folderId}` };
      });
      mockProjectDAL.findProjectByEnvId.mockResolvedValue({ id: "project-id" });
      mockFolderDAL.findFoldersByRootAndIds.mockResolvedValue([]);

      // Action
      await folderCommitService.deepRollbackFolder(
        "target",
        "env-id",
        "user-id",
        ActorType.USER,
        "project-id",
        reconcilePinnedImports
      );

      // Assert
      expect(mockKmsService.createCipherPairWithDataKey).toHaveBeenCalledTimes(1);
      expect(events.indexOf("kms")).toBeLessThan(events.indexOf("prev-f1"));
    });
  });

  describe("createFolderTreeCheckpoint", () => {
    it("should create a tree checkpoint when checkpoint window is exceeded", async () => {
      // Arrange
      const envId = "env-id";
      const folderCommitId = "commit-id";
      const latestCommit = { id: folderCommitId };
      const latestTreeCheckpoint = { id: "tree-checkpoint-id", folderCommitId: "old-commit-id" };
      const folders = [
        { id: "folder-1", isReserved: false },
        { id: "folder-2", isReserved: false },
        { id: "folder-3", isReserved: true } // Reserved folders should be filtered out
      ];
      const folderCommits = [
        { folderId: "folder-1", id: "commit-1" },
        { folderId: "folder-2", id: "commit-2" }
      ];
      const treeCheckpoint = { id: "new-tree-checkpoint-id" };

      mockFolderCommitDAL.findLatestEnvCommit.mockResolvedValue(latestCommit);
      mockFolderTreeCheckpointDAL.findLatestByEnvId.mockResolvedValue(latestTreeCheckpoint);
      mockFolderCommitDAL.getEnvNumberOfCommitsSince.mockResolvedValue(15); // More than PIT_TREE_CHECKPOINT_WINDOW (10)
      mockFolderDAL.findByEnvId.mockResolvedValue(folders);
      mockFolderCommitDAL.findMultipleLatestCommits.mockResolvedValue(folderCommits);
      mockFolderTreeCheckpointDAL.create.mockResolvedValue(treeCheckpoint);

      // Act
      await folderCommitService.createFolderTreeCheckpoint(envId);

      // Assert
      expect(mockFolderCommitDAL.findLatestEnvCommit).toHaveBeenCalledWith(envId, undefined);
      expect(mockFolderTreeCheckpointDAL.create).toHaveBeenCalledWith({ folderCommitId }, undefined);
    });
  });

  describe("applyFolderStateDifferences", () => {
    it("should process changes correctly", async () => {
      // Arrange
      const folderId = "folder-id";
      const projectId = "project-id";
      const actorId = "user-id";
      const actorType = ActorType.USER;

      const differences = [
        {
          id: "secret-1",
          versionId: "v1",
          changeType: ChangeType.CREATE,
          commitId: BigInt(1)
        } as ResourceChange,
        {
          id: "folder-1",
          versionId: "v2",
          changeType: ChangeType.UPDATE,
          commitId: BigInt(1),
          folderName: "Test Folder",
          folderVersion: "v2"
        } as ResourceChange
      ];

      const secretVersions = {
        "secret-1": {
          id: "secret-version-1",
          createdAt: new Date(),
          updatedAt: new Date(),
          type: "shared",
          folderId: "folder-1",
          secretId: "secret-1",
          version: 1,
          key: "SECRET_KEY",
          encryptedValue: Buffer.from("encrypted"),
          encryptedComment: Buffer.from("comment"),
          skipMultilineEncoding: false,
          userId: "user-1",
          metadata: {}
        } as TSecretVersionsV2
      };

      const folderVersions = {
        "folder-1": {
          folderId: "folder-1",
          version: 1,
          name: "Test Folder",
          envId: "env-1"
        } as TSecretFolderVersions
      };

      // Mock folder lookup for the folder being processed
      mockFolderDAL.findById.mockImplementation((id) => {
        if (id === folderId) {
          return Promise.resolve({ id: folderId, envId: "env-1" });
        }
        return Promise.resolve(null);
      });

      // Mock latest commit lookup
      mockFolderCommitDAL.findLatestCommit.mockImplementation((id) => {
        if (id === folderId) {
          return Promise.resolve({ id: "latest-commit-id", folderId });
        }
        return Promise.resolve(null);
      });

      // Make sure findByParentId returns an array, not undefined
      mockFolderDAL.findByParentId.mockResolvedValue([]);

      // Make sure other required functions return appropriate values
      mockFolderCheckpointDAL.findLatestByFolderId.mockResolvedValue(null);
      mockSecretVersionV2BridgeDAL.findLatestSharedVersionsByFolderId.mockResolvedValue([]);

      // These mocks need to return objects with an id field
      mockSecretVersionV2BridgeDAL.findByIdsWithLatestVersion.mockResolvedValue(Object.values(secretVersions));
      mockFolderVersionDAL.findByIdsWithLatestVersion.mockResolvedValue(Object.values(folderVersions));
      mockSecretV2BridgeDAL.insertMany.mockResolvedValue([{ id: "new-secret-1" }]);
      mockSecretVersionV2BridgeDAL.create.mockResolvedValue({ id: "new-secret-version-1" });
      mockFolderDAL.updateById.mockResolvedValue({ id: "updated-folder-1" });
      mockFolderVersionDAL.create.mockResolvedValue({ id: "new-folder-version-1" });
      mockFolderCommitDAL.create.mockResolvedValue({ id: "new-commit-id" });
      mockSecretVersionV2BridgeDAL.findLatestVersionMany.mockResolvedValue([
        {
          id: "secret-version-1",
          createdAt: new Date(),
          updatedAt: new Date(),
          type: "shared",
          folderId: "folder-1",
          secretId: "secret-1",
          version: 1,
          key: "SECRET_KEY",
          encryptedValue: Buffer.from("encrypted"),
          encryptedComment: Buffer.from("comment"),
          skipMultilineEncoding: false,
          userId: "user-1",
          envId: "env-1",
          metadata: {}
        }
      ]);

      // Mock transaction
      mockFolderCommitDAL.transaction.mockImplementation(<T>(callback: TransactionCallback<T>) => callback({} as Knex));

      // Act
      const result = await folderCommitService.applyFolderStateDifferences({
        reconcilePinnedImports,
        differences,
        actorInfo: {
          actorType,
          actorId,
          message: "Applying changes"
        },
        folderId,
        projectId,
        reconstructNewFolders: false
      });

      // Assert
      expect(mockFolderCommitDAL.create).toHaveBeenCalled();
      expect(mockSecretV2BridgeDAL.invalidateSecretCacheByProjectId).toHaveBeenCalledWith(projectId, {});

      // Check that we got the right counts
      expect(result.totalChanges).toEqual(2);
    });

    describe("folders per environment cap", () => {
      const folderId = "folder-id";
      const projectId = "project-id";
      const capOf = (cap: number) => ({
        max: () => cap,
        assertWithin: ({
          used,
          adding = 1,
          describe: message
        }: {
          used: number;
          adding?: number;
          describe: (max: number) => string;
        }) => {
          if (used + adding > cap) throw new BadRequestError({ name: "ResourceLimitExceeded", message: message(cap) });
        }
      });
      // Restores one folder and deletes another, so the delete is credited to the restore.
      const restoreAndDelete = [
        { id: "restored", versionId: "v-restored", changeType: ChangeType.CREATE, type: ResourceType.FOLDER },
        { id: "gone", versionId: "v-gone", changeType: ChangeType.DELETE, type: ResourceType.FOLDER }
      ] as ResourceChange[];

      beforeEach(() => {
        mockFolderDAL.findById.mockResolvedValue({ id: folderId, envId: "env-1", projectId });
        mockFolderDAL.findSecretPathByFolderIds.mockImplementation((_projectId: string, ids: string[]) =>
          Promise.resolve(ids.map(() => ({ path: "/app", environmentSlug: "dev" })))
        );
        mockFolderDAL.findByParentId.mockResolvedValue([]);
        mockFolderVersionDAL.findByIdsWithLatestVersion.mockResolvedValue({
          restored: { folderId: "restored", version: 1, name: "restored", envId: "env-1" },
          gone: { folderId: "gone", version: 1, name: "gone", envId: "env-1" }
        });
        mockFolderVersionDAL.create.mockResolvedValue({ id: "new-folder-version" });
        mockSecretVersionV2BridgeDAL.findByIdsWithLatestVersion.mockResolvedValue({});
        mockSecretVersionV2BridgeDAL.findLatestSharedVersionsByFolderId.mockResolvedValue([]);
        mockFolderCheckpointDAL.findLatestByFolderId.mockResolvedValue(null);
        mockFolderCommitDAL.create.mockResolvedValue({ id: "new-commit-id" });
        mockFolderCommitDAL.transaction.mockImplementation(<T>(callback: TransactionCallback<T>) =>
          callback({} as Knex)
        );
      });

      const rollBack = () =>
        folderCommitService.applyFolderStateDifferences({
          reconcilePinnedImports,
          differences: restoreAndDelete,
          actorInfo: { actorType: ActorType.USER, actorId: "user-id", message: "Rollback" },
          folderId,
          projectId,
          reconstructNewFolders: false,
          resourceLimits: capOf(2)
        });

      it("refuses a restore that a delete of an already missing folder was credited for", async () => {
        // Before the rollback, at the restore's capacity check, and before commit: the delete removed nothing.
        mockFolderDAL.countByEnvId.mockResolvedValueOnce(2).mockResolvedValueOnce(2).mockResolvedValueOnce(3);
        mockFolderDAL.deleteById.mockResolvedValue(undefined);

        await expect(rollBack()).rejects.toThrow(
          "Rolling back would take environment 'dev' past the maximum of 2 folders"
        );
        expect(mockFolderDAL.create).toHaveBeenCalledTimes(1);
      });

      it("lets the same rollback through when the delete frees a folder", async () => {
        mockFolderDAL.countByEnvId.mockResolvedValueOnce(2).mockResolvedValueOnce(2).mockResolvedValueOnce(2);
        mockFolderDAL.deleteById.mockResolvedValue({ id: "gone" });

        await expect(rollBack()).resolves.toMatchObject({ folderChangesCount: 2 });
        expect(mockFolderDAL.countByEnvId).toHaveBeenCalledTimes(3);
      });
    });

    // A rollback rewrites secrets and folders without going through their services, so the events are
    // emitted here. The folder paths are read before the writes because an update can rename a folder.
    it("emits secret and folder events for what the rollback changed, in the transaction", async () => {
      const folderId = "folder-id";
      const projectId = "project-id";
      const tx = {} as Knex;
      const locations: Record<string, { path: string; environmentSlug: string }> = {
        [folderId]: { path: "/app", environmentSlug: "dev" },
        "folder-1": { path: "/app/old", environmentSlug: "dev" },
        "folder-2": { path: "/app/gone", environmentSlug: "dev" }
      };

      mockFolderDAL.findById.mockResolvedValue({ id: folderId, envId: "env-1", projectId });
      mockFolderDAL.findSecretPathByFolderIds.mockImplementation((_, ids: string[]) =>
        Promise.resolve(ids.map((id) => locations[id]))
      );
      mockFolderDAL.updateById.mockResolvedValue({});
      mockFolderDAL.deleteById.mockResolvedValue({});
      mockFolderDAL.findByParentId.mockResolvedValue([]);
      mockProjectDAL.findById.mockResolvedValue({ id: projectId, orgId: "org-id" });
      mockSecretVersionV2BridgeDAL.findByIdsWithLatestVersion.mockResolvedValue({
        "secret-1": { secretId: "secret-1", type: "shared" }
      });
      mockSecretVersionV2BridgeDAL.findLatestVersionMany.mockResolvedValue({});
      mockSecretVersionV2BridgeDAL.findLatestSharedVersionsByFolderId.mockResolvedValue([]);
      mockSecretV2BridgeDAL.deleteById.mockResolvedValue({});
      mockFolderVersionDAL.findByIdsWithLatestVersion.mockResolvedValue({
        "folder-1": { folderId: "folder-1", name: "renamed", envId: "env-1", version: 1 }
      });
      mockFolderVersionDAL.create.mockResolvedValue({ id: "folder-version-2" });
      mockFolderVersionDAL.findLatestVersion.mockResolvedValue(null);
      mockFolderVersionDAL.find.mockResolvedValue({});
      mockFolderCommitDAL.findLatestCommit.mockResolvedValue({ id: "latest-commit-id", folderId });
      mockFolderCommitDAL.create.mockResolvedValue({ id: "new-commit-id" });
      mockFolderCheckpointDAL.findLatestByFolderId.mockResolvedValue(null);

      await folderCommitService.applyFolderStateDifferences({
        reconcilePinnedImports,
        differences: [
          { id: "secret-1", versionId: "sv-1", changeType: ChangeType.DELETE, type: ResourceType.SECRET },
          { id: "folder-1", versionId: "fv-1", changeType: ChangeType.UPDATE, type: ResourceType.FOLDER },
          { id: "folder-2", versionId: "fv-2", changeType: ChangeType.DELETE, type: ResourceType.FOLDER }
        ] as ResourceChange[],
        actorInfo: { actorType: ActorType.USER, actorId: "user-id", message: "Rolling back" },
        folderId,
        projectId,
        reconstructNewFolders: false,
        tx
      });

      const calls = mockEventEmitter.emit.mock.calls as [{ type: string; data: unknown }[], unknown][];
      expect(calls.every(([, emitTx]) => emitTx === tx)).toBe(true);
      expect(calls.flatMap(([events]) => events)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: SecretModifiedEventV1.type,
            data: {
              secretId: "secret-1",
              projectId,
              environment: "dev",
              secretPath: "/app",
              modificationType: "deleted"
            }
          }),
          expect.objectContaining({
            type: FolderModifiedEventV1.type,
            data: {
              folderId: "folder-1",
              projectId,
              environment: "dev",
              secretPath: "/app/renamed",
              modificationType: "updated",
              previous: { secretPath: "/app/old" }
            }
          }),
          expect.objectContaining({
            type: FolderModifiedEventV1.type,
            data: {
              folderId: "folder-2",
              projectId,
              environment: "dev",
              secretPath: "/app/gone",
              modificationType: "deleted"
            }
          })
        ])
      );
      expect(calls.flatMap(([events]) => events)).toHaveLength(3);
    });
  });
});
