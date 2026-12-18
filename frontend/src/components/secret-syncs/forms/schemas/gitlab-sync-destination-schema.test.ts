import assert from "node:assert/strict";
import { describe, it } from "vitest";

import { GitLabSyncScope } from "@app/hooks/api/secretSyncs/types/gitlab-sync";

import { GitlabSyncDestinationSchema } from "./gitlab-sync-destination-schema";

const destinationConfigSchema = GitlabSyncDestinationSchema.shape.destinationConfig;

describe("GitLab sync destination form schema", () => {
  it.each([
    { scope: GitLabSyncScope.Project, projectId: "1", projectName: "project" },
    { scope: GitLabSyncScope.Group, groupId: "2", groupName: "group" }
  ])("leaves variable expansion unset for a $scope sync that predates the option", (config) => {
    const result = destinationConfigSchema.safeParse(config);

    assert.equal(result.success, true);
    assert.equal(result.data?.shouldExpandVariableReferences, undefined);
  });
});
