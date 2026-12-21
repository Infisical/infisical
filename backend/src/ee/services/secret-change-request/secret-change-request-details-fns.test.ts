import { describe, expect, test, vi } from "vitest";

import { ProjectPermissionSecretActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";
import { INFISICAL_SECRET_VALUE_HIDDEN_MASK } from "@app/services/secret/secret-fns";

import { TSecretChangeRequestImportVersionLine } from "./secret-change-request-dal";
import {
  buildSecretApprovalCommitValueAccess,
  formatImportPinLinesAsCommits,
  formatSecretApprovalCommitsV2Bridge
} from "./secret-change-request-details-fns";
import { TSecretApprovalBridgeCommit } from "./secret-change-request-merge-fns";

const decryptor = vi.fn(({ cipherTextBlob }: { cipherTextBlob: Buffer }) =>
  Buffer.from(`plain:${cipherTextBlob.toString()}`)
);

const commit = (overrides: Partial<TSecretApprovalBridgeCommit> = {}) =>
  ({
    id: "commit-1",
    op: "update",
    key: "KEY",
    version: 2,
    encryptedValue: Buffer.from("new"),
    encryptedComment: Buffer.from("comment"),
    skipMultilineEncoding: true,
    secretMetadata: [
      { key: "plain", value: "visible" },
      { key: "hidden", encryptedValue: Buffer.from("meta").toString("base64") }
    ],
    tags: [{ id: "tag-1", name: "t", slug: "t", color: "red" }],
    secret: {
      id: "secret-1",
      version: 1,
      key: "KEY",
      encryptedValue: Buffer.from("live"),
      encryptedComment: null,
      isRotatedSecret: false,
      rotationId: null
    },
    secretVersion: {
      id: "version-1",
      version: 1,
      key: "KEY",
      encryptedValue: Buffer.from("old"),
      encryptedComment: Buffer.from("old comment"),
      skipMultilineEncoding: false,
      tags: []
    },
    oldSecretMetadata: [{ id: "meta-1", key: "old", value: null, encryptedValue: Buffer.from("old meta") }],
    ...overrides
  }) as unknown as TSecretApprovalBridgeCommit;

describe("formatSecretApprovalCommitsV2Bridge", () => {
  test("decrypts the commit, the live secret and the reviewed version when the value is readable", () => {
    const [formatted] = formatSecretApprovalCommitsV2Bridge({
      commits: [commit()],
      decryptor,
      canReadSecretValue: () => true
    });

    expect(formatted).toMatchObject({
      id: "commit-1",
      secretKey: "KEY",
      version: 2,
      secretValueHidden: false,
      secretValue: "plain:new",
      secretComment: "plain:comment",
      skipMultilineEncoding: true,
      isRotatedSecret: false,
      secretMetadata: [
        { key: "plain", isEncrypted: false, value: "visible" },
        { key: "hidden", isEncrypted: true, value: "plain:meta" }
      ],
      secret: {
        id: "secret-1",
        secretKey: "KEY",
        secretValueHidden: false,
        secretValue: "plain:live",
        secretComment: ""
      },
      secretVersion: {
        id: "version-1",
        secretKey: "KEY",
        secretValueHidden: false,
        secretValue: "plain:old",
        secretComment: "plain:old comment",
        skipMultilineEncoding: false,
        secretMetadata: [{ key: "old", isEncrypted: true, value: "plain:old meta" }]
      }
    });
  });

  test("masks every value when the caller cannot read it and still decrypts the comment", () => {
    const canReadSecretValue = vi.fn().mockReturnValue(false);
    const [formatted] = formatSecretApprovalCommitsV2Bridge({ commits: [commit()], decryptor, canReadSecretValue });

    expect(canReadSecretValue).toHaveBeenCalledTimes(1);
    expect(canReadSecretValue).toHaveBeenCalledWith([{ id: "tag-1", name: "t", slug: "t", color: "red" }]);
    expect(formatted).toMatchObject({
      secretValueHidden: true,
      secretValue: INFISICAL_SECRET_VALUE_HIDDEN_MASK,
      secretComment: "plain:comment",
      secret: { secretValueHidden: true, secretValue: INFISICAL_SECRET_VALUE_HIDDEN_MASK },
      secretVersion: { secretValueHidden: true, secretValue: INFISICAL_SECRET_VALUE_HIDDEN_MASK }
    });
  });

  test("leaves a rotated secret's value out and tolerates a commit without relations", () => {
    const [rotated, bare] = formatSecretApprovalCommitsV2Bridge({
      commits: [
        commit({ secret: { ...commit().secret, isRotatedSecret: true } }),
        commit({
          id: "commit-2",
          encryptedValue: null,
          encryptedComment: null,
          skipMultilineEncoding: null,
          secretMetadata: null,
          secret: undefined,
          secretVersion: undefined,
          oldSecretMetadata: []
        })
      ],
      decryptor,
      canReadSecretValue: () => true
    });

    expect(rotated).toMatchObject({ isRotatedSecret: true, secretValue: undefined, secretValueHidden: false });
    expect(bare).toMatchObject({
      id: "commit-2",
      secretValue: undefined,
      secretComment: undefined,
      skipMultilineEncoding: undefined,
      secretMetadata: [],
      secret: undefined,
      secretVersion: undefined
    });
  });
});

describe("buildSecretApprovalCommitValueAccess", () => {
  test("grants a reviewer access while the request is open without consulting the permission", () => {
    const permission = { can: vi.fn().mockReturnValue(false) };
    const canRead = buildSecretApprovalCommitValueAccess({
      permission: permission as never,
      isReviewer: true,
      isRequestOpen: true,
      environment: "dev",
      secretPath: "/app"
    });
    expect(canRead([{ slug: "t" }])).toBe(true);
    expect(permission.can).not.toHaveBeenCalled();
  });

  test("otherwise asks the permission about the environment, path and tags", () => {
    const permission = { can: vi.fn().mockReturnValue(true) };
    const canRead = buildSecretApprovalCommitValueAccess({
      permission: permission as never,
      isReviewer: true,
      isRequestOpen: false,
      environment: "dev",
      secretPath: null
    });
    expect(canRead([{ slug: "t" }])).toBe(true);
    expect(permission.can).toHaveBeenCalledWith({
      action: ProjectPermissionSecretActions.ReadValue,
      subject: ProjectPermissionSub.Secrets,
      fields: { environment: "dev", secretPath: "/", secretTags: ["t"] }
    });
  });
});

describe("listing the lines of a secret import's change request as commits", () => {
  const version = (id: string, versionNumber: number, value: string, folderId = "folder-source") => ({
    id,
    version: versionNumber,
    key: "API_KEY",
    encryptedValue: Buffer.from(value),
    encryptedComment: null,
    skipMultilineEncoding: null,
    folderId
  });
  const line = (overrides: Partial<TSecretChangeRequestImportVersionLine>): TSecretChangeRequestImportVersionLine => ({
    id: "line-1",
    secretChangeId: "change-1",
    op: "update",
    fromSecretVersionId: null,
    toSecretVersionId: null,
    createdAt: new Date("2026-01-01"),
    updatedAt: new Date("2026-01-01"),
    secretId: "secret-a",
    secretKey: "API_KEY",
    toVersion: undefined,
    fromVersion: undefined,
    ...overrides
  });
  const format = (lines: TSecretChangeRequestImportVersionLine[], canRead = true) =>
    formatImportPinLinesAsCommits({
      lines,
      tagsBySecretId: {},
      lastRecordedTagsBySecretId: {},
      decryptor,
      canReadSecretValue: () => canRead
    });

  test("reports a new pin as a create with the approved value and nothing to compare it to", () => {
    const [formatted] = format([line({ op: "add", toSecretVersionId: "v-1", toVersion: version("v-1", 1, "new") })]);

    expect(formatted).toMatchObject({ id: "line-1", op: "create", secretKey: "API_KEY", secretValue: "plain:new" });
    expect(formatted.secret).toBeUndefined();
    expect(formatted.secretVersion).toBeUndefined();
  });

  test("reports a removed pin as a delete that shows only the version being dropped", () => {
    const [formatted] = format([
      line({ op: "delete", fromSecretVersionId: "v-2", fromVersion: version("v-2", 2, "old") })
    ]);

    expect(formatted).toMatchObject({ op: "delete", secretKey: "API_KEY", secretValue: undefined });
    expect(formatted.secretVersion).toMatchObject({ id: "v-2", version: 2, secretValue: "plain:old" });
  });

  test("masks both sides of an update the caller may not read", () => {
    const [formatted] = format(
      [
        line({
          fromSecretVersionId: "v-2",
          toSecretVersionId: "v-3",
          fromVersion: version("v-2", 2, "old"),
          toVersion: version("v-3", 3, "new")
        })
      ],
      false
    );

    expect(formatted.secretValueHidden).toBe(true);
    expect(formatted.secretValue).toBe(INFISICAL_SECRET_VALUE_HIDDEN_MASK);
    expect(formatted.secretVersion?.secretValue).toBe(INFISICAL_SECRET_VALUE_HIDDEN_MASK);
    expect(formatted.secret?.secretValue).toBe(INFISICAL_SECRET_VALUE_HIDDEN_MASK);
  });

  test("checks value access with the source secret's tags and returns none of them", () => {
    const canReadSecretValue = vi.fn(() => true);

    const [formatted] = formatImportPinLinesAsCommits({
      lines: [line({ op: "add", toSecretVersionId: "v-1", toVersion: version("v-1", 1, "new") })],
      tagsBySecretId: { "secret-a": [{ slug: "billing" }] },
      lastRecordedTagsBySecretId: {},
      decryptor,
      canReadSecretValue
    });

    expect(canReadSecretValue).toHaveBeenCalledExactlyOnceWith("folder-source", [{ slug: "billing" }]);
    expect(formatted.tags).toEqual([]);
  });

  describe("a line of a secret that was deleted at the source", () => {
    const deletedLine = line({ op: "delete", fromSecretVersionId: "v-2", fromVersion: version("v-2", 2, "old") });
    const formatDeleted = (canReadSecretValue: (folderId: string, tags: { slug: string }[]) => boolean) =>
      formatImportPinLinesAsCommits({
        lines: [deletedLine],
        tagsBySecretId: {},
        lastRecordedTagsBySecretId: { "secret-a": [{ slug: "public" }] },
        decryptor,
        canReadSecretValue
      })[0];

    test("masks the value for a caller who reads only what carries its last recorded tags", () => {
      const formatted = formatDeleted((_folderId, tags) => tags.some(({ slug }) => slug === "public"));

      expect(formatted.secretValueHidden).toBe(true);
      expect(formatted.secretVersion?.secretValue).toBe(INFISICAL_SECRET_VALUE_HIDDEN_MASK);
    });

    test("masks the value for a caller who is denied what carries its last recorded tags", () => {
      const formatted = formatDeleted((_folderId, tags) => !tags.some(({ slug }) => slug === "public"));

      expect(formatted.secretValueHidden).toBe(true);
      expect(formatted.secretVersion?.secretValue).toBe(INFISICAL_SECRET_VALUE_HIDDEN_MASK);
    });

    test("shows the value to a caller whose access does not depend on tags", () => {
      const formatted = formatDeleted(() => true);

      expect(formatted.secretValueHidden).toBe(false);
      expect(formatted.secretVersion?.secretValue).toBe("plain:old");
    });
  });

  test("masks a line when either of its versions sits in a folder the caller may not read", () => {
    const [formatted] = formatImportPinLinesAsCommits({
      lines: [
        line({
          fromSecretVersionId: "v-2",
          toSecretVersionId: "v-3",
          fromVersion: version("v-2", 2, "old", "folder-restricted"),
          toVersion: version("v-3", 3, "new", "folder-public")
        })
      ],
      tagsBySecretId: {},
      lastRecordedTagsBySecretId: {},
      decryptor,
      canReadSecretValue: (folderId) => folderId === "folder-public"
    });

    expect(formatted.secretValueHidden).toBe(true);
    expect(formatted.secretValue).toBe(INFISICAL_SECRET_VALUE_HIDDEN_MASK);
    expect(formatted.secretVersion?.secretValue).toBe(INFISICAL_SECRET_VALUE_HIDDEN_MASK);
  });

  test("skips a line whose versions no longer exist", () => {
    expect(format([line({ op: "update" })])).toEqual([]);
  });
});
