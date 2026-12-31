import type { TActorContext } from "@app/domains/lib/actor-context";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  type ProjectPermission,
  ProjectPermissionSecretScanningDataSourceActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";

import { DataSource } from "../../models/data-source";
import { SecretScanningDataSource } from "../../models/secret-scanning-enums";
import { DataSourceAccess } from "./data-source-access";

const ORG_ID = "org-1";
const actor = { org: { id: ORG_ID } } as TActorContext;

const setup = ({ hasFeature = true, dataSource }: { hasFeature?: boolean; dataSource?: DataSource | null } = {}) => {
  const stored =
    dataSource === undefined
      ? DataSource.create({
          name: "source",
          type: SecretScanningDataSource.GitHub,
          config: { isScanMergeCommitsEnabled: true },
          connectionId: "connection-1",
          projectId: "project-1"
        })
      : dataSource;
  const assertPermission = vi.fn();
  const findById = vi.fn(async () => stored);
  const getSecretScanningPermission = vi.fn(async () => ({ assert: assertPermission }) as unknown as ProjectPermission);
  const access = new DataSourceAccess(
    { findById },
    { getSecretScanningPermission },
    new FakeLicenseService().setPlan(ORG_ID, { secretScanning: hasFeature })
  );
  return { access, stored, assertPermission, findById, getSecretScanningPermission };
};

const input = {
  actor,
  type: SecretScanningDataSource.GitHub,
  dataSourceId: "ds-1",
  action: ProjectPermissionSecretScanningDataSourceActions.Read,
  planAttempt: "access Secret Scanning Data Source" as const
};

describe("DataSourceAccess.authorize", () => {
  test("should return the data source when the actor may do the action in its project", async () => {
    // Setup
    const { access, stored, assertPermission, getSecretScanningPermission } = setup();

    // Action
    const result = await access.authorize(input);

    // Assert
    expect(result).toBe(stored);
    expect(getSecretScanningPermission).toHaveBeenCalledWith({ actor, projectId: "project-1" });
    expect(assertPermission).toHaveBeenCalledWith({
      action: input.action,
      subject: ProjectPermissionSub.SecretScanningDataSources
    });
  });

  test("should check the plan before it reads the data source", async () => {
    // Setup
    const { access, findById } = setup({ hasFeature: false });

    // Action
    const result = access.authorize(input);

    // Assert
    await expect(result).rejects.toThrow(
      "Failed to access Secret Scanning Data Source due to plan restriction. Upgrade plan to enable Secret Scanning."
    );
    expect(findById).not.toHaveBeenCalled();
  });

  test("should let an org without the feature through when there is no plan attempt", async () => {
    // Setup
    const { access, stored } = setup({ hasFeature: false });

    // Assert
    await expect(access.authorize({ ...input, planAttempt: undefined })).resolves.toBe(stored);
  });

  test("should name the provider when there is no such data source", async () => {
    // Setup
    const { access } = setup({ dataSource: null });

    // Assert
    await expect(access.authorize(input)).rejects.toThrow('Could not find GitHub Data Source with ID "ds-1"');
  });

  test("should refuse on permissions before the type", async () => {
    // Setup
    const { access, assertPermission } = setup();
    assertPermission.mockImplementationOnce(() => {
      throw new Error("denied");
    });

    // Assert
    await expect(access.authorize({ ...input, type: SecretScanningDataSource.GitLab })).rejects.toThrow("denied");
    await expect(access.authorize({ ...input, type: SecretScanningDataSource.GitLab })).rejects.toThrow(
      "is not configured for GitLab"
    );
  });
});
