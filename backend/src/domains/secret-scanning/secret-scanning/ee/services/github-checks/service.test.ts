import { randomUUID } from "node:crypto";

import { ReadFrom, type TReadOptions } from "@app/domains/lib/data-access";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { logger } from "@app/lib/logger";

import type { TDataSourceRecord } from "../../models/data-source";
import { GitHubPullRequestEvent } from "../../models/providers/github/github-secret-scanning-enums";
import type {
  TGitHubPullRequestScanMetadata,
  TGitHubPullRequestScanPayload,
  TQueueGitHubPullRequestEvent
} from "../../models/providers/github/github-secret-scanning-types";
import type { TScanRecord } from "../../models/scan";
import {
  SecretScanningFindingStatus,
  SecretScanningScanStatus,
  SecretScanningScanTrigger,
  SecretScanningScanType
} from "../../models/secret-scanning-enums";
import { buildSecretScanning, SITE_URL } from "../../testing/build-secret-scanning";
import { SecretScanningQueues } from "../helpers/scan-queue";
import type { TRealtimeScanJob } from "../helpers/scan-queue-types";
import { GitHubChecksService } from "./service";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const INSTALLATION_ID = 42;
const REPOSITORY = { id: 1001, full_name: "acme/api" };
const PULL_REQUEST = { number: 7, baseSha: "e".repeat(40), headSha: "b".repeat(40) };
const PREVIOUS_HEAD_SHA = "a".repeat(40);
const SENDER = { id: 5, login: "octocat" };

const setup = async ({
  siteUrl = SITE_URL,
  isKnownRepository = true,
  ...dataSourceOverrides
}: Partial<TDataSourceRecord> & { siteUrl?: string | null; isKnownRepository?: boolean } = {}) => {
  const bench = buildSecretScanning();
  const { seed, state, project, gitHubChecksClient, queue } = bench;
  const buildService = (transactionRunner = bench.transactionRunner) =>
    new GitHubChecksService(
      bench,
      transactionRunner,
      bench.connectionAccessService,
      gitHubChecksClient,
      bench.scanScheduler,
      bench.scanAuditRecorder,
      siteUrl ?? undefined
    );

  const dataSource = await seed.dataSource({
    project,
    externalId: String(INSTALLATION_ID),
    isHistoricalScanEnabled: false,
    ...dataSourceOverrides
  });
  const addRepository = (dataSourceId = dataSource.id) =>
    seed.resource({ dataSourceId, externalId: String(REPOSITORY.id), name: REPOSITORY.full_name });
  const resource = isKnownRepository ? await addRepository() : undefined;

  // A completed check of the pull request, as a later one finds it.
  const seedCheck = ({
    metadata,
    ...overrides
  }: Partial<Omit<TScanRecord, "metadata">> & { metadata?: Partial<TGitHubPullRequestScanMetadata> } = {}) =>
    seed.scan({
      resourceId: resource?.id,
      type: SecretScanningScanType.Realtime,
      trigger: SecretScanningScanTrigger.PullRequest,
      ...overrides,
      metadata: {
        pullRequestNumber: PULL_REQUEST.number,
        baseSha: PULL_REQUEST.baseSha,
        headSha: PULL_REQUEST.headSha,
        checkRunId: 900,
        isComplete: true,
        scanSettingsDigest: "digest",
        fingerprints: ["fingerprint"],
        ...metadata
      }
    });

  const reportCheckRun = (headSha: string, scanId: string) =>
    gitHubChecksClient.createCheckRun({
      installationId: String(INSTALLATION_ID),
      repositoryFullName: REPOSITORY.full_name,
      headSha,
      scanId
    });

  const scans = () => [...state.scans.values()];
  const realtimeJobs = () =>
    queue.jobs
      .filter((job) => job.queue === SecretScanningQueues.realtimeScan)
      .map((job) => job.data as TRealtimeScanJob & { payload: TGitHubPullRequestScanPayload });

  return {
    ...bench,
    service: buildService(),
    buildService,
    dataSource,
    // Only read by tests of a known repository.
    resource: resource!,
    addRepository,
    seedCheck,
    reportCheckRun,
    scans,
    realtimeJobs
  };
};

type TBench = Awaited<ReturnType<typeof setup>>;

// Every read that doesn't ask for the primary misses what was just written.
const lagReplicas = ({ scanStore, resourceStore, dataSourceStore, findingStore }: TBench) => {
  const isPrimary = (options?: TReadOptions) => options?.readFrom === ReadFrom.Primary;

  const findScan = scanStore.findById.bind(scanStore);
  vi.spyOn(scanStore, "findById").mockImplementation(async (id: string, options?: TReadOptions) =>
    isPrimary(options) ? findScan(id) : null
  );
  const findResource = resourceStore.findById.bind(resourceStore);
  vi.spyOn(resourceStore, "findById").mockImplementation(async (id: string, options?: TReadOptions) =>
    isPrimary(options) ? findResource(id) : null
  );
  const findDataSource = dataSourceStore.findById.bind(dataSourceStore);
  vi.spyOn(dataSourceStore, "findById").mockImplementation(async (id: string, options?: TReadOptions) =>
    isPrimary(options) ? findDataSource(id) : null
  );
  const listResources = findingStore.listResourcesOfFindings.bind(findingStore);
  vi.spyOn(findingStore, "listResourcesOfFindings").mockImplementation(async (ids: string[], options?: TReadOptions) =>
    isPrimary(options) ? listResources(ids) : []
  );
};

const pullRequestEvent = (
  overrides: { isFromFork?: boolean; previousHeadSha?: string; installationId?: number } = {}
): TQueueGitHubPullRequestEvent => ({
  event: GitHubPullRequestEvent.PullRequest,
  installationId: INSTALLATION_ID,
  repository: REPOSITORY,
  pullRequest: PULL_REQUEST,
  isFromFork: false,
  ...overrides
});

const rerunEvent = (externalId: string | null): TQueueGitHubPullRequestEvent => ({
  event: GitHubPullRequestEvent.CheckRunRerequested,
  installationId: INSTALLATION_ID,
  repository: REPOSITORY,
  checkRunId: 900,
  externalId
});

const rerunSuiteEvent = (checkSuiteId: number): TQueueGitHubPullRequestEvent => ({
  event: GitHubPullRequestEvent.CheckSuiteRerequested,
  installationId: INSTALLATION_ID,
  repository: REPOSITORY,
  checkSuiteId
});

const skipEvent = (
  externalId: string | null,
  overrides: { action?: string; installationId?: number; repository?: typeof REPOSITORY } = {}
): TQueueGitHubPullRequestEvent => ({
  event: GitHubPullRequestEvent.CheckRunRequestedAction,
  installationId: INSTALLATION_ID,
  repository: REPOSITORY,
  checkRunId: 900,
  externalId,
  action: SecretScanningFindingStatus.FalsePositive,
  sender: SENDER,
  ...overrides
});

const PREVIOUS_SCAN = {
  baseSha: PULL_REQUEST.baseSha,
  headSha: PULL_REQUEST.headSha,
  scanSettingsDigest: "digest",
  fingerprints: ["fingerprint"]
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("GitHubChecksService starting a check", () => {
  test("should create the check run, then its scan and job under the ID the check run names", async () => {
    // Setup
    const { service, project, dataSource, resource, gitHubChecksClient, scans, realtimeJobs } = await setup();

    // Action
    await service.processEvent(pullRequestEvent());

    // Assert
    const [scan] = scans();
    const findingsUrl = `${SITE_URL}/organizations/${project.orgId}/secret-scanning/findings?resourceId=${resource.id}`;
    expect(gitHubChecksClient.checkRuns).toMatchObject([
      {
        installationId: String(INSTALLATION_ID),
        repositoryFullName: REPOSITORY.full_name,
        headSha: PULL_REQUEST.headSha,
        externalId: scan.id,
        status: "queued",
        detailsUrl: findingsUrl
      }
    ]);
    const checkRunId = gitHubChecksClient.checkRuns[0].id;
    expect(scans()).toHaveLength(1);
    expect(scan).toMatchObject({
      resourceId: resource.id,
      status: SecretScanningScanStatus.Queued,
      type: SecretScanningScanType.Realtime,
      trigger: SecretScanningScanTrigger.PullRequest,
      metadata: {
        pullRequestNumber: PULL_REQUEST.number,
        baseSha: PULL_REQUEST.baseSha,
        headSha: PULL_REQUEST.headSha,
        checkRunId
      }
    });
    expect(realtimeJobs()).toEqual([
      {
        dataSourceId: dataSource.id,
        dataSourceType: "github",
        resourceId: resource.id,
        scanId: scan.id,
        payload: {
          installationId: String(INSTALLATION_ID),
          repository: REPOSITORY,
          pullRequest: PULL_REQUEST,
          checkRunId,
          findingsUrl,
          previousScan: undefined
        }
      }
    ]);
  });

  test("should leave out the findings link when the instance has no site URL", async () => {
    // Setup
    const { service, gitHubChecksClient, realtimeJobs } = await setup({ siteUrl: null });

    // Action
    await service.processEvent(pullRequestEvent());

    // Assert
    expect(gitHubChecksClient.checkRuns[0].detailsUrl).toBeUndefined();
    expect(realtimeJobs()[0].payload.findingsUrl).toBeUndefined();
  });

  test("should only log a pull request of an installation no data source has", async () => {
    // Setup
    const { service, gitHubChecksClient, scans } = await setup();

    // Action
    await service.processEvent(pullRequestEvent({ installationId: 43 }));

    // Assert
    expect(gitHubChecksClient.checkRuns).toEqual([]);
    expect(scans()).toEqual([]);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("Could not find data source"));
  });

  test("should treat a data source whose connection is gone as missing", async () => {
    // Setup
    const { service, connectionAccessService, gitHubChecksClient, scans } = await setup();
    connectionAccessService.connections.clear();

    // Action
    await service.processEvent(pullRequestEvent());

    // Assert
    expect(gitHubChecksClient.checkRuns).toEqual([]);
    expect(scans()).toEqual([]);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("Could not find data source"));
  });

  test.each([
    ["scanning new commits is off", { isScanNewCommitsEnabled: false }, "scanning new commits is disabled"],
    [
      "the repository is unknown and discovery is off",
      { isDiscoveryEnabled: false, isKnownRepository: false },
      "discovery is disabled"
    ]
  ])("should ignore a pull request, from a fork or not, when %s", async (_, options, reason) => {
    // Setup
    const { service, gitHubChecksClient, scans, state } = await setup(options);
    const resourceCount = state.resources.size;

    // Action
    await service.processEvent(pullRequestEvent());
    await service.processEvent(pullRequestEvent({ isFromFork: true }));

    // Assert
    expect(gitHubChecksClient.checkRuns).toEqual([]);
    expect(scans()).toEqual([]);
    expect(state.resources.size).toBe(resourceCount);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining(reason));
  });

  test("should add an unknown repository, and scan its history besides the check when the data source does", async () => {
    // Setup
    const { service, gitHubChecksClient, scans, state } = await setup({
      isKnownRepository: false,
      isHistoricalScanEnabled: true
    });

    // Action
    await service.processEvent(pullRequestEvent());

    // Assert
    expect([...state.resources.values()]).toMatchObject([
      { externalId: String(REPOSITORY.id), name: REPOSITORY.full_name }
    ]);
    expect(scans()).toMatchObject([
      { type: SecretScanningScanType.Historical, trigger: SecretScanningScanTrigger.PullRequest },
      { type: SecretScanningScanType.Realtime, trigger: SecretScanningScanTrigger.PullRequest }
    ]);
    expect(gitHubChecksClient.checkRuns).toHaveLength(1);
  });

  test("should start no check when the repository can't be added", async () => {
    // Setup
    const { service, transactionRunner, gitHubChecksClient, scans } = await setup({
      isKnownRepository: false,
      isHistoricalScanEnabled: true
    });
    vi.spyOn(transactionRunner, "run").mockRejectedValue(new Error("connection lost"));

    // Action
    await service.processEvent(pullRequestEvent());

    // Assert
    expect(gitHubChecksClient.checkRuns).toEqual([]);
    expect(scans()).toEqual([]);
  });

  test("should scan nothing when GitHub refuses the check run", async () => {
    // Setup
    const { service, gitHubChecksClient, scans, queue } = await setup();
    gitHubChecksClient.failWritesWith = new Error("Resource not accessible by integration");

    // Action
    await service.processEvent(pullRequestEvent());

    // Assert
    expect(scans()).toEqual([]);
    expect(queue.jobs).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      gitHubChecksClient.failWritesWith,
      expect.stringContaining("could not create check run, skipping scan")
    );
  });

  test("should fail the scan and close its check when the job can't be submitted", async () => {
    // Setup
    const { service, queue, scans, providerClients } = await setup();
    queue.queue = async () => {
      throw new Error("redis is down");
    };

    // Action
    await service.processEvent(pullRequestEvent());

    // Assert
    const statusMessage = "The scan could not be started.";
    expect(scans()).toMatchObject([{ status: SecretScanningScanStatus.Failed, statusMessage }]);
    expect(providerClients.github.callsTo("report.fail")).toEqual([{ reason: statusMessage }]);
  });
});

describe("GitHubChecksService on a pull request from a fork", () => {
  test("should report a skipped check without scanning it or adding its repository", async () => {
    // Setup
    const { service, gitHubChecksClient, scans, state } = await setup({ isKnownRepository: false });

    // Action
    await service.processEvent(pullRequestEvent({ isFromFork: true }));

    // Assert
    expect(gitHubChecksClient.checkRuns).toMatchObject([
      {
        headSha: PULL_REQUEST.headSha,
        conclusion: "skipped",
        output: {
          title: "Fork not scanned",
          summary:
            "Infisical doesn't scan pull requests from forks. Their commits are scanned after they are merged into this repository."
        }
      }
    ]);
    expect(scans()).toEqual([]);
    expect(state.resources.size).toBe(0);
  });

  test("should leave the check a scan already reported on its head", async () => {
    // Setup
    const { service, gitHubChecksClient, reportCheckRun } = await setup();
    await reportCheckRun(PULL_REQUEST.headSha, randomUUID());

    // Action
    await service.processEvent(pullRequestEvent({ isFromFork: true }));

    // Assert
    expect(gitHubChecksClient.checkRuns).toMatchObject([{ conclusion: null }]);
  });

  test("should only log when GitHub refuses the skipped check", async () => {
    // Setup
    const { service, gitHubChecksClient } = await setup();
    gitHubChecksClient.failWritesWith = new Error("Resource not accessible by integration");

    // Assert
    await expect(service.processEvent(pullRequestEvent({ isFromFork: true }))).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      gitHubChecksClient.failWritesWith,
      expect.stringContaining("could not create skipped check run for fork")
    );
  });
});

describe("GitHubChecksService building on the previous check", () => {
  const push = pullRequestEvent({ previousHeadSha: PREVIOUS_HEAD_SHA });

  test("should build on the completed check of the pull request's previous head", async () => {
    // Setup
    const { service, seedCheck, reportCheckRun, realtimeJobs } = await setup();
    const previous = await seedCheck({ metadata: { headSha: PREVIOUS_HEAD_SHA } });
    await reportCheckRun(PREVIOUS_HEAD_SHA, previous.id);

    // Action
    await service.processEvent(push);

    // Assert
    expect(realtimeJobs()[0].payload.previousScan).toEqual({ ...PREVIOUS_SCAN, headSha: PREVIOUS_HEAD_SHA });
  });

  test.each<[string, Parameters<TBench["seedCheck"]>[0]]>([
    ["of another pull request", { metadata: { pullRequestNumber: 8 } }],
    ["that failed", { status: SecretScanningScanStatus.Failed }],
    ["that isn't of a pull request", { trigger: SecretScanningScanTrigger.Push }],
    ["that left commits out", { metadata: { isComplete: false } }],
    ["saved without the places it matched", { metadata: { fingerprints: undefined } }]
  ])("should scan the whole pull request after a check %s", async (_, check) => {
    // Setup
    const { service, seedCheck, reportCheckRun, realtimeJobs } = await setup();
    await reportCheckRun(PREVIOUS_HEAD_SHA, (await seedCheck(check)).id);

    // Action
    await service.processEvent(push);

    // Assert
    expect(realtimeJobs()).toHaveLength(1);
    expect(realtimeJobs()[0].payload.previousScan).toBeUndefined();
  });

  test("should scan the whole pull request after a check of another repository", async () => {
    // Setup
    const { service, seed, dataSource, seedCheck, reportCheckRun, realtimeJobs } = await setup();
    const { id: resourceId } = await seed.resource({ dataSourceId: dataSource.id });
    await reportCheckRun(PREVIOUS_HEAD_SHA, (await seedCheck({ resourceId })).id);

    // Action
    await service.processEvent(push);

    // Assert
    expect(realtimeJobs()[0].payload.previousScan).toBeUndefined();
  });

  test.each([
    ["names no scan of ours", "not-a-scan-id"],
    ["names a scan that is gone", randomUUID()]
  ])("should scan the whole pull request when the previous check %s", async (_, externalId) => {
    // Setup
    const { service, reportCheckRun, realtimeJobs } = await setup();
    await reportCheckRun(PREVIOUS_HEAD_SHA, externalId);

    // Action
    await service.processEvent(push);

    // Assert
    expect(realtimeJobs()).toHaveLength(1);
    expect(realtimeJobs()[0].payload.previousScan).toBeUndefined();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  test("should scan the whole pull request when the previous check can't be looked up", async () => {
    // Setup
    const { service, gitHubChecksClient, realtimeJobs } = await setup();
    gitHubChecksClient.failReadsWith = new Error("rate limited");

    // Action
    await service.processEvent(push);

    // Assert
    expect(realtimeJobs()).toHaveLength(1);
    expect(realtimeJobs()[0].payload.previousScan).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      gitHubChecksClient.failReadsWith,
      expect.stringContaining("could not find the previous check, scanning the whole pull request")
    );
  });
});

describe("GitHubChecksService re-running a check", () => {
  test("should check the scan's pull request again, building on that scan", async () => {
    // Setup
    const { service, seedCheck, gitHubChecksClient, realtimeJobs } = await setup();
    const previous = await seedCheck();

    // Action
    await service.processEvent(rerunEvent(previous.id));

    // Assert
    const [job] = realtimeJobs();
    expect(job.scanId).not.toBe(previous.id);
    expect(job.payload).toMatchObject({ pullRequest: PULL_REQUEST, previousScan: PREVIOUS_SCAN });
    expect(gitHubChecksClient.checkRuns).toMatchObject([{ headSha: PULL_REQUEST.headSha, externalId: job.scanId }]);
  });

  // Only finding the scan needs the primary. Building on it is an optimization, which a lagging replica just misses.
  test("should find a scan that just completed, before the replicas have it", async () => {
    // Setup
    const bench = await setup();
    const previous = await bench.seedCheck();
    lagReplicas(bench);

    // Action
    await bench.service.processEvent(rerunEvent(previous.id));

    // Assert
    expect(bench.realtimeJobs()).toHaveLength(1);
    expect(bench.realtimeJobs()[0].payload.previousScan).toBeUndefined();
  });

  test.each([
    ["has no external ID", null],
    ["names no scan of ours", "not-a-scan-id"],
    ["names a scan that is gone", randomUUID()]
  ])("should ignore a check run that %s", async (_, externalId) => {
    // Setup
    const { service, gitHubChecksClient, scans } = await setup();

    // Action
    await service.processEvent(rerunEvent(externalId));

    // Assert
    expect(gitHubChecksClient.checkRuns).toEqual([]);
    expect(scans()).toEqual([]);
  });

  test("should ignore a scan that isn't of a pull request", async () => {
    // Setup
    const { service, seedCheck, gitHubChecksClient } = await setup();
    const { id } = await seedCheck({ trigger: SecretScanningScanTrigger.Push });

    // Action
    await service.processEvent(rerunEvent(id));

    // Assert
    expect(gitHubChecksClient.checkRuns).toEqual([]);
  });

  test("should ignore a scan of another repository", async () => {
    // Setup
    const { service, seed, dataSource, seedCheck, gitHubChecksClient } = await setup();
    const { id: resourceId } = await seed.resource({ dataSourceId: dataSource.id });
    const { id } = await seedCheck({ resourceId });

    // Action
    await service.processEvent(rerunEvent(id));

    // Assert
    expect(gitHubChecksClient.checkRuns).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("the scan belongs to another resource"));
  });

  test("should re-run the newest check of a suite", async () => {
    // Setup
    const { service, seedCheck, reportCheckRun, gitHubChecksClient, realtimeJobs } = await setup();
    await reportCheckRun(PULL_REQUEST.headSha, (await seedCheck({ metadata: { pullRequestNumber: 6 } })).id);
    await reportCheckRun(PULL_REQUEST.headSha, (await seedCheck()).id);

    // Action
    await service.processEvent(rerunSuiteEvent(gitHubChecksClient.checkRuns[0].checkSuiteId));

    // Assert
    expect(realtimeJobs()).toHaveLength(1);
    expect(realtimeJobs()[0].payload.pullRequest).toEqual(PULL_REQUEST);
  });

  test("should ignore a suite with no check of ours", async () => {
    // Setup
    const { service, scans } = await setup();

    // Action
    await service.processEvent(rerunSuiteEvent(77));

    // Assert
    expect(scans()).toEqual([]);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("the suite has no pull request check"));
  });

  test("should only log when GitHub can't list a suite's checks", async () => {
    // Setup
    const { service, gitHubChecksClient, scans } = await setup();
    gitHubChecksClient.failReadsWith = new Error("rate limited");

    // Assert
    await expect(service.processEvent(rerunSuiteEvent(77))).resolves.toBeUndefined();
    expect(scans()).toEqual([]);
  });
});

describe("GitHubChecksService skipping a check's findings", () => {
  const { FalsePositive, Ignore, Resolved, Unresolved } = SecretScanningFindingStatus;

  // A failed check with one finding in each status, which is also found in another repository.
  const setupFailedCheck = async () => {
    const bench = await setup();
    const { seed, dataSource, resource, seedCheck } = bench;
    const other = await seed.resource({ dataSourceId: dataSource.id });
    const otherScan = await seed.scan({ resourceId: other.id });
    const pushScan = await seed.scan({ resourceId: resource.id });

    const open = await seed.locatedFinding(pushScan);
    await seed.location(otherScan, open.id);
    const resolved = await seed.locatedFinding(pushScan, { status: Resolved, resolvedAt: new Date() });
    const ignored = await seed.locatedFinding(pushScan, { status: Ignore, triageComment: "Test key" });
    const unlisted = await seed.locatedFinding(pushScan);
    const elsewhere = await seed.locatedFinding(otherScan);
    const check = await seedCheck({ metadata: { findingIds: [open.id, resolved.id, ignored.id, elsewhere.id] } });

    return { ...bench, other, check, open, resolved, ignored, unlisted, elsewhere };
  };

  test.each([
    [FalsePositive, "Marked as a false positive from GitHub by @octocat on pull request acme/api#7."],
    [Ignore, "Ignored from GitHub by @octocat on pull request acme/api#7."]
  ])("should mark the findings the check failed on as %s, and nothing else", async (action, triageComment) => {
    // Setup
    const { service, state, check, open, resolved, ignored, unlisted, elsewhere } = await setupFailedCheck();

    // Action
    await service.processEvent(skipEvent(check.id, { action }));

    // Assert
    const skipped = {
      status: action,
      triageComment,
      triagedAt: expect.any(Date) as Date,
      triagedByUserId: null,
      resolvedAt: null
    };
    expect(state.findings.get(open.id)).toMatchObject(skipped);
    expect(state.findings.get(resolved.id)).toMatchObject(skipped);
    expect(state.findings.get(ignored.id)).toEqual(ignored);
    expect(state.findings.get(unlisted.id)).toEqual(unlisted);
    expect(state.findings.get(elsewhere.id)).toEqual(elsewhere);
  });

  test("should audit each skipped finding with every repository it is in, then run the check again", async () => {
    // Setup
    const { service, auditLogRecorderService, project, resource, other, check, open, resolved, realtimeJobs } =
      await setupFailedCheck();

    // Action
    await service.processEvent(skipEvent(check.id));

    // Assert
    const events = new Map(
      auditLogRecorderService.recorded.map(({ input }) => [
        (input.event.metadata as { findingId: string }).findingId,
        input
      ])
    );
    const metadata = {
      findingRule: open.rule,
      resourceId: resource.id,
      resourceName: resource.name,
      status: FalsePositive,
      triageComment: "Marked as a false positive from GitHub by @octocat on pull request acme/api#7."
    };
    const recorded = { projectId: project.projectId, actor: { type: ActorType.PLATFORM, metadata: {} } };
    const inRepository = { id: resource.id, name: resource.name };
    expect(events.size).toBe(2);
    expect(events.get(open.id)).toEqual({
      ...recorded,
      event: {
        type: EventType.SECRET_SCANNING_FINDING_UPDATE,
        metadata: { ...metadata, findingId: open.id, resources: [inRepository, { id: other.id, name: other.name }] }
      }
    });
    expect(events.get(resolved.id)).toEqual({
      ...recorded,
      event: {
        type: EventType.SECRET_SCANNING_FINDING_UPDATE,
        metadata: { ...metadata, findingId: resolved.id, resources: [inRepository] }
      }
    });
    expect(realtimeJobs()).toHaveLength(1);
    expect(realtimeJobs()[0].payload).toMatchObject({ pullRequest: PULL_REQUEST, previousScan: PREVIOUS_SCAN });
  });

  test("should skip a finding since merged into another, by the ID the check saved", async () => {
    // Setup
    const { service, seed, state, seedCheck, resource } = await setup();
    const scan = await seed.scan({ resourceId: resource.id });
    const winner = await seed.locatedFinding(scan);
    const mergedId = randomUUID();
    await seed.location(scan, winner.id, { id: mergedId });
    const check = await seedCheck({ metadata: { findingIds: [mergedId] } });

    // Action
    await service.processEvent(skipEvent(check.id));

    // Assert
    expect(state.findings.get(winner.id)?.status).toBe(FalsePositive);
  });

  test("should skip right after the check completes, before the replicas have it", async () => {
    // Setup
    const bench = await setupFailedCheck();
    lagReplicas(bench);

    // Action
    await bench.service.processEvent(skipEvent(bench.check.id));

    // Assert
    expect(bench.state.findings.get(bench.open.id)?.status).toBe(FalsePositive);
    const audited = bench.auditLogRecorderService.recorded.map(
      ({ input }) => (input.event.metadata as { resources: unknown[] }).resources.length
    );
    expect(audited.sort()).toEqual([1, 2]);
  });

  test("should run the check again without an audit log when every finding was already skipped", async () => {
    // Setup
    const { service, check, auditLogRecorderService, realtimeJobs } = await setupFailedCheck();
    await service.processEvent(skipEvent(check.id));
    const auditCount = auditLogRecorderService.recorded.length;

    // Action
    await service.processEvent(skipEvent(check.id, { action: Ignore }));

    // Assert
    expect(auditLogRecorderService.recorded).toHaveLength(auditCount);
    expect(realtimeJobs()).toHaveLength(2);
  });

  test("should run the check again when it saved no findings", async () => {
    // Setup
    const { service, seedCheck, auditLogRecorderService, realtimeJobs } = await setup();
    const { id } = await seedCheck({ metadata: { findingIds: undefined } });

    // Action
    await service.processEvent(skipEvent(id));

    // Assert
    expect(auditLogRecorderService.recorded).toEqual([]);
    expect(realtimeJobs()).toHaveLength(1);
  });

  test.each<[string, Parameters<typeof skipEvent>[1]]>([
    ["an action it doesn't offer", { action: Resolved }],
    ["an event of another installation", { installationId: 43 }],
    ["an event of another repository", { repository: { id: 1002, full_name: "acme/web" } }]
  ])("should change and re-run nothing for %s", async (_, overrides) => {
    // Setup
    const { service, state, check, open, gitHubChecksClient } = await setupFailedCheck();

    // Action
    await service.processEvent(skipEvent(check.id, overrides));

    // Assert
    expect(state.findings.get(open.id)?.status).toBe(Unresolved);
    expect(gitHubChecksClient.checkRuns).toEqual([]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["has no external ID", null],
    ["names no scan of ours", "not-a-scan-id"],
    ["names a scan that is gone", randomUUID()]
  ])("should ignore a check run that %s", async (_, externalId) => {
    // Setup
    const { service, gitHubChecksClient } = await setup();

    // Action
    await service.processEvent(skipEvent(externalId));

    // Assert
    expect(gitHubChecksClient.checkRuns).toEqual([]);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("the pull request scan no longer exists"));
  });

  test("should skip nothing, audit nothing and throw for a retry when saving fails", async () => {
    // Setup
    const {
      buildService,
      transactionRunner,
      state,
      check,
      open,
      resolved,
      auditLogRecorderService,
      gitHubChecksClient
    } = await setupFailedCheck();
    const run = transactionRunner.run.bind(transactionRunner);
    transactionRunner.run = (work) =>
      run(async (context) => {
        await work(context);
        throw new Error("commit failed");
      });

    // Action
    const result = buildService(transactionRunner).processEvent(skipEvent(check.id));

    // Assert
    await expect(result).rejects.toThrow("commit failed");
    expect(state.findings.get(open.id)).toEqual(open);
    expect(state.findings.get(resolved.id)).toEqual(resolved);
    expect(auditLogRecorderService.recorded).toEqual([]);
    expect(gitHubChecksClient.checkRuns).toEqual([]);
  });
});

test("GitHubChecksService should only log an event it doesn't know", async () => {
  // Setup
  const { service } = await setup();
  const event = { ...rerunEvent(null), event: "merge-group" } as unknown as TQueueGitHubPullRequestEvent;

  // Assert
  await expect(service.processEvent(event)).resolves.toBeUndefined();
  expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("unhandled event [event=merge-group]"));
});
