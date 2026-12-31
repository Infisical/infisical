import { randomUUID } from "node:crypto";

import { ProjectMembershipRole } from "@app/db/schemas";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { AlertPermissionAction, type TAlertContext } from "@app/domains/platform/alerting/ce/module";
import { buildAlerting } from "@app/domains/platform/alerting/ce/testing/build-alerting";

import { SECRET_SCANNING_RESOURCE_TYPE, SecretScanningAlertEvent } from "../../models/secret-scanning-alert-defaults";
import {
  SecretScanningDataSource,
  SecretScanningScanTrigger,
  SecretScanningScanType
} from "../../models/secret-scanning-enums";
import { buildSecretScanning, SITE_URL } from "../../testing/build-secret-scanning";
import { SecretScanningAlertProvider } from "./provider";

const setup = async () => {
  const secretScanning = buildSecretScanning();
  const { seed, project, dataSourceStore, scanStore, permissionService } = secretScanning;

  const dataSource = await seed.dataSource({
    project,
    name: "payments-github",
    type: SecretScanningDataSource.GitHub
  });
  const resource = await seed.resource({ dataSourceId: dataSource.id, name: "acme/payments" });
  const scan = await seed.scan({
    resourceId: resource.id,
    type: SecretScanningScanType.Realtime,
    trigger: SecretScanningScanTrigger.Push
  });
  const provider = new SecretScanningAlertProvider(dataSourceStore, scanStore, permissionService, SITE_URL);

  const eventInput = (
    eventType: SecretScanningAlertEvent,
    condition: unknown,
    payload: Record<string, unknown>,
    targetIds = [scan.id]
  ) => ({
    orgId: project.orgId,
    projectId: project.projectId,
    resourceId: dataSource.id,
    eventType,
    condition,
    targetIds,
    payload
  });

  const alertContext = (eventType: SecretScanningAlertEvent): TAlertContext => ({
    id: "alert-1",
    name: "Secrets detected",
    orgId: project.orgId,
    projectId: project.projectId,
    resourceType: SECRET_SCANNING_RESOURCE_TYPE,
    resourceId: dataSource.id,
    eventType,
    condition: null
  });

  const projectUrl = `${SITE_URL}/organizations/${project.orgId}/projects/secret-scanning/${project.projectId}`;

  return { ...secretScanning, provider, dataSource, resource, scan, eventInput, alertContext, projectUrl };
};

describe("SecretScanningAlertProvider", () => {
  test("should declare both events of a data source, for project admins too, without the alert's description", async () => {
    // Setup
    const { provider } = await setup();

    // Assert
    expect(provider.resourceType).toBe("secret-scanning.data-source");
    expect(provider.events.map((event) => event.key)).toEqual([
      "secret-scanning.data-source.secrets-detected",
      "secret-scanning.data-source.scan-failed"
    ]);
    expect(provider.recipientPolicy).toEqual({ allowProjectAdmins: true });
    expect((provider as { sendsAlertDescription?: boolean }).sendsAlertDescription).toBeFalsy();
    expect((provider as { supportsScopeWideAlerts?: boolean }).supportsScopeWideAlerts).toBeFalsy();
  });

  test("should register on Alerting, which checks it implements the discovery its events need", async () => {
    // Setup
    const { provider } = await setup();
    const { module } = buildAlerting();

    // Action
    module.registerProvider(provider);

    // Assert
    expect(module.alertProviderRegistry.get(SECRET_SCANNING_RESOURCE_TYPE)).toBe(provider);
  });

  test.each([
    { condition: { scanTriggers: [] }, message: "at least one trigger" },
    { condition: { scanTriggers: ["push", "push"] }, message: "more than once" },
    { condition: { triggers: ["push"] }, message: "Unrecognized key" }
  ])("should refuse the condition $condition", async ({ condition, message }) => {
    // Setup
    const { provider } = await setup();

    // Action
    const result = provider.events[0].conditionSchema.safeParse(condition);

    // Assert
    expect(result.error?.message).toContain(message);
  });
});

describe("SecretScanningAlertProvider.findEventTargets", () => {
  test("should hear every kind of scan of its data source without a condition", async () => {
    // Setup
    const { provider, scan, dataSource, eventInput } = await setup();

    // Action
    const targets = await provider.findEventTargets(
      eventInput(SecretScanningAlertEvent.SecretsDetected, null, { unresolvedFindings: 3 })
    );

    // Assert
    expect(targets).toEqual([
      {
        event: SecretScanningAlertEvent.SecretsDetected,
        unresolvedFindings: 3,
        scanId: scan.id,
        scanType: SecretScanningScanType.Realtime,
        scanTrigger: SecretScanningScanTrigger.Push,
        resourceName: "acme/payments",
        dataSourceId: dataSource.id,
        dataSourceName: "payments-github",
        dataSourceType: SecretScanningDataSource.GitHub
      }
    ]);
    expect(targets.map((target) => provider.targetId(target))).toEqual([scan.id]);
  });

  test("should not hear a push scan when its condition leaves out pushes", async () => {
    // Setup
    const { provider, scan, eventInput } = await setup();
    const payload = { unresolvedFindings: 1 };

    // Action
    const withoutPush = await provider.findEventTargets(
      eventInput(SecretScanningAlertEvent.SecretsDetected, { scanTriggers: ["pull-request"] }, payload)
    );
    const withPush = await provider.findEventTargets(
      eventInput(SecretScanningAlertEvent.SecretsDetected, { scanTriggers: ["push", "manual"] }, payload)
    );

    // Assert
    expect(withoutPush).toEqual([]);
    expect(withPush).toEqual([expect.objectContaining({ scanId: scan.id })]);
  });

  test("should carry the error of a scan-failed event", async () => {
    // Setup
    const { provider, scan, eventInput } = await setup();

    // Action
    const targets = await provider.findEventTargets(
      eventInput(SecretScanningAlertEvent.ScanFailed, null, { errorMessage: "boom" })
    );

    // Assert
    expect(targets).toEqual([expect.objectContaining({ scanId: scan.id, errorMessage: "boom" })]);
  });

  test.each([{ resourceId: null }, { projectId: null }])(
    "should match nothing for an event with $resourceId$projectId, since every alert is bound to a data source",
    async (missing) => {
      // Setup
      const { provider, eventInput } = await setup();

      // Action
      const targets = await provider.findEventTargets({
        ...eventInput(SecretScanningAlertEvent.SecretsDetected, null, { unresolvedFindings: 1 }),
        ...missing
      });

      // Assert
      expect(targets).toEqual([]);
    }
  );

  test("should not return a scan of another data source or project", async () => {
    // Setup
    const { provider, seed, scan, addProject, project, eventInput } = await setup();
    const otherScan = await seed.scan({
      resourceId: (await seed.resource({ dataSourceId: (await seed.dataSource({ project })).id })).id
    });
    const input = eventInput(SecretScanningAlertEvent.SecretsDetected, null, { unresolvedFindings: 1 }, [
      scan.id,
      otherScan.id
    ]);

    // Action
    const targets = await provider.findEventTargets(input);
    const fromElsewhere = await provider.findEventTargets({
      ...input,
      projectId: addProject(project.orgId).projectId
    });

    // Assert
    expect(targets.map((target) => target.scanId)).toEqual([scan.id]);
    expect(fromElsewhere).toEqual([]);
  });

  test.each([SecretScanningAlertEvent.SecretsDetected, SecretScanningAlertEvent.ScanFailed])(
    "should throw on an unreadable %s payload so the outbox records it",
    async (eventType) => {
      // Setup
      const { provider, eventInput } = await setup();

      // Action
      const result = provider.findEventTargets(eventInput(eventType, null, {}));

      // Assert
      await expect(result).rejects.toThrow(/Unreadable/);
    }
  );
});

describe("SecretScanningAlertProvider.buildPayload", () => {
  test("should summarize the secrets a scan found and link to them", async () => {
    // Setup
    const { provider, scan, project, alertContext, eventInput, projectUrl } = await setup();
    const context = alertContext(SecretScanningAlertEvent.SecretsDetected);
    const targets = await provider.findEventTargets(
      eventInput(SecretScanningAlertEvent.SecretsDetected, null, { unresolvedFindings: 2 })
    );

    // Action
    const payload = provider.buildPayload(context, targets, await provider.buildViewUrl(context));

    // Assert
    expect(payload).toEqual({
      alert: {
        id: "alert-1",
        name: "Secrets detected",
        orgId: project.orgId,
        projectId: project.projectId,
        resourceType: "secret-scanning.data-source",
        viewUrl: `${projectUrl}/findings`
      },
      eventKey: SecretScanningAlertEvent.SecretsDetected,
      eventLabel: "Secrets Detected",
      webhookType: "com.infisical.secret-scanning.secrets-detected",
      resourceKind: "Secret Scanning",
      resourceOwnerKind: "Secret Scanning",
      severity: "critical",
      summary: "2 secrets detected in acme/payments. Rotate any that are real",
      items: [
        {
          id: scan.id,
          title: "acme/payments",
          identifier: "payments-github (GitHub)",
          url: `${projectUrl}/findings?scanId=${scan.id}`,
          fields: [
            { label: "Scan", value: "Push" },
            { label: "Secrets", value: "2" }
          ]
        }
      ]
    });
  });

  test("should link a failed scan to its data source with the error", async () => {
    // Setup
    const { provider, dataSource, alertContext, eventInput, projectUrl } = await setup();
    const context = alertContext(SecretScanningAlertEvent.ScanFailed);
    const targets = await provider.findEventTargets(
      eventInput(SecretScanningAlertEvent.ScanFailed, null, { errorMessage: "clone failed" })
    );

    // Action
    const payload = provider.buildPayload(context, targets, await provider.buildViewUrl(context));

    // Assert
    expect(payload).toMatchObject({
      alert: { viewUrl: `${projectUrl}/data-sources` },
      eventLabel: "Scan Failed",
      webhookType: "com.infisical.secret-scanning.scan-failed",
      severity: "error",
      summary: "Secret scanning failed for acme/payments"
    });
    expect(payload.items[0]).toMatchObject({
      url: `${projectUrl}/data-sources/github/${dataSource.id}`,
      fields: [
        { label: "Scan", value: "Push" },
        { label: "Error", value: "clone failed" }
      ]
    });
  });

  test.each([
    {
      eventType: SecretScanningAlertEvent.SecretsDetected,
      payload: { unresolvedFindings: 1 },
      summary: "2 secrets detected in 2 resources. Rotate any that are real"
    },
    {
      eventType: SecretScanningAlertEvent.ScanFailed,
      payload: { errorMessage: "boom" },
      summary: "Secret scanning failed for 2 resources"
    }
  ])("should summarize several resources of a $eventType alert", async ({ eventType, payload, summary }) => {
    // Setup
    const { provider, alertContext, eventInput } = await setup();
    const [target] = await provider.findEventTargets(eventInput(eventType, null, payload));

    // Action
    const result = provider.buildPayload(alertContext(eventType), [target, target], "url");

    // Assert
    expect(result.summary).toBe(summary);
  });

  test("should say secret in the singular for one", async () => {
    // Setup
    const { provider, alertContext, eventInput } = await setup();
    const targets = await provider.findEventTargets(
      eventInput(SecretScanningAlertEvent.SecretsDetected, null, { unresolvedFindings: 1 })
    );

    // Action
    const result = provider.buildPayload(alertContext(SecretScanningAlertEvent.SecretsDetected), targets, "url");

    // Assert
    expect(result.summary).toBe("1 secret detected in acme/payments. Rotate any that are real");
  });

  test.each([
    { type: SecretScanningScanType.Realtime, trigger: SecretScanningScanTrigger.Manual, label: "Manual scan" },
    {
      type: SecretScanningScanType.Historical,
      trigger: SecretScanningScanTrigger.ResourcesAdded,
      label: "New resource"
    },
    { type: SecretScanningScanType.Realtime, trigger: SecretScanningScanTrigger.PullRequest, label: "Pull request" },
    { type: SecretScanningScanType.Historical, trigger: null, label: "Full scan" },
    { type: SecretScanningScanType.Realtime, trigger: null, label: "Push" }
  ])("should label a $type scan triggered by $trigger as $label", async ({ type, trigger, label }) => {
    // Setup
    const { provider, seed, resource, alertContext, eventInput } = await setup();
    const scan = await seed.scan({ resourceId: resource.id, type, trigger });
    const targets = await provider.findEventTargets(
      eventInput(SecretScanningAlertEvent.SecretsDetected, null, { unresolvedFindings: 1 }, [scan.id])
    );

    // Action
    const result = provider.buildPayload(alertContext(SecretScanningAlertEvent.SecretsDetected), targets, "url");

    // Assert
    expect(result.items[0].fields).toContainEqual({ label: "Scan", value: label });
  });
});

describe("SecretScanningAlertProvider scope and permissions", () => {
  test("should refuse a data source from another project", async () => {
    // Setup
    const { provider, dataSource, project, addProject } = await setup();

    // Action
    const result = provider.assertResourceInScope({
      projectId: addProject(project.orgId).projectId,
      resourceId: dataSource.id
    });

    // Assert
    await expect(result).rejects.toThrow(EntityNotFoundError);
    await expect(result).rejects.toThrow(`Data source with ID '${dataSource.id}' not found in Secret Scanning`);
  });

  test("should accept the project's own data source, or none", async () => {
    // Setup
    const { provider, dataSource, project } = await setup();
    const { projectId } = project;

    // Assert
    await expect(provider.assertResourceInScope({ projectId, resourceId: dataSource.id })).resolves.toBeUndefined();
    await expect(provider.assertResourceInScope({ projectId })).resolves.toBeUndefined();
  });

  test("should refuse an alert outside a project", async () => {
    // Setup
    const { provider, dataSource } = await setup();

    // Action
    const result = provider.assertResourceInScope({ resourceId: dataSource.id });

    // Assert
    await expect(result).rejects.toThrow(RuleViolationError);
    await expect(result).rejects.toThrow("Secret scanning alerts must be managed within a Secret Scanning project");
  });

  test("should need data source read to read, and data source edit for any other action", async () => {
    // Setup
    const { provider, dataSource, project, user, admin } = await setup();
    const input = { orgId: project.orgId, projectId: project.projectId, resourceId: dataSource.id };
    const viewer = await user({ role: ProjectMembershipRole.Viewer });
    const noAccess = await user({ role: ProjectMembershipRole.NoAccess });
    const editor = await admin();
    const { Read, ...writes } = AlertPermissionAction;

    // Assert
    await expect(provider.assertPermission({ ...input, actor: viewer, action: Read })).resolves.toBeUndefined();
    await expect(provider.assertPermission({ ...input, actor: noAccess, action: Read })).rejects.toThrow(
      PermissionDeniedError
    );
    for (const action of Object.values(writes)) {
      // eslint-disable-next-line no-await-in-loop
      await expect(provider.assertPermission({ ...input, actor: viewer, action })).rejects.toThrow(
        PermissionDeniedError
      );
      // eslint-disable-next-line no-await-in-loop
      await expect(provider.assertPermission({ ...input, actor: editor, action })).resolves.toBeUndefined();
    }
  });

  test("should answer not found before permission for another project's data source", async () => {
    // Setup
    const { provider, project, addProject, seed, user } = await setup();
    const elsewhere = await seed.dataSource({ project: addProject(project.orgId) });

    // Action
    const result = provider.assertPermission({
      action: AlertPermissionAction.Read,
      orgId: project.orgId,
      projectId: project.projectId,
      resourceId: elsewhere.id,
      actor: await user()
    });

    // Assert
    await expect(result).rejects.toThrow(EntityNotFoundError);
  });

  test("should name each alert's data source, only within the org", async () => {
    // Setup
    const { provider, dataSource, project, addProject } = await setup();
    const { orgId } = addProject(randomUUID());

    // Action
    const names = await provider.getResourceNames({ orgId: project.orgId, resourceIds: [dataSource.id] });
    const elsewhere = await provider.getResourceNames({ orgId, resourceIds: [dataSource.id] });

    // Assert
    expect(names).toEqual(new Map([[dataSource.id, "payments-github"]]));
    expect(elsewhere).toEqual(new Map());
  });
});
