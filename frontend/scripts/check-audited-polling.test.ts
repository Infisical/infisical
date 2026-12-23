import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  adviceFor,
  type Baseline,
  checkAuditedPolling,
  formatFinding
} from "./check-audited-polling";

const EMPTY: Baseline = { audited: {}, unresolved: {} };
const TODAY = "2030-01-15";
const roots: string[] = [];

afterEach(() => {
  roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));
});

const tsconfig = JSON.stringify({
  compilerOptions: {
    strict: true,
    module: "esnext",
    moduleResolution: "bundler",
    target: "es2022",
    lib: ["es2022", "dom"],
    types: [],
    noEmit: true,
    paths: { "@app/*": ["./src/*"] }
  },
  include: ["src/**/*"]
});

const reactQuery = `
declare module "@tanstack/react-query" {
  export type UseQueryOptions<T = unknown> = {
    queryKey: readonly unknown[];
    queryFn?: () => Promise<T>;
    enabled?: boolean;
    refetchInterval?: number | false | ((query: { state: { data?: T } }) => number | false);
  };
  export function useQuery<T>(options: UseQueryOptions<T>): { data?: T; refetch: () => Promise<unknown> };
  export function queryOptions<T>(options: UseQueryOptions<T>): UseQueryOptions<T>;
}
declare module "axios" {
  type Client = { get<T>(url: string, config?: object): Promise<{ data: T }>; post<T>(url: string, body?: object): Promise<{ data: T }> };
  const axios: { create(config: object): Client };
  export default axios;
}
`;

const routes = `
import { registerJobs, registerSyncs } from "./routers";
enum Destination { GitHub = "github", Vault = "vault" }
const SYNC_ROUTERS: Record<string, (server: any) => Promise<void>> = {
  [Destination.GitHub]: async (server) => registerSyncs({ server, destination: Destination.GitHub }),
  [Destination.Vault]: async (server) => registerSyncs({ server, destination: Destination.Vault })
};
export const registerApiRoutes = async (server: any) => {
  await server.register(
    async (v1: any) => {
      await v1.register(registerJobs, { prefix: "/jobs" });
      await v1.register(
        async (syncs: any) => {
          for await (const [destination, router] of Object.entries(SYNC_ROUTERS))
            await router(withRoutePrefix(syncs, \`/\${destination}\`));
        },
        { prefix: "/syncs" }
      );
    },
    { prefix: "/api/v1" }
  );
};
`;

const routers = `
enum EventType { GET_JOB = "get-job", GET_JOBS = "get-jobs", GET_SYNC = "get-sync" }
const recordJobRead = (server: any, type: EventType) =>
  server.services.auditLog.createAuditLog({ event: { type, metadata: {} } });
export const registerJobs = async (server: any) => {
  server.route({ method: "GET", url: "/", handler: async () => {
    await recordJobRead(server, EventType.GET_JOBS);
    return [];
  } });
  server.route({ method: "GET", url: "/:jobId", handler: async (req: any) => {
    await auditLogRecorderService.record(req.actor, { event: { type: EventType.GET_JOB } });
    return {};
  } });
  server.route({ method: "GET", url: "/:jobId/state", handler: async () => ({ running: false }) });
  server.route({ method: "DELETE", url: "/:jobId/state", handler: async () => {
    await recordJobRead(server, EventType.GET_JOB);
  } });
};
export const registerSyncs = ({ server, destination }: { server: any; destination: string }) => {
  server.route({ method: "GET", url: "/:syncId", handler: async () => {
    await server.services.auditLog.createAuditLog({ event: { type: EventType.GET_SYNC, metadata: { destination } } });
  } });
};
`;

const HEAD = `import { queryOptions, useQuery, type UseQueryOptions } from "@tanstack/react-query";
import { apiRequest } from "@app/request";
`;

const check = (
  frontend: Record<string, string>,
  { baseline = EMPTY, today = TODAY }: { baseline?: Baseline; today?: string } = {}
) => {
  const repoRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "audited-polling-")));
  roots.push(repoRoot);
  const files: Record<string, string> = {
    "backend/tsconfig.json": tsconfig,
    "backend/src/server/routes/api-routes.ts": routes,
    "backend/src/server/routes/routers.ts": routers,
    "frontend/tsconfig.app.json": tsconfig,
    "frontend/src/modules.d.ts": reactQuery,
    "frontend/src/request.ts": `import axios from "axios";\nexport const apiRequest = axios.create({});`,
    ...Object.fromEntries(
      Object.entries(frontend).map(([file, text]) => [`frontend/src/${file}`, HEAD + text])
    )
  };
  Object.entries(files).forEach(([file, text]) => {
    mkdirSync(path.dirname(path.join(repoRoot, file)), { recursive: true });
    writeFileSync(path.join(repoRoot, file), text);
  });
  return checkAuditedPolling({ repoRoot, baseline, today });
};

const cases = ({ added }: ReturnType<typeof check>) =>
  added.map((finding) => [
    finding.query,
    finding.detail,
    ...(finding.kind === "audited" ? finding.events : ["unresolved"])
  ]);

const pollingJob = `
export const useJob = (jobId: string) =>
  useQuery({
    queryKey: ["job", jobId],
    queryFn: async () => (await apiRequest.get(\`/api/v1/jobs/\${jobId}\`)).data,
    refetchInterval: (query) => (query.state.data ? 5000 : false)
  });
`;

describe("audited polling check", { timeout: 30_000 }, () => {
  it("reports a query that sets its own interval on an audited route", () => {
    const report = check({ "job.ts": pollingJob });
    expect(cases(report)).toEqual([["useJob", "polls GET /api/v1/jobs/:jobId", "GET_JOB"]]);
    expect(formatFinding(report.added[0])).toContain(
      "src/job.ts:8  useJob polls GET /api/v1/jobs/:jobId, which records GET_JOB on every read (backend/src/server/routes/routers.ts:"
    );
    expect(adviceFor(report.added, false)).not.toContain("useWatchPkiDiscoveryScans");
    expect(adviceFor(report.added, true)).toContain("useWatchPkiDiscoveryScans");
  });

  it("reports a hook that takes its interval from the caller, and the page that sets one", () => {
    const report = check({
      "jobs.ts": `
const JOBS_URL = "/api/v1/jobs";
const fetchJobs = async () => (await apiRequest.get(JOBS_URL, { params: { limit: 5 } })).data;
export const useJobs = (options?: { refetchInterval?: number | false }) =>
  useQuery({ queryKey: ["jobs"], queryFn: fetchJobs, refetchInterval: options?.refetchInterval });
export const useJobsOnce = () => useQuery({ queryKey: ["jobs"], queryFn: fetchJobs });
export const useJobsSpread = (options?: Omit<UseQueryOptions<unknown>, "queryKey" | "queryFn">) =>
  useQuery({ queryKey: ["jobs"], queryFn: fetchJobs, ...options });
export const useJobsEnabled = (options?: { enabled?: boolean }) =>
  useQuery({ queryKey: ["jobs"], queryFn: fetchJobs, ...options });
`,
      "page.ts": `
import { useJobs, useJobsSpread } from "./jobs";
export const Page = (scanning: boolean) => {
  useJobs({ refetchInterval: scanning ? 3000 : false });
  useJobs({ refetchInterval: false });
  useJobsSpread({ enabled: scanning });
};
`
    });
    expect(cases(report)).toEqual([
      ["useJobs", "accepts GET /api/v1/jobs", "GET_JOBS"],
      ["useJobsSpread", "accepts GET /api/v1/jobs", "GET_JOBS"],
      ["Page > useJobs", "polls GET /api/v1/jobs", "GET_JOBS"]
    ]);
  });

  it("follows a page through an adapter contract to the live hook", () => {
    const report = check({
      "jobs.ts": `
export const useJobs = (options?: { refetchInterval?: number }) =>
  useQuery({ queryKey: ["jobs"], queryFn: () => apiRequest.get("/api/v1/jobs"), ...options });
`,
      "data/jobs/contract.ts": `
export type JobsAdapter = { useAllJobs: (options?: { refetchInterval?: number }) => unknown };
`,
      "data/jobs/live.ts": `
import { useJobs } from "../../jobs";
import type { JobsAdapter } from "./contract";
export const jobsLive: JobsAdapter = { useAllJobs: (options) => useJobs(options) };
`,
      "page.ts": `
import type { JobsAdapter } from "./data/jobs/contract";
export const Page = (adapter: JobsAdapter) => adapter.useAllJobs({ refetchInterval: 30_000 });
`
    });
    expect(cases(report)).toContainEqual([
      "Page > useAllJobs",
      "polls GET /api/v1/jobs",
      "GET_JOBS"
    ]);
  });

  it("follows a spread key factory to its URL without blaming the factory", () => {
    const report = check({
      "keys.ts": `
export const jobKeys = {
  detail: (jobId: string) =>
    queryOptions({ queryKey: ["job", jobId], queryFn: () => apiRequest.get(\`/api/v1/jobs/\${jobId}\`) })
};
`,
      "page.ts": `
import { jobKeys } from "./keys";
export const usePolledJob = (id: string) => useQuery({ ...jobKeys.detail(id), refetchInterval: 1000 });
export const useJobOnce = (id: string) => useQuery({ ...jobKeys.detail(id), enabled: true });
export const useStopped = (id: string) =>
  useQuery({ ...jobKeys.detail(id), refetchInterval: 1000, ...{ refetchInterval: false as const } });
`
    });
    expect(cases(report)).toEqual([["usePolledJob", "polls GET /api/v1/jobs/:jobId", "GET_JOB"]]);
  });

  it("matches a route that a factory registers once per type", () => {
    const report = check({
      "sync.ts": `
enum Destination { GitHub = "github", Vault = "vault" }
export const useSync = (destination: Destination, syncId: string) =>
  useQuery({
    queryKey: [destination, syncId],
    queryFn: () => apiRequest.get(\`/api/v1/syncs/\${destination}/\${syncId}\`),
    refetchInterval: 2000
  });
`
    });
    expect(cases(report)).toEqual([
      ["useSync", "polls GET /api/v1/syncs/:destination/:syncId", "GET_SYNC"]
    ]);
  });

  it("passes a polled route that records nothing", () => {
    const report = check({
      "state.ts": `
export const useJobState = (jobId: string) =>
  useQuery({
    queryKey: ["state", jobId],
    queryFn: () => apiRequest.get(\`/api/v1/jobs/\${jobId}/state?\${new URLSearchParams({ a: "1" }).toString()}\`),
    refetchInterval: 5000
  });
`
    });
    expect(report).toEqual({ added: [], brokenExceptions: [], stale: [], current: EMPTY });
  });

  it("reports a timer that refetches an audited query", () => {
    const report = check({
      "timer.ts": `
const useJob = (jobId: string) =>
  useQuery({ queryKey: [jobId], queryFn: () => apiRequest.get(\`/api/v1/jobs/\${jobId}\`) });
export const Page = (jobId: string) => {
  const { refetch } = useJob(jobId);
  setInterval(() => refetch(), 5000);
};
`
    });
    expect(cases(report)).toEqual([["Page", "timer GET /api/v1/jobs/:jobId", "GET_JOB"]]);
  });

  it("reports a URL it cannot resolve until the baseline holds it", () => {
    const files = {
      "unknown.ts": `
export const useAnything = (fetcher: () => Promise<unknown>) =>
  useQuery({ queryKey: ["x"], queryFn: () => fetcher(), refetchInterval: 1000 });
export const useMissing = () =>
  useQuery({ queryKey: ["y"], queryFn: () => apiRequest.get("/api/v1/gone"), refetchInterval: 1000 });
`
    };
    const report = check(files);
    expect(cases(report)).toEqual([
      ["useAnything", "calls fetcher(), which its caller supplies", "unresolved"],
      ["useMissing", "no backend route was found for GET /api/v1/gone", "unresolved"]
    ]);
    expect(check(files, { baseline: report.current }).added).toEqual([]);
  });

  it("accepts a dated, approved exception and fails it once it expires", () => {
    const files = {
      "job.ts": pollingJob.replace(
        "    refetchInterval",
        `    // audited-polling-ignore -- stops after one minute
    // (expires 2030-02-01, approved by Jane Doe)
    refetchInterval`
      )
    };
    expect(check(files)).toMatchObject({ added: [], brokenExceptions: [], stale: [] });

    const expired = check(files, { today: "2030-02-02" });
    expect(expired.brokenExceptions).toEqual([
      expect.stringContaining("src/job.ts:8  this audited-polling-ignore expired on 2030-02-01")
    ]);
  });

  it("fails an exception with no approver", () => {
    const report = check({
      "job.ts": pollingJob.replace(
        "    refetchInterval",
        "    // audited-polling-ignore -- it is fine (expires 2030-02-01)\n    refetchInterval"
      )
    });
    expect(report.brokenExceptions).toEqual([expect.stringContaining("an approver")]);
  });

  it("keeps known cases quiet, lists stale ones and fails a new event on a known case", () => {
    const { current } = check({ "job.ts": pollingJob });
    const stale: Baseline = {
      audited: {
        ...current.audited,
        "src/old.ts#useOld": { "polls GET /api/v1/old": ["GET_OLD"] }
      },
      unresolved: {}
    };
    expect(check({ "job.ts": pollingJob }, { baseline: stale })).toMatchObject({
      added: [],
      stale: ["src/old.ts#useOld: polls GET /api/v1/old (GET_OLD)"]
    });

    const otherEvent: Baseline = {
      audited: { "src/job.ts#useJob": { "polls GET /api/v1/jobs/:jobId": ["GET_OTHER"] } },
      unresolved: {}
    };
    expect(cases(check({ "job.ts": pollingJob }, { baseline: otherEvent }))).toHaveLength(1);
  });
});
