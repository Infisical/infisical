import { createHmac, randomUUID } from "node:crypto";

import type {
  CheckRunRequestedActionEvent,
  CheckRunRerequestedEvent,
  CheckSuiteRerequestedEvent,
  PushEvent
} from "@octokit/webhooks-types";

import { logger } from "@app/lib/logger";

import type { TDataSourceRecord } from "../../models/data-source";
import type { TQueueGitHubPullRequestEvent } from "../../models/providers/github/github-secret-scanning-types";
import {
  SecretScanningDataSource,
  SecretScanningScanTrigger,
  SecretScanningScanType
} from "../../models/secret-scanning-enums";
import type { TSecretScanningDataSourceCredentials } from "../../models/secret-scanning-types";
import { buildSecretScanning } from "../../testing/build-secret-scanning";
import { SecretScanningQueues } from "../helpers/scan-queue";
import type { TProviderEventJob } from "../helpers/scan-queue-types";
import { ProviderEventsService, type TPullRequestCheckedEvent, type TReceivedBitbucketPush } from "./service";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const INSTALLATION = { id: 42, node_id: "installation" };
const REPOSITORY = { id: 1001, full_name: "acme/api", name: "api" };
const DELIVERY_ID = "delivery-1";
// The app ID the test builder configures for GitHub Radar.
const OWN_APP = { id: 1001 };
const OTHER_APP = { id: 2002 };

const setup = async (dataSourceOverrides: Partial<TDataSourceRecord> = {}) => {
  const bench = buildSecretScanning();
  const { seed, state, project, queue } = bench;
  const processedEvents: TQueueGitHubPullRequestEvent[] = [];
  const service = new ProviderEventsService(
    bench.dataSourceStore,
    bench.resourceStore,
    bench.scanScheduler,
    bench.scanQueue,
    bench.webhookCredentialCipher,
    bench.instanceConfigService,
    { processEvent: async (event) => void processedEvents.push(event) }
  );
  const dataSource = await seed.dataSource({
    project,
    externalId: String(INSTALLATION.id),
    connectionId: bench.addConnection(dataSourceOverrides.type).id,
    ...dataSourceOverrides
  });

  return {
    ...bench,
    service,
    dataSource,
    processedEvents,
    scans: () => [...state.scans.values()],
    resources: () => [...state.resources.values()],
    jobsIn: (name: string) => queue.jobs.filter((job) => job.queue === name)
  };
};

const encrypt = async (
  { webhookCredentialCipher, project }: Awaited<ReturnType<typeof setup>>,
  credentials: TSecretScanningDataSourceCredentials
) => (await webhookCredentialCipher.forProject(project.projectId)).encrypt(credentials);

const gitHubPush = (overrides: Record<string, unknown> = {}) =>
  ({
    commits: [{ id: "c1" }],
    repository: REPOSITORY,
    installation: INSTALLATION,
    ...overrides
  }) as unknown as PushEvent;

beforeEach(() => {
  vi.clearAllMocks();
});

describe("ProviderEventsService.handleGitHubPush", () => {
  const knownRepository = { externalId: String(REPOSITORY.id), name: REPOSITORY.full_name };

  test("should scan the commits pushed to a known repository", async () => {
    // Setup
    const { service, seed, dataSource, scans, jobsIn } = await setup();
    const resource = await seed.resource({ ...knownRepository, dataSourceId: dataSource.id });
    const payload = gitHubPush();

    // Action
    await service.handleGitHubPush(payload);

    // Assert
    expect(scans()).toMatchObject([
      {
        resourceId: resource.id,
        type: SecretScanningScanType.Realtime,
        trigger: SecretScanningScanTrigger.Push
      }
    ]);
    expect(jobsIn(SecretScanningQueues.realtimeScan).map(({ data }) => data)).toEqual([
      {
        payload,
        dataSourceId: dataSource.id,
        dataSourceType: SecretScanningDataSource.GitHub,
        scanId: scans()[0].id,
        resourceId: resource.id
      }
    ]);
  });

  test("should ignore a push to a known repository while scanning new commits is off, whatever discovery is", async () => {
    // Setup
    const { service, seed, dataSource, scans } = await setup({ isScanNewCommitsEnabled: false });
    await seed.resource({ ...knownRepository, dataSourceId: dataSource.id });

    // Action
    await service.handleGitHubPush(gitHubPush());

    // Assert
    expect(scans()).toEqual([]);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("scanning new commits is disabled"));
  });

  test("should ignore a push from an unknown repository while discovery is off", async () => {
    // Setup
    const { service, scans, resources } = await setup({ isDiscoveryEnabled: false });

    // Action
    await service.handleGitHubPush(gitHubPush());

    // Assert
    expect(resources()).toEqual([]);
    expect(scans()).toEqual([]);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("discovery is disabled"));
  });

  test.each([
    [
      "scan its whole history, not the push",
      { isHistoricalScanEnabled: true, isScanNewCommitsEnabled: true },
      [{ type: SecretScanningScanType.Historical, trigger: SecretScanningScanTrigger.Push }],
      SecretScanningQueues.fullScan
    ],
    [
      "scan the push when history isn't scanned",
      { isHistoricalScanEnabled: false, isScanNewCommitsEnabled: true },
      [{ type: SecretScanningScanType.Realtime, trigger: SecretScanningScanTrigger.Push }],
      SecretScanningQueues.realtimeScan
    ],
    [
      "scan nothing when neither is scanned",
      { isHistoricalScanEnabled: false, isScanNewCommitsEnabled: false },
      [],
      null
    ]
  ])("should add an unknown repository and %s", async (_, options, expectedScans, queueName) => {
    // Setup
    const { service, scans, resources, queue } = await setup(options);

    // Action
    await service.handleGitHubPush(gitHubPush());

    // Assert
    expect(resources()).toMatchObject([knownRepository]);
    expect(scans()).toHaveLength(expectedScans.length);
    expect(scans()).toMatchObject(expectedScans);
    expect(queue.jobs.map((job) => job.queue)).toEqual(queueName ? [queueName] : []);
  });

  test("should only log a push of an installation no data source has", async () => {
    // Setup
    const { service, resources } = await setup();

    // Action
    await service.handleGitHubPush(gitHubPush({ installation: { id: 43 } }));

    // Assert
    expect(resources()).toEqual([]);
    expect(logger.error).toHaveBeenCalledWith(
      "secretScanningV2PushEvent: GitHub - Could not find data source [installationId=43]"
    );
  });

  test.each([["commits"], ["installation"]])("should only log a push without its %s", async (field) => {
    // Setup
    const { service, resources } = await setup();

    // Action
    await service.handleGitHubPush(gitHubPush({ [field]: undefined }));

    // Assert
    expect(resources()).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Insufficient data"));
  });
});

describe("ProviderEventsService.handleGitHubInstallationDeleted", () => {
  test("should mark the installation's data source as disconnected", async () => {
    // Setup
    const { service, dataSource, state } = await setup();

    // Action
    await service.handleGitHubInstallationDeleted(INSTALLATION.id);

    // Assert
    expect(state.dataSources.get(dataSource.id)?.isDisconnected).toBe(true);
  });

  test("should leave other data sources connected", async () => {
    // Setup
    const { service, dataSource, state } = await setup();

    // Action
    await service.handleGitHubInstallationDeleted(43);

    // Assert
    expect(state.dataSources.get(dataSource.id)?.isDisconnected).toBe(false);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("Could not find data source"));
  });
});

describe("ProviderEventsService on GitHub pull request events", () => {
  const { name: _name, ...repository } = REPOSITORY;
  const source = { installationId: INSTALLATION.id, repository };

  const pullRequestPayload = (overrides: Record<string, unknown> = {}, headRepository: unknown = REPOSITORY) =>
    ({
      action: "opened",
      installation: INSTALLATION,
      repository: REPOSITORY,
      pull_request: { number: 7, base: { sha: "base" }, head: { sha: "head", repo: headRepository } },
      ...overrides
    }) as unknown as TPullRequestCheckedEvent;

  const checkRunPayload = (overrides: Record<string, unknown> = {}) => ({
    installation: INSTALLATION,
    repository: REPOSITORY,
    check_run: { id: 900, external_id: "scan-1", app: OWN_APP },
    ...overrides
  });
  const rerequested = (overrides?: Record<string, unknown>) =>
    checkRunPayload(overrides) as unknown as CheckRunRerequestedEvent;
  const requestedAction = (overrides?: Record<string, unknown>) =>
    checkRunPayload({
      requested_action: { identifier: "ignore" },
      sender: { id: 5, login: "octocat" },
      ...overrides
    }) as unknown as CheckRunRequestedActionEvent;
  const suiteRerequested = (overrides: Record<string, unknown> = {}) =>
    ({
      installation: INSTALLATION,
      repository: REPOSITORY,
      check_suite: { id: 800, app: OWN_APP },
      ...overrides
    }) as unknown as CheckSuiteRerequestedEvent;

  test.each<[string, TPullRequestCheckedEvent, { isFromFork: boolean; previousHeadSha?: string }]>([
    ["an opened pull request", pullRequestPayload(), { isFromFork: false }],
    [
      "a push to a pull request, with the head before it",
      pullRequestPayload({ action: "synchronize", before: "previous" }),
      { isFromFork: false, previousHeadSha: "previous" }
    ],
    ["a pull request from a fork", pullRequestPayload({}, { id: 2 }), { isFromFork: true }],
    ["a pull request from a fork since deleted", pullRequestPayload({}, null), { isFromFork: true }]
  ])("should only queue %s, keyed by its delivery", async (_, payload, expected) => {
    // Setup
    const { service, queue, scans, processedEvents } = await setup();

    // Action
    await service.handleGitHubPullRequest(payload, DELIVERY_ID);

    // Assert
    expect(queue.jobs).toEqual([
      {
        queue: SecretScanningQueues.general,
        data: {
          dataSourceType: SecretScanningDataSource.GitHub,
          event: {
            ...source,
            event: "pull-request",
            pullRequest: { number: 7, baseSha: "base", headSha: "head" },
            previousHeadSha: undefined,
            ...expected
          }
        },
        opts: {
          jobId: `secret-scanning-data-source-event-github-${DELIVERY_ID}`,
          attempts: 3,
          backoff: { type: "fixed", delay: 30_000 }
        }
      }
    ]);
    expect(scans()).toEqual([]);
    expect(processedEvents).toEqual([]);
  });

  test("should queue a re-run of a check, of a suite, and a skip", async () => {
    // Setup
    const { service, queue } = await setup();

    // Action
    await service.handleGitHubCheckRunRerequested(rerequested(), "d1");
    await service.handleGitHubCheckSuiteRerequested(suiteRerequested(), "d2");
    await service.handleGitHubCheckRunRequestedAction(requestedAction(), "d3");

    // Assert
    expect(queue.jobs.map(({ data }) => (data as TProviderEventJob).event)).toEqual([
      { ...source, event: "check-run-rerequested", checkRunId: 900, externalId: "scan-1" },
      { ...source, event: "check-suite-rerequested", checkSuiteId: 800 },
      {
        ...source,
        event: "check-run-requested-action",
        checkRunId: 900,
        externalId: "scan-1",
        action: "ignore",
        sender: { id: 5, login: "octocat" }
      }
    ]);
    expect(queue.jobs.map(({ opts }) => opts?.jobId)).toEqual([
      "secret-scanning-data-source-event-github-d1",
      "secret-scanning-data-source-event-github-d2",
      "secret-scanning-data-source-event-github-d3"
    ]);
  });

  test("should ignore the checks of other apps", async () => {
    // Setup
    const { service, queue } = await setup();
    const otherCheckRun = { check_run: { id: 900, external_id: "scan-1", app: OTHER_APP } };

    // Action
    await service.handleGitHubCheckRunRerequested(rerequested(otherCheckRun), "d1");
    await service.handleGitHubCheckSuiteRerequested(
      suiteRerequested({ check_suite: { id: 800, app: OTHER_APP } }),
      "d2"
    );
    await service.handleGitHubCheckRunRequestedAction(requestedAction(otherCheckRun), "d3");

    // Assert
    expect(queue.jobs).toEqual([]);
  });

  test("should only log events without an installation, or a skip without its action", async () => {
    // Setup
    const { service, queue } = await setup();
    const installation = undefined;

    // Action
    await service.handleGitHubPullRequest(pullRequestPayload({ installation }), "d1");
    await service.handleGitHubCheckRunRerequested(rerequested({ installation }), "d2");
    await service.handleGitHubCheckSuiteRerequested(suiteRerequested({ installation }), "d3");
    await service.handleGitHubCheckRunRequestedAction(requestedAction({ installation }), "d4");
    await service.handleGitHubCheckRunRequestedAction(requestedAction({ requested_action: {} }), "d5");

    // Assert
    expect(queue.jobs).toEqual([]);
    expect(logger.warn).toHaveBeenCalledTimes(5);
  });

  test("should have the webhook fail when the event can't be queued, so GitHub shows it as undelivered", async () => {
    // Setup
    const { service, queue } = await setup();
    queue.queue = async () => {
      throw new Error("redis is down");
    };

    // Assert
    await expect(service.handleGitHubPullRequest(pullRequestPayload(), DELIVERY_ID)).rejects.toThrow("redis is down");
  });
});

describe("ProviderEventsService.processQueuedEvent", () => {
  const event = { event: "check-suite-rerequested" } as TQueueGitHubPullRequestEvent;

  test("should hand a GitHub event to the checks", async () => {
    // Setup
    const { service, processedEvents } = await setup();

    // Action
    await service.processQueuedEvent({ dataSourceType: SecretScanningDataSource.GitHub, event });

    // Assert
    expect(processedEvents).toEqual([event]);
  });

  test("should only log an event of a provider that queues none", async () => {
    // Setup
    const { service, processedEvents } = await setup();
    const job = { dataSourceType: SecretScanningDataSource.GitLab, event } as unknown as TProviderEventJob;

    // Action
    await service.processQueuedEvent(job);

    // Assert
    expect(processedEvents).toEqual([]);
    expect(logger.error).toHaveBeenCalledWith(
      "secretScanningV2Queue: Data source has no event processing [dataSourceType=gitlab]"
    );
  });
});

describe("ProviderEventsService.handleGitLabPush", () => {
  const TOKEN = "webhook-token";
  const PROJECT = { id: 55, path_with_namespace: "acme/web" };

  const setupGitLab = async (overrides: Partial<TDataSourceRecord> = {}) => {
    const bench = await setup({
      type: SecretScanningDataSource.GitLab,
      externalId: null,
      config: { scope: "group", groupId: 9 } as TDataSourceRecord["config"],
      isHistoricalScanEnabled: false
    });
    const encryptedCredentials = await encrypt(bench, { token: TOKEN, hookId: 1 });
    bench.state.dataSources.set(bench.dataSource.id, { ...bench.dataSource, encryptedCredentials, ...overrides });

    const push = (received: { payload?: Record<string, unknown>; token?: string; dataSourceId?: string } = {}) => ({
      dataSourceId: received.dataSourceId ?? bench.dataSource.id,
      token: received.token ?? TOKEN,
      payload: { total_commits_count: 1, project: PROJECT, ...received.payload } as unknown as Parameters<
        ProviderEventsService["handleGitLabPush"]
      >[0]["payload"]
    });
    return { ...bench, push };
  };

  test("should scan a push that carries the data source's token", async () => {
    // Setup
    const { service, push, scans, resources, queue } = await setupGitLab();

    // Action
    await service.handleGitLabPush(push());

    // Assert
    expect(resources()).toMatchObject([{ externalId: "55", name: "acme/web" }]);
    expect(scans()).toMatchObject([{ type: SecretScanningScanType.Realtime }]);
    expect(queue.jobs).toMatchObject([
      { data: { dataSourceType: SecretScanningDataSource.GitLab, payload: push().payload } }
    ]);
  });

  test.each([
    ["wrong", "webhook-tokem"],
    ["shorter", "webhook"],
    ["missing", ""]
  ])("should ignore a push whose token is %s", async (_, token) => {
    // Setup
    const { service, push, resources, dataSource } = await setupGitLab();

    // Action
    await service.handleGitLabPush(push({ token }));

    // Assert
    expect(resources()).toEqual([]);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      `secretScanningV2PushEvent: GitLab - Invalid webhook token [dataSourceId=${dataSource.id}] [projectId=55]`
    );
  });

  test.each([
    ["no commits", { total_commits_count: 0 }],
    ["no project", { project: undefined }]
  ])("should ignore a push with %s", async (_, payload) => {
    // Setup
    const { service, push, resources } = await setupGitLab();

    // Action
    await service.handleGitLabPush(push({ payload }));

    // Assert
    expect(resources()).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("GitLab - Insufficient data"));
  });

  test("should ignore a push for no data source, or for one of another provider", async () => {
    // Setup
    const { service, push, resources, seed, project } = await setupGitLab();
    const gitHubDataSource = await seed.dataSource({ project });

    // Action
    await service.handleGitLabPush(push({ dataSourceId: randomUUID() }));
    await service.handleGitLabPush(push({ dataSourceId: gitHubDataSource.id }));

    // Assert
    expect(resources()).toEqual([]);
    expect(logger.error).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenLastCalledWith(expect.stringContaining("GitLab - Could not find data source"));
  });

  test("should check the saved config before it decrypts the credentials", async () => {
    // Setup
    const { service, push, resources, dataSource } = await setupGitLab({
      config: {} as TDataSourceRecord["config"],
      encryptedCredentials: Buffer.from("not decryptable")
    });

    // Action
    await service.handleGitLabPush(push());

    // Assert
    expect(resources()).toEqual([]);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: "ZodError" }),
      `secretScanningV2PushEvent: GitLab - Invalid data source config [dataSourceId=${dataSource.id}] [projectId=55]`
    );
  });

  test("should ignore a push for a data source with no webhook", async () => {
    // Setup
    const { service, push, resources } = await setupGitLab({ encryptedCredentials: null });

    // Action
    await service.handleGitLabPush(push());

    // Assert
    expect(resources()).toEqual([]);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("GitLab - Could not find encrypted credentials"));
  });
});

describe("ProviderEventsService.handleBitbucketPush", () => {
  const SECRET = "webhook-secret";
  const REPOSITORY_UUID = "{repo-uuid}";
  const sign = (body: string, secret = SECRET) => createHmac("sha256", secret).update(body).digest("hex");

  const setupBitbucket = async (overrides: Partial<TDataSourceRecord> = {}) => {
    const bench = await setup({
      type: SecretScanningDataSource.Bitbucket,
      externalId: null,
      config: { workspaceSlug: "acme", isScanMergeCommitsEnabled: true },
      isHistoricalScanEnabled: false
    });
    const encryptedCredentials = await encrypt(bench, { webhookId: "{hook}", webhookSecret: SECRET });
    bench.state.dataSources.set(bench.dataSource.id, { ...bench.dataSource, encryptedCredentials, ...overrides });

    const push = (received: Record<string, unknown> = {}) => {
      const body = {
        push: { changes: [{ commits: [] }] },
        repository: { uuid: REPOSITORY_UUID, full_name: "acme/mobile", workspace: { uuid: "{workspace}" } }
      };
      const bodyString = JSON.stringify(body);
      return {
        ...body,
        dataSourceId: bench.dataSource.id,
        bodyString,
        receivedSignature: sign(bodyString),
        ...received
      } as unknown as TReceivedBitbucketPush;
    };
    return { ...bench, push };
  };

  test("should scan a signed push, and queue what it was verified with", async () => {
    // Setup
    const { service, push, scans, resources, queue } = await setupBitbucket();
    const received = push();

    // Action
    await service.handleBitbucketPush(received);

    // Assert
    expect(resources()).toMatchObject([{ externalId: REPOSITORY_UUID, name: "acme/mobile" }]);
    expect(scans()).toMatchObject([{ type: SecretScanningScanType.Realtime }]);
    expect(queue.jobs.map(({ data }) => (data as { payload: unknown }).payload)).toEqual([received]);
    expect(received).toMatchObject({
      bodyString: expect.any(String) as string,
      receivedSignature: expect.any(String) as string
    });
  });

  test.each([
    ["signed with another secret", { receivedSignature: sign("{}", "other-secret") }],
    ["whose body was changed", { bodyString: "{}" }],
    ["without a signature", { receivedSignature: "" }]
  ])("should ignore a push %s", async (_, received) => {
    // Setup
    const { service, push, resources, dataSource } = await setupBitbucket();

    // Action
    await service.handleBitbucketPush(push(received));

    // Assert
    expect(resources()).toEqual([]);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      `secretScanningV2PushEvent: Bitbucket - Invalid signature for webhook [dataSourceId=${dataSource.id}] [workspaceUuid={workspace}]`
    );
  });

  test.each([
    ["no changes", { push: { changes: [] } }],
    ["no workspace", { repository: { uuid: REPOSITORY_UUID } }]
  ])("should ignore a push with %s", async (_, received) => {
    // Setup
    const { service, push, resources } = await setupBitbucket();

    // Action
    await service.handleBitbucketPush(push(received));

    // Assert
    expect(resources()).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Bitbucket - Insufficient data"));
  });

  test("should ignore a push for no data source", async () => {
    // Setup
    const { service, push, resources } = await setupBitbucket();

    // Action
    await service.handleBitbucketPush(push({ dataSourceId: randomUUID() }));

    // Assert
    expect(resources()).toEqual([]);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("Bitbucket - Could not find data source"));
  });

  test("should check the saved config before it decrypts the credentials", async () => {
    // Setup
    const { service, push, resources } = await setupBitbucket({
      config: {} as TDataSourceRecord["config"],
      encryptedCredentials: Buffer.from("not decryptable")
    });

    // Action
    await service.handleBitbucketPush(push());

    // Assert
    expect(resources()).toEqual([]);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: "ZodError" }),
      expect.stringContaining("Bitbucket - Invalid data source config")
    );
  });

  test("should ignore a push for a data source with no webhook", async () => {
    // Setup
    const { service, push, resources } = await setupBitbucket({ encryptedCredentials: null });

    // Action
    await service.handleBitbucketPush(push());

    // Assert
    expect(resources()).toEqual([]);
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining("Bitbucket - Could not find encrypted credentials")
    );
  });
});
