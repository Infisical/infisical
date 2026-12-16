import { QuotaExceededError } from "@app/domains/lib/errors";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { IacVariableCategory } from "../../models/iac-variable";
import { buildIacManagement, createIacProject } from "../../testing/build-iac-management";

const KB = 1024;

describe("IaC variable limits", () => {
  const h = setupIntegration();

  const setup = async () => {
    const iac = await buildIacManagement(h.db);
    const { projectId, admin } = await createIacProject(h.db, h.factories, iac);
    const create = (key: string, sizeBytes: number) =>
      iac.iacVariableService.createVariable({
        actor: admin,
        projectId,
        stackId: null,
        key,
        category: IacVariableCategory.Environment,
        value: "x".repeat(sizeBytes),
        isSensitive: false,
        isHcl: false,
        description: ""
      });
    const resize = (variableId: string, sizeBytes: number) =>
      iac.iacVariableService.updateVariable({
        actor: admin,
        projectId,
        stackId: null,
        variableId,
        value: "x".repeat(sizeBytes)
      });
    return { create, resize };
  };

  test("should refuse a variable that would take the project's values past 4 MB", async () => {
    // Setup
    const { create } = await setup();
    for (let i = 0; i < 15; i += 1) {
      // eslint-disable-next-line no-await-in-loop -- each save reads the total the previous one left
      await create(`V${i}`, 256 * KB);
    }

    // Action
    const attempt = create("ONE_MORE", 256 * KB);

    // Assert
    await expect(attempt).rejects.toBeInstanceOf(QuotaExceededError);
    await expect(attempt).rejects.toThrow(
      "This would bring the project's variable values to 4.1 MB. A project's variable values can total at most 4 MB."
    );
  });

  test("should measure an edited value without the value it replaces", async () => {
    // Setup
    const { create, resize } = await setup();
    const variables = [];
    for (let i = 0; i < 15; i += 1) {
      // eslint-disable-next-line no-await-in-loop -- each save reads the total the previous one left
      variables.push(await create(`V${i}`, 256 * KB));
    }
    await create("SMALLER", 200 * KB);

    // Action: counted on top of its own old value, rewriting it would pass the limit.
    const rewritten = await resize(variables[0].variable.id, 256 * KB);

    // Assert
    expect(rewritten.value).toHaveLength(256 * KB);
  });
});
