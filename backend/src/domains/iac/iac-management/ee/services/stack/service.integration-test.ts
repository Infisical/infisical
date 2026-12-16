import { ProjectMembershipRole } from "@app/db/schemas";
import { EntityNotFoundError, PermissionDeniedError, StateConflictError } from "@app/domains/lib/errors";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { IacRunKind } from "../../models/iac-run";
import { IacVariableCategory } from "../../models/iac-variable";
import { buildIacManagement, createIacProject, iacState } from "../../testing/build-iac-management";

describe("IaC stacks", () => {
  const h = setupIntegration();

  const setup = async () => {
    const iac = await buildIacManagement(h.db);
    const project = await createIacProject(h.db, h.factories, iac);
    const { projectId, admin, scope } = project;
    const createStack = (name: string) => iac.iacStackService.createStack({ actor: admin, projectId, name });
    const start = (stackId: string, kind = IacRunKind.PlanAndApply) =>
      iac.iacRunService.startRun({
        actor: admin,
        projectId,
        stackId,
        kind,
        message: "run",
        branch: "main",
        commitSha: "a".repeat(40)
      });
    const claim = async () => {
      const claimed = await iac.iacExecutorService.claimJob(scope);
      if (!claimed) throw new Error("expected a job to claim");
      return claimed;
    };
    const setVariable = (stackId: string | null, key: string, value: string, isSensitive = false) =>
      iac.iacVariableService.createVariable({
        actor: admin,
        projectId,
        stackId,
        key,
        category: IacVariableCategory.Terraform,
        value,
        isSensitive,
        isHcl: false,
        description: ""
      });
    return { iac, ...project, createStack, start, claim, setVariable };
  };

  test("should refuse a second stack with a name the project already uses", async () => {
    const { createStack } = await setup();
    await createStack("prod");

    const attempt = () => createStack("prod");

    await expect(attempt()).rejects.toBeInstanceOf(StateConflictError);
    await expect(attempt()).rejects.toThrow("This project already has a stack named 'prod'");
  });

  test.each(["", "has space", "-leading", "a/b", "x".repeat(65)])("should refuse the stack name '%s'", async (name) => {
    const { createStack } = await setup();

    await expect(createStack(name)).rejects.toThrow("is not a valid stack name");
  });

  test("should run two stacks of a project at once, each holding its own lock and state", async () => {
    // Setup
    const { iac, admin, projectId, stackId, createStack, start, claim } = await setup();
    const prod = await createStack("prod");
    const runOfDefault = await start(stackId);
    const runOfProd = await start(prod.id);

    // Action: both plans are claimable, though each holds its stack's lock.
    const first = await claim();
    const second = await claim();
    expect(new Set([first.spec.stackId, second.spec.stackId])).toEqual(new Set([stackId, prod.id]));
    const lockHolderOf = async (id: string) =>
      (await iac.iacStackService.getStack({ actor: admin, projectId, stackId: id })).toJSON().lockedByRunId;
    expect(await lockHolderOf(stackId)).toBe(runOfDefault.id);
    expect(await lockHolderOf(prod.id)).toBe(runOfProd.id);
    await iac.iacStackService.forceUnlock({ actor: admin, projectId, stackId: prod.id });
    await iac.iacStateService.importState({
      actor: admin,
      projectId,
      stackId: prod.id,
      state: iacState(1, ["bucket"])
    });

    // Assert: ending the run of one stack and writing its state leaves the other's lock and state alone.
    expect(await lockHolderOf(stackId)).toBe(runOfDefault.id);
    const versionsOf = async (id: string) =>
      (await iac.iacStateService.listVersions({ actor: admin, projectId, stackId: id, limit: 10, offset: 0 })).versions;
    expect(await versionsOf(prod.id)).toHaveLength(1);
    expect(await versionsOf(stackId)).toHaveLength(0);
    const defaultStack = await iac.iacStackService.getStack({ actor: admin, projectId, stackId });
    expect(defaultStack.currentStateVersionId).toBeNull();
  });

  test("should give a run the project's variables with the stack's own replacing those of the same key", async () => {
    // Setup
    const { iac, stackId, createStack, start, claim, setVariable } = await setup();
    const prod = await createStack("prod");
    await setVariable(null, "region", "us-east-1");
    await setVariable(null, "team", "platform");
    await setVariable(prod.id, "region", "eu-west-1");
    await setVariable(prod.id, "size", "large");

    // Action
    await start(stackId, IacRunKind.Speculative);
    const ofDefault = await claim();
    await start(prod.id, IacRunKind.Speculative);
    const ofProd = await claim();
    const valuesOf = async (token: string) =>
      Object.fromEntries((await iac.iacExecutorService.getVariables(token)).map(({ key, value }) => [key, value]));

    // Assert
    expect(await valuesOf(ofDefault.token)).toEqual({ region: "us-east-1", team: "platform" });
    expect(await valuesOf(ofProd.token)).toEqual({ region: "eu-west-1", team: "platform", size: "large" });
  });

  test("should not find a stack, its runs, state or variables through another project", async () => {
    // Setup: the caller administers their own project and names a stack of someone else's.
    const { iac, stackId, start, setVariable } = await setup();
    const run = await start(stackId);
    const variable = await setVariable(stackId, "token", "secret", true);
    const other = await createIacProject(h.db, h.factories, iac);
    const asOther = { actor: other.admin, projectId: other.projectId, stackId };

    // Action
    const attempts = [
      () => iac.iacStackService.getStack(asOther),
      () => iac.iacStackService.updateStack({ ...asOther, description: "taken" }),
      () => iac.iacStackService.deleteStack(asOther),
      () => iac.iacStackService.lock({ ...asOther, reason: "mine" }),
      () => iac.iacStackService.forceUnlock(asOther),
      () => iac.iacRunService.listRuns({ ...asOther, limit: 10, offset: 0 }),
      () => iac.iacRunService.getRun({ ...asOther, runId: run.id }),
      () => iac.iacRunService.cancelRun({ ...asOther, runId: run.id }),
      () =>
        iac.iacRunService.startRun({
          ...asOther,
          kind: IacRunKind.PlanAndApply,
          message: "run",
          branch: "main",
          commitSha: "a".repeat(40)
        }),
      () => iac.iacStateService.listVersions({ ...asOther, limit: 10, offset: 0 }),
      () => iac.iacStateService.importState({ ...asOther, state: iacState(1) }),
      () => iac.iacVariableService.listVariables(asOther),
      () => iac.iacVariableService.updateVariable({ ...asOther, variableId: variable.variable.id, value: "x" }),
      () => iac.iacVariableService.deleteVariable({ ...asOther, variableId: variable.variable.id }),
      () =>
        iac.iacVariableService.createVariable({
          ...asOther,
          key: "k",
          category: IacVariableCategory.Terraform,
          value: "v",
          isSensitive: false,
          isHcl: false,
          description: ""
        })
    ];

    // Assert
    for (const attempt of attempts) {
      // eslint-disable-next-line no-await-in-loop
      await expect(attempt()).rejects.toBeInstanceOf(EntityNotFoundError);
    }
  });

  test("should refuse a viewer who creates, edits or deletes a stack", async () => {
    const { iac, projectId, stackId, member } = await setup();
    const viewer = await member(ProjectMembershipRole.Viewer);

    const attempts = [
      () => iac.iacStackService.createStack({ actor: viewer, projectId, name: "prod" }),
      () => iac.iacStackService.updateStack({ actor: viewer, projectId, stackId, description: "mine" }),
      () => iac.iacStackService.deleteStack({ actor: viewer, projectId, stackId })
    ];

    for (const attempt of attempts) {
      // eslint-disable-next-line no-await-in-loop
      await expect(attempt()).rejects.toBeInstanceOf(PermissionDeniedError);
    }
  });

  test("should refuse deleting a stack with an unfinished run, then delete it with its runs and variables", async () => {
    // Setup
    const { iac, admin, projectId, createStack, start, setVariable } = await setup();
    const prod = await createStack("prod");
    await setVariable(prod.id, "region", "eu-west-1");
    const run = await start(prod.id);
    const ref = { actor: admin, projectId, stackId: prod.id };

    // Action
    const whileRunning = iac.iacStackService.deleteStack(ref);
    await expect(whileRunning).rejects.toBeInstanceOf(StateConflictError);
    await iac.iacRunService.cancelRun({ ...ref, runId: run.id });
    await iac.iacStackService.deleteStack(ref);

    // Assert
    const stacks = await iac.iacStackService.listStacks({ actor: admin, projectId });
    expect(stacks.map(({ stack }) => stack.name)).toEqual(["default"]);
    await expect(iac.iacRunService.getRun({ ...ref, runId: run.id })).rejects.toBeInstanceOf(EntityNotFoundError);
  });

  test("should list each stack with its latest run", async () => {
    const { iac, admin, projectId, stackId, createStack, start } = await setup();
    const prod = await createStack("prod");
    await start(stackId, IacRunKind.Speculative);
    const latest = await start(stackId, IacRunKind.Speculative);

    const stacks = await iac.iacStackService.listStacks({ actor: admin, projectId });

    expect(stacks.map(({ stack, latestRun }) => [stack.id, latestRun?.id ?? null])).toEqual([
      [stackId, latest.id],
      [prod.id, null]
    ]);
  });
});
