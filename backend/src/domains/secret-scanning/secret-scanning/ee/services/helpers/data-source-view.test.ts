import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";

import { DataSource } from "../../models/data-source";
import { SecretScanningDataSource } from "../../models/secret-scanning-enums";
import { toDataSourceView } from "./data-source-view";

const dataSource = DataSource.create({
  name: "source",
  type: SecretScanningDataSource.GitHub,
  config: { isScanMergeCommitsEnabled: true },
  connectionId: "connection-1",
  projectId: "project-1"
}).completeSetup({ encryptedCredentials: Buffer.from("credentials") });

describe("toDataSourceView", () => {
  test("should never include credentials, its own or the connection's", () => {
    // Setup
    const connection = { id: "connection-1", name: "connection", app: AppConnectionProvider.GitHubRadar };

    // Action
    const view = toDataSourceView(dataSource, { ...connection, credentials: { token: "token" } } as typeof connection);

    // Assert
    expect("encryptedCredentials" in view).toBe(false);
    expect(view.connection).toEqual(connection);
  });
});
