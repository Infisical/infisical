import { ProjectMembershipRole } from "@app/db/schemas";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { IacVariableCategory } from "../../models/iac-variable";
import { buildIacManagement, createIacProject } from "../../testing/build-iac-management";

describe("IaC environment variable permission", () => {
  const h = setupIntegration();

  const setup = async () => {
    const iac = await buildIacManagement(h.db);
    const { projectId, admin, member } = await createIacProject(h.db, h.factories, iac);
    const operator = await member(ProjectMembershipRole.IacOperator);
    const attributes = (key: string, category: IacVariableCategory) => ({
      projectId,
      stackId: null,
      key,
      category,
      value: "value",
      isSensitive: false,
      isHcl: false,
      description: ""
    });
    const adminCreates = async (key: string, category: IacVariableCategory) =>
      (await iac.iacVariableService.createVariable({ actor: admin, ...attributes(key, category) })).variable.id;
    return { iac, projectId, admin, operator, attributes, adminCreates };
  };

  test("should let an Operator create, edit and delete Terraform variables", async () => {
    // Setup
    const { iac, projectId, operator, attributes } = await setup();

    // Action
    const created = await iac.iacVariableService.createVariable({
      actor: operator,
      ...attributes("region", IacVariableCategory.Terraform)
    });
    const updated = await iac.iacVariableService.updateVariable({
      actor: operator,
      projectId,
      stackId: null,
      variableId: created.variable.id,
      value: "eu-west-1"
    });
    await iac.iacVariableService.deleteVariable({
      actor: operator,
      projectId,
      stackId: null,
      variableId: created.variable.id
    });

    // Assert
    expect(updated.value).toBe("eu-west-1");
    expect(await iac.iacVariableService.listVariables({ actor: operator, projectId, stackId: null })).toHaveLength(0);
  });

  test("should refuse an Operator creating an environment variable", async () => {
    // Setup
    const { iac, operator, attributes } = await setup();

    // Action
    const attempt = iac.iacVariableService.createVariable({
      actor: operator,
      ...attributes("GIT_CONFIG_COUNT", IacVariableCategory.Environment)
    });

    // Assert
    await expect(attempt).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("should refuse an Operator editing or deleting an environment variable an Admin set", async () => {
    // Setup
    const { iac, projectId, operator, adminCreates } = await setup();
    const variableId = await adminCreates("AWS_REGION", IacVariableCategory.Environment);

    // Action
    const edit = iac.iacVariableService.updateVariable({
      actor: operator,
      projectId,
      stackId: null,
      variableId,
      value: "x"
    });
    await expect(edit).rejects.toBeInstanceOf(PermissionDeniedError);
    const remove = iac.iacVariableService.deleteVariable({ actor: operator, projectId, stackId: null, variableId });

    // Assert
    await expect(remove).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("should refuse an Operator moving a variable into or out of the environment category", async () => {
    // Setup
    const { iac, projectId, operator, adminCreates } = await setup();
    const terraformId = await adminCreates("git_config_count", IacVariableCategory.Terraform);
    const environmentId = await adminCreates("AWS_REGION", IacVariableCategory.Environment);

    // Action and assert, one at a time so neither refusal goes unobserved.
    const intoEnvironment = iac.iacVariableService.updateVariable({
      actor: operator,
      projectId,
      stackId: null,
      variableId: terraformId,
      key: "GIT_CONFIG_COUNT",
      category: IacVariableCategory.Environment
    });
    await expect(intoEnvironment).rejects.toBeInstanceOf(PermissionDeniedError);
    const outOfEnvironment = iac.iacVariableService.updateVariable({
      actor: operator,
      projectId,
      stackId: null,
      variableId: environmentId,
      key: "aws_region",
      category: IacVariableCategory.Terraform
    });

    await expect(outOfEnvironment).rejects.toBeInstanceOf(PermissionDeniedError);
    const categories = (await iac.iacVariableService.listVariables({ actor: operator, projectId, stackId: null }))
      .map(({ variable }) => `${variable.key}:${variable.category}`)
      .sort();
    expect(categories).toEqual(["AWS_REGION:env", "git_config_count:terraform"]);
  });

  test("should let an Admin manage environment variables", async () => {
    // Setup
    const { iac, projectId, admin, adminCreates } = await setup();
    const variableId = await adminCreates("AWS_REGION", IacVariableCategory.Environment);

    // Action
    const updated = await iac.iacVariableService.updateVariable({
      actor: admin,
      projectId,
      stackId: null,
      variableId,
      value: "eu-west-1"
    });
    await iac.iacVariableService.deleteVariable({ actor: admin, projectId, stackId: null, variableId });

    // Assert
    expect(updated.value).toBe("eu-west-1");
  });
});
