import { execFile } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const scriptsDir = import.meta.dirname;
const roots: string[] = [];

afterAll(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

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

const libraries = `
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

const services = `
import type { TLegacyService } from "../services/legacy";
declare module "fastify" {
  interface FastifyServices { legacy: TLegacyService }
}
`;

// The check refuses to run unless it finds an audit event on the first three and a page polling the others.
const alwaysFound = `
export const registerKnown = async (server: any) => {
  const handler = async () => {
    await server.services.auditLog.createAuditLog({ event: { type: "read" } });
  };
  server.route({ method: "GET", url: "/v1/app-connections", handler });
  server.route({ method: "GET", url: "/v1/cert-manager/signers", handler });
  server.route({ method: "GET", url: "/v4/secrets", handler });
  server.route({ method: "GET", url: "/v1/notifications/user", handler: async () => [] });
  server.route({ method: "GET", url: "/v1/gateway-pools", handler: async () => [] });
};
`;

const apiRoutes = `
import { registerKnown } from "./known";
import { registerJobs, registerSyncs } from "./routers";
enum Destination { GitHub = "github", Vault = "vault" }
const SYNC_ROUTERS: Record<string, (server: any) => Promise<void>> = {
  [Destination.GitHub]: async (server) => registerSyncs({ server, destination: Destination.GitHub }),
  [Destination.Vault]: async (server) => registerSyncs({ server, destination: Destination.Vault })
};
export const registerApiRoutes = async (server: any, { domains }: { domains: any }) => {
  await server.register(registerKnown, { prefix: "/api" });
  await server.register(
    async (v1: any) => {
      await v1.register(registerJobs, { prefix: "/jobs", reportsService: domains.reportsService });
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

const ROUTERS = "backend/src/server/routes/routers.ts";
const routers = (inJobs = "", atEnd = "") => `
import type { TReportsService } from "../../services/reports";
enum EventType { GET_JOB = "get-job", GET_JOBS = "get-jobs", GET_SYNC = "get-sync" }
const recordJobRead = (server: any, type: EventType) =>
  server.services.auditLog.createAuditLog({ event: { type, metadata: {} } });
export const registerJobs = async (
  server: any,
  { reportsService }: { reportsService: TReportsService }
) => {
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
  ${inJobs}
};
export const registerSyncs = ({ server, destination }: { server: any; destination: string }) => {
  server.route({ method: "GET", url: "/:syncId", handler: async () => {
    await server.services.auditLog.createAuditLog({ event: { type: EventType.GET_SYNC, metadata: { destination } } });
  } });
};
${atEnd}
`;

const HEAD = `import { queryOptions, useQuery, type UseQueryOptions } from "@tanstack/react-query";
import { apiRequest } from "@app/request";
`;

const alwaysPolled = `${HEAD}
const poll = (url: string) => ({ queryKey: [url], queryFn: () => apiRequest.get(url), refetchInterval: 1000 });
export const useNotifications = () => useQuery(poll("/api/v1/notifications/user"));
export const usePools = () => useQuery(poll("/api/v1/gateway-pools"));
`;

/** A small repository that holds the real scripts and an empty baseline. */
const createProject = (files: Record<string, string>) => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "audited-polling-")));
  roots.push(root);
  const write = (added: Record<string, string>) =>
    Object.entries(added).forEach(([file, text]) => {
      const target = path.join(root, file);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, text);
    });
  /** Frontend files, with the imports that every hook needs. */
  const writeSource = (added: Record<string, string>) =>
    write(
      Object.fromEntries(
        Object.entries(added).map(([file, text]) => [`frontend/src/${file}`, HEAD + text])
      )
    );
  const run = (...args: string[]) =>
    new Promise<{ code: number; output: string; found: string[] }>((resolve) => {
      execFile(
        process.execPath,
        ["--no-deprecation", "--import", "tsx", "scripts/check-audited-polling.ts", ...args],
        { cwd: path.join(root, "frontend") },
        (error, stdout, stderr) => {
          const output = stdout + stderr;
          const lines = output.matchAll(/^\S+:\d+ {2}(.*?)(?: on every read.*)?$/gm);
          resolve({
            code: error ? Number(error.code) : 0,
            output,
            found: [...lines].map(([, text]) => text)
          });
        }
      );
    });
  const baselineFile = path.join(root, "frontend/scripts/check-audited-polling-baseline.json");
  write({
    "backend/tsconfig.json": tsconfig,
    "backend/src/@types/fastify.d.ts": services,
    "backend/src/services/legacy.ts":
      "export type TLegacyService = { count: () => Promise<number> };",
    "backend/src/services/reports.ts":
      "export type TReportsService = { list: () => Promise<string[]> };",
    "backend/src/server/routes/api-routes.ts": apiRoutes,
    "backend/src/server/routes/known.ts": alwaysFound,
    [ROUTERS]: routers(),
    "frontend/package.json": `{ "type": "module" }`,
    "frontend/tsconfig.app.json": tsconfig,
    "frontend/src/known.ts": alwaysPolled,
    "frontend/src/libraries.d.ts": libraries,
    "frontend/src/request.ts": `import axios from "axios";\nexport const apiRequest = axios.create({});`,
    "frontend/scripts/check-audited-polling-baseline.json": "[]"
  });
  readdirSync(scriptsDir)
    .filter((file) => /^check-audited-polling[\w-]*\.ts$/.test(file))
    .forEach((file) =>
      copyFileSync(path.join(scriptsDir, file), path.join(root, "frontend/scripts", file))
    );
  // A junction, because Windows needs elevated rights for any other link. Other systems ignore the type.
  symlinkSync(
    realpathSync(path.join(scriptsDir, "../node_modules")),
    path.join(root, "frontend/node_modules"),
    "junction"
  );
  writeSource(files);
  return {
    root,
    write,
    writeSource,
    run,
    baselineFile,
    readBaseline: () => JSON.parse(readFileSync(baselineFile, "utf8")) as string[],
    /** Accepts everything found so far as known. */
    record: async () => {
      rmSync(baselineFile);
      await run("--update");
    }
  };
};

const pollingJob = `
export const useJob = (jobId: string) =>
  useQuery({
    queryKey: ["job", jobId],
    queryFn: async () => (await apiRequest.get(\`/api/v1/jobs/\${jobId}\`)).data,
    refetchInterval: (query) => (query.state.data ? 5000 : false)
  });
`;

const pollingUrl = (url: string) => `
export const usePolled = () =>
  useQuery({ queryKey: ["polled"], queryFn: () => apiRequest.get("${url}"), refetchInterval: 1000 });
`;

const jobHooks = `
const JOBS_URL = "/api/v1/jobs";
const fetchJobs = async () => (await apiRequest.get(JOBS_URL, { params: { limit: 5 } })).data;
export const useJobs = (options?: { refetchInterval?: number | false }) =>
  useQuery({ queryKey: ["jobs"], queryFn: fetchJobs, refetchInterval: options?.refetchInterval });
export const useJobsSpread = (options?: Omit<UseQueryOptions<unknown>, "queryKey" | "queryFn">) =>
  useQuery({ queryKey: ["jobs"], queryFn: fetchJobs, ...options });
`;

const pollingPage = (name: string) => `
import { useJobs } from "./jobs";
export const ${name} = () => useJobs({ refetchInterval: 1000 });
`;

const intervalHooks = `
import { useEffect, useRef } from "react";
export const useInterval = (callback: () => void, ms: number) => {
  useEffect(() => {
    const timer = setInterval(callback, ms);
    return () => clearInterval(timer);
  }, [callback, ms]);
};
export const useSavedInterval = (callback: () => void, ms: number) => {
  const saved = useRef(callback);
  useEffect(() => { saved.current = callback; });
  useEffect(() => {
    const timer = setInterval(() => saved.current(), ms);
    return () => clearInterval(timer);
  }, [ms]);
};
`;

const UNREADABLE = "can repeat a read, but this check cannot tell whether it is audited";

describe.concurrent("audited polling check", { timeout: 60_000 }, () => {
  it("reports a query that sets its own interval on an audited route", async () => {
    const { code, output } = await createProject({ "job.ts": pollingJob }).run();
    expect(code).toBe(1);
    expect(output).toMatch(
      /^frontend\/src\/job\.ts:8 {2}useJob polls GET \/api\/v1\/jobs\/:id, which records GET_JOB on every read \(backend\/src\/server\/routes\/routers\.ts:\d+\)\.$/m
    );
    expect(output).toContain("frontend/AGENTS.md");
  });

  it("passes a polled route that records nothing", async () => {
    const { code, output } = await createProject({
      "state.ts": `
export const useJobState = (jobId: string) =>
  useQuery({
    queryKey: ["state", jobId],
    queryFn: () => apiRequest.get(\`/api/v1/jobs/\${jobId}/state?\${new URLSearchParams({ a: "1" }).toString()}\`),
    refetchInterval: 5000
  });
`
    }).run();
    expect(code, output).toBe(0);
  });

  it("reports the page that passes a hook its interval, not the hook that allows one", async () => {
    const { found } = await createProject({
      "jobs.ts": `${jobHooks}
export const useJobsEvery = (interval: number) =>
  useQuery({ queryKey: ["jobs"], queryFn: fetchJobs, refetchInterval: interval });
`,
      "page.ts": `
import { useJobs, useJobsEvery, useJobsSpread } from "./jobs";
export const Page = (scanning: boolean) => {
  useJobs({ refetchInterval: scanning ? 3000 : false });
  useJobsSpread({ enabled: true, ...(scanning && { refetchInterval: 3000 }) });
  useJobsEvery(3000);
};
export const Idle = (scanning: boolean) => {
  useJobs();
  useJobs({ refetchInterval: false });
  useJobsSpread({ enabled: scanning });
};
`
    }).run();
    expect(found).toEqual([
      "Page > useJobs polls GET /api/v1/jobs, which records GET_JOBS",
      "Page > useJobsSpread polls GET /api/v1/jobs, which records GET_JOBS",
      "Page > useJobsEvery polls GET /api/v1/jobs, which records GET_JOBS"
    ]);
  });

  it("reports a page that passes an interval through an adapter", async () => {
    const { found } = await createProject({
      "jobs.ts": jobHooks,
      "data/jobs/contract.ts": `
type Polling = { refetchInterval?: number };
export type JobsAdapter = {
  useAllJobs: (options?: Polling) => unknown;
  useSameJobs: (options?: Polling) => unknown;
};
`,
      "data/jobs/live.ts": `
import { useJobs, useJobsSpread } from "../../jobs";
import type { JobsAdapter } from "./contract";
export const jobsLive: JobsAdapter = {
  useAllJobs: (options) => useJobs({ refetchInterval: options?.refetchInterval }),
  useSameJobs: useJobsSpread
};
`,
      "page.ts": `
import type { JobsAdapter } from "./data/jobs/contract";
export const Page = (adapter: JobsAdapter) => {
  adapter.useAllJobs({ refetchInterval: 30_000 });
  adapter.useSameJobs({ refetchInterval: 30_000 });
};
export const Idle = (adapter: JobsAdapter) => adapter.useAllJobs();
`
    }).run();
    expect(found).toEqual([
      "Page > useAllJobs polls GET /api/v1/jobs, which records GET_JOBS",
      "Page > useSameJobs polls GET /api/v1/jobs, which records GET_JOBS"
    ]);
  });

  it("reports a page that passes its interval as a variable", async () => {
    const { found } = await createProject({
      "jobs.ts": jobHooks,
      "polling.ts": "export const SLOW_POLL = { refetchInterval: 30_000 };",
      "page.ts": `
import { useJobs } from "./jobs";
import { SLOW_POLL } from "./polling";
export const Shared = () => useJobs(SLOW_POLL);
export const Local = (scanning: boolean) => {
  const options = { refetchInterval: scanning ? 3000 : false } as const;
  return useJobs(options);
};
`
    }).run();
    expect(found).toEqual([
      "Shared > useJobs polls GET /api/v1/jobs, which records GET_JOBS",
      "Local > useJobs polls GET /api/v1/jobs, which records GET_JOBS"
    ]);
  });

  it("reports an interval it cannot follow to a query", async () => {
    const { found } = await createProject({
      "jobs.ts": jobHooks,
      "page.tsx": `
import { useJobs } from "./jobs";
type Options = { refetchInterval?: number };
declare const readOptions: () => Options;
export const Hidden = ({ useAny }: { useAny: (options: Options) => unknown }) =>
  useAny({ refetchInterval: 1000 });
export const Tab = ({ every }: { every: number }) => useJobs({ refetchInterval: every });
export const registry = { slow: { refetchInterval: 1000 } };
export const Computed = () => useJobs(readOptions());
`
    }).run();
    expect(found).toEqual([
      `Hidden > useAny ${UNREADABLE}: the query of the hook it gives an interval was not found.`,
      "Tab > useJobs may poll GET /api/v1/jobs, which records GET_JOBS",
      "Computed > useJobs polls GET /api/v1/jobs, which records GET_JOBS",
      `registry.slow.refetchInterval ${UNREADABLE}: the query that uses its interval was not found.`
    ]);
  });

  it("follows a spread key factory to its URL without blaming the factory", async () => {
    const { found } = await createProject({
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
    }).run();
    expect(found).toEqual(["usePolledJob polls GET /api/v1/jobs/:id, which records GET_JOB"]);
  });

  it("matches a route that a factory registers once per type", async () => {
    const { found } = await createProject({
      "sync.ts": `
enum Destination { GitHub = "github", Vault = "vault" }
export const useSync = (destination: Destination, syncId: string) =>
  useQuery({
    queryKey: [destination, syncId],
    queryFn: () => apiRequest.get(\`/api/v1/syncs/\${destination}/\${syncId}\`),
    refetchInterval: 2000
  });
`
    }).run();
    expect(found).toEqual(["useSync polls GET /api/v1/syncs/*/:id, which records GET_SYNC"]);
  });

  it("reports a timer that refetches an audited query", async () => {
    const { found } = await createProject({
      "timer.ts": `
const useJob = (jobId: string) =>
  useQuery({ queryKey: [jobId], queryFn: () => apiRequest.get(\`/api/v1/jobs/\${jobId}\`) });
export const Page = (jobId: string) => {
  const { refetch } = useJob(jobId);
  setInterval(() => refetch(), 5000);
};
`
    }).run();
    expect(found).toEqual(["Page repeats on a timer GET /api/v1/jobs/:id, which records GET_JOB"]);
  });

  it("reports a URL it cannot resolve until the baseline holds it", async () => {
    const project = createProject({
      "unknown.ts": `
export const useAnything = (fetcher: () => Promise<unknown>) =>
  useQuery({ queryKey: ["x"], queryFn: () => fetcher(), refetchInterval: 1000 });
${pollingUrl("/api/v1/gone")}`
    });
    expect(await project.run()).toMatchObject({
      code: 1,
      found: [
        `useAnything ${UNREADABLE}: its queryFn calls a function its caller supplies.`,
        `usePolled ${UNREADABLE}: no backend route was found for GET /api/v1/gone.`
      ]
    });
    await project.record();
    expect((await project.run()).code).toBe(0);
  });

  it("treats a case that moved, or whose names, route or event changed, as the same one", async () => {
    const project = createProject({
      "job.ts": pollingJob,
      "jobs.ts": jobHooks,
      "component.ts": pollingPage("Component"),
      "file.ts": pollingPage("MovedFile"),
      "timer.ts": "export const Timer = (load: () => void) => setInterval(load, 1000);"
    });
    await project.record();
    project.writeSource({
      "job.ts": pollingJob.replaceAll("jobId", "id").replace("}`", "}/details`"),
      "component.ts": pollingPage("RenamedComponent"),
      "timer.ts": "export const RenamedTimer = (load: () => void) => setInterval(load, 1000);"
    });
    project.write({
      [ROUTERS]: routers()
        .replace('url: "/:jobId",', 'url: "/:anyJobId/details",')
        .replace(/\bGET_JOB\b/g, "READ_JOB")
    });
    renameSync(
      path.join(project.root, "frontend/src/file.ts"),
      path.join(project.root, "frontend/src/moved.ts")
    );
    const { code, output } = await project.run();
    expect(code, output).toBe(0);
    expect(output).toContain("run npm run lint:audited-polling -- --update");

    expect((await project.run("--update")).code).toBe(0);
    expect(project.readBaseline()).toEqual([
      "frontend/src/component.ts#RenamedComponent > useJobs: polls GET /api/v1/jobs (GET_JOBS)",
      "frontend/src/job.ts#useJob: polls GET /api/v1/jobs/:id/details (READ_JOB)",
      "frontend/src/moved.ts#MovedFile > useJobs: polls GET /api/v1/jobs (GET_JOBS)",
      "frontend/src/timer.ts#RenamedTimer: its timer runs a function that was not found"
    ]);
    expect((await project.run()).output).not.toContain("moved or changed");
  });

  it("doesn't let a fixed case cover a new one in another place", async () => {
    const timer = (name: string) =>
      `export const ${name} = (load: () => void) => setInterval(load, 1000);`;
    const project = createProject({
      "jobs.ts": jobHooks,
      "old-page.ts": pollingPage("OldPage"),
      "old-timer.ts": timer("OldTimer")
    });
    await project.record();
    project.writeSource({
      "old-page.ts": "",
      "old-timer.ts": "",
      "new-page.ts": pollingPage("NewPage"),
      "new-timer.ts": timer("NewTimer")
    });
    const found = [
      "NewPage > useJobs polls GET /api/v1/jobs, which records GET_JOBS",
      `NewTimer ${UNREADABLE}: its timer runs a function that was not found.`
    ];
    expect(await project.run()).toMatchObject({ code: 1, found });
    expect(await project.run("--update")).toMatchObject({ code: 1, found });
    expect(project.readBaseline()).toEqual([]);
  });

  it("counts a second identical poll in the same place", async () => {
    const page = (calls: string) => `
import { useJobs } from "./jobs";
export const Page = () => {
  ${calls}
};
`;
    const poll = "useJobs({ refetchInterval: 1000 });";
    const loop = "for (const router of loadRouters()) await server.register(router);";
    const project = createProject({ "jobs.ts": jobHooks, "page.ts": page(poll) });
    project.write({ [ROUTERS]: routers(loop) });
    await project.record();
    expect((await project.run()).code).toBe(0);
    project.writeSource({ "page.ts": page(`${poll}\n  ${poll}`) });
    project.write({ [ROUTERS]: routers(`${loop}\n  ${loop}`) });
    const { code, output } = await project.run();
    expect(code).toBe(1);
    expect(output).toContain("2 new case(s)");
  });

  it("fails a case that is gone until the baseline is updated", async () => {
    const project = createProject({ "job.ts": pollingJob });
    await project.record();
    project.writeSource({ "job.ts": "" });
    const { code, output } = await project.run();
    expect(code).toBe(1);
    expect(output).toContain(
      "are gone. To remove them, run npm run lint:audited-polling -- --update"
    );
    expect((await project.run("--update")).code).toBe(0);
    expect((await project.run()).code).toBe(0);
  });

  it.each([
    ["a missing baseline", (file: string) => rmSync(file), "is missing. Restore it from main"],
    [
      "merge conflict markers",
      (file: string) => writeFileSync(file, "[\n<<<<<<< HEAD\n=======\n>>>>>>> main\n]"),
      "merge conflict. Keep the version from main"
    ]
  ])("explains %s without blaming TypeScript", async (_, breakBaseline, message) => {
    const project = createProject({});
    breakBaseline(project.baselineFile);
    const { code, output } = await project.run();
    expect(code).toBe(1);
    expect(output).toContain(message);
    expect(output).toContain("run npm run lint:audited-polling -- --update");
    expect(output).not.toContain("TypeScript");
  });

  it.each([
    [
      "a helper",
      "const reload = useCallback(async () => { await refetch(); }, []);\n  setInterval(() => { reload(); }, 5000);"
    ],
    [
      "useEffectEvent",
      "const tick = useEffectEvent(() => { refetch(); });\n  setInterval(() => tick(), 5000);"
    ],
    ["an interval hook", "useInterval(() => { refetch(); }, 5000);"],
    ["an interval hook given refetch itself", "useInterval(refetch, 5000);"],
    ["an interval hook with a saved ref", "useSavedInterval(() => refetch(), 5000);"]
  ])("follows a timer that refetches through %s", async (_, code) => {
    const { found } = await createProject({
      "interval.ts": intervalHooks,
      "page.ts": `
import { useCallback, useEffectEvent } from "react";
import { useInterval, useSavedInterval } from "./interval";
const useJob = (jobId: string) =>
  useQuery({ queryKey: [jobId], queryFn: () => apiRequest.get(\`/api/v1/jobs/\${jobId}\`) });
export const Page = (jobId: string) => {
  const { refetch } = useJob(jobId);
  ${code}
};
`
    }).run();
    expect(found).toContainEqual(
      expect.stringMatching(
        /^Page.* repeats on a timer GET \/api\/v1\/jobs\/:id, which records GET_JOB$/
      )
    );
  });

  it("reports a timer that refreshes queries by key or runs a function it cannot find", async () => {
    const { found } = await createProject({
      "interval.ts": intervalHooks,
      "page.ts": `
import { useInterval, useSavedInterval } from "./interval";
const refreshAll = (client: any) => client.invalidateQueries({ queryKey: ["jobs"] });
export const ByKey = (client: any) => setInterval(() => refreshAll(client), 5000);
export const Given = ({ loadRuns }: { loadRuns: () => void }) => useInterval(loadRuns, 5000);
export const Clock = () => useSavedInterval(() => console.log(Date.now()), 1000);
`
    }).run();
    expect(found).toEqual([
      `ByKey ${UNREADABLE}: its timer refreshes queries by key.`,
      `Given > useInterval ${UNREADABLE}: its timer runs a function that was not found.`
    ]);
  });

  it("lets a countdown call back once it is done", async () => {
    const { code, output } = await createProject({
      "countdown.tsx": `
import { useEffect, useState } from "react";
export const Countdown = ({ onExpire }: { onExpire: () => void }) => {
  const [left, setLeft] = useState(10);
  useEffect(() => {
    const timer = setInterval(() => { setLeft((x) => x - 1); if (left <= 0) onExpire(); }, 1000);
    return () => clearInterval(timer);
  }, [left]);
  return null;
};
const useCountdown = (onDone: () => void) => {
  useEffect(() => {
    let left = 10;
    const timer = setInterval(() => {
      left -= 1;
      if (left <= 0) { clearInterval(timer); onDone(); }
    }, 1000);
    return () => clearInterval(timer);
  }, [onDone]);
};
export const Page = (jobId: string) => {
  const { refetch } = useQuery({ queryKey: [jobId], queryFn: () => apiRequest.get(\`/api/v1/jobs/\${jobId}\`) });
  useCountdown(() => { refetch(); });
};
`
    }).run();
    expect(code, output).toBe(0);
  });

  it("reports a refetch it cannot find, even in a timer that does more", async () => {
    const { found } = await createProject({
      "page.tsx": `
import { useState } from "react";
export const Page = ({ refetch }: { refetch: () => void }) => {
  const [, setNow] = useState(0);
  setInterval(() => { setNow(Date.now()); refetch(); }, 1000);
};
`
    }).run();
    expect(found).toEqual([`Page ${UNREADABLE}: its timer runs a function that was not found.`]);
  });

  it("reports a request it cannot see beside one it can", async () => {
    const { found } = await createProject({
      "extra.ts": `
export const useJobState = (jobIds: string[], extra: () => Promise<unknown>) =>
  useQuery({
    queryKey: ["state"],
    queryFn: async () => {
      await apiRequest.get(\`/api/v1/jobs/\${jobIds.join(",")}/state\`);
      return extra();
    },
    refetchInterval: 1000
  });
`
    }).run();
    expect(found).toEqual([
      `useJobState ${UNREADABLE}: its queryFn calls a function its caller supplies.`
    ]);
  });

  it("reports a fetch whose URL its caller supplies unless it sends no login, and an audited one it can read", async () => {
    const { found } = await createProject({
      "fetched.tsx": `
export const useAnyUrl = (url: string) =>
  useQuery({ queryKey: ["any", url], queryFn: () => fetch(url), refetchInterval: 1000 });
export const useDownload = (url: string) =>
  useQuery({ queryKey: ["file", url], queryFn: () => fetch(url, { credentials: "omit" }), refetchInterval: 1000 });
export const useTokenUrl = (url: string, token: string) =>
  useQuery({
    queryKey: ["token", url],
    queryFn: () => fetch(url, { credentials: "omit", headers: { Authorization: token } }),
    refetchInterval: 1000
  });
export const useJobs = () =>
  useQuery({ queryKey: ["jobs"], queryFn: () => fetch("/api/v1/jobs"), refetchInterval: 1000 });
`
    }).run();
    expect(found).toEqual([
      expect.stringContaining(`useAnyUrl ${UNREADABLE}`),
      expect.stringContaining(`useTokenUrl ${UNREADABLE}`),
      expect.stringContaining("useJobs polls GET /api/v1/jobs")
    ]);
  });

  it("stays quiet about polling that cannot reach an audited route", async () => {
    const { code, output } = await createProject({
      "quiet.tsx": `
const useJobState = (options: { refetchInterval: number }) =>
  useQuery({ queryKey: ["state"], queryFn: () => apiRequest.get("/api/v1/jobs/1/state"), ...options });
export const Tab = ({ every }: { every: number }) => useJobState({ refetchInterval: every });
export const useStatusPage = () =>
  useQuery({ queryKey: ["status"], queryFn: () => fetch("https://status.example.com"), refetchInterval: 1000 });
export const useNow = () =>
  useQuery({ queryKey: ["now"], queryFn: async () => Date.now(), refetchInterval: 1000 });
`
    }).run();
    expect(code, output).toBe(0);
  });

  it("tells what a read records apart from callbacks, catch blocks and recorder methods", async () => {
    const project = createProject({
      "callback.ts": pollingUrl("/api/v1/jobs/a/callback"),
      "failure.ts": pollingUrl("/api/v1/jobs/a/failure"),
      "quiet.ts": pollingUrl("/api/v1/jobs/a/quiet"),
      "rejection.ts": pollingUrl("/api/v1/jobs/a/rejection"),
      "throwing.ts": pollingUrl("/api/v1/jobs/a/throwing")
    });
    project.write({
      [ROUTERS]: routers(
        `
  server.route({ method: "GET", url: "/a/quiet", handler: async () => runWith(async () => 1) });
  server.route({ method: "GET", url: "/a/callback", handler: async () => {
    await runWith(async () => 1);
    return runWith(async () => recordJobRead(server, EventType.GET_JOBS));
  } });
  server.route({ method: "GET", url: "/a/failure", handler: async () => {
    try { return await loadJobs(); } catch (error) { await recordJobRead(server, EventType.GET_JOBS); throw error; }
  } });
  server.route({ method: "GET", url: "/a/rejection", handler: async () =>
    loadJobs().catch(async (error) => { await recordJobRead(server, EventType.GET_JOBS); throw error; }) });
  server.route({ method: "GET", url: "/a/throwing", handler: async (req: any) =>
    auditLogRecorderService.recordOrThrow(req.actor, { event: { type: EventType.GET_JOB } }) });`,
        "const runWith = async (callback: () => Promise<unknown>) => callback();"
      )
    });
    expect((await project.run()).found).toEqual([
      "usePolled polls GET /api/v1/jobs/a/callback, which records GET_JOBS",
      "usePolled polls GET /api/v1/jobs/a/throwing, which records GET_JOB"
    ]);
  });

  it("ignores a backend loop that registers no route", async () => {
    const project = createProject({});
    project.write({
      [ROUTERS]: routers(`
  for (const key of Object.keys(process.env)) server.log.debug(key);
  Object.keys(process.env).forEach((key) => server.log.debug(key));
  for (const kind of loadKinds()) server.route({ method: "DELETE", url: kind, handler: async () => 1 } as never);`)
    });
    const { code, output } = await project.run();
    expect(code, output).toBe(0);
  });

  it("reports a backend loop that registers routes, unless an exception covers it", async () => {
    const loop = "for (const router of loadRouters()) await server.register(router);";
    const project = createProject({});
    project.write({ [ROUTERS]: routers(loop) });
    const { code, output, found } = await project.run();
    expect(code).toBe(1);
    expect(found).toEqual([expect.stringContaining("registers routes in a loop over a list")]);
    expect(output).toContain("literal of routers");
    expect(output).not.toContain("queryFn");

    project.write({
      [ROUTERS]: routers(
        `// audited-polling-ignore -- internal routes (expires 2999-01-01, approved by Jane Doe)\n  ${loop}`
      )
    });
    expect((await project.run()).code).toBe(0);
  });

  it("follows a handler that is defined elsewhere and reports one it cannot find", async () => {
    const project = createProject({
      "hidden.ts": pollingUrl("/api/v1/jobs/hidden/list"),
      "named.ts": pollingUrl("/api/v1/jobs/named/list")
    });
    project.write({
      [ROUTERS]: routers(
        `server.route({ method: "GET", url: "/named/list", handler: listNamed });
  server.route({ method: "GET", url: "/hidden/list", handler: hiddenHandler });`,
        `const listNamed = async (req: any) => {
  await auditLogRecorderService.record(req.actor, { event: { type: EventType.GET_JOBS } });
};
declare const hiddenHandler: () => Promise<void>;`
      )
    });
    const { code, found } = await project.run();
    expect(code).toBe(1);
    expect(found).toEqual([
      expect.stringContaining("the code behind GET /api/v1/jobs/hidden/list could not be followed"),
      "usePolled polls GET /api/v1/jobs/named/list, which records GET_JOBS"
    ]);
  });

  it.each([
    [
      "class",
      `export class ReportsService implements TReportsService {
  constructor(private readonly auditLogRecorderService: any) {}
  async list() {
    await this.auditLogRecorderService.record({}, { event: { type: "list-reports" } });
    return [];
  }
}`
    ],
    [
      "factory",
      `export const reportsServiceFactory = ({ auditLogService }: { auditLogService: any }): TReportsService => {
  const list = async () => {
    await auditLogService.createAuditLog({ event: { type: "list-reports" } });
    return [];
  };
  return { list };
};`
    ]
  ])("follows a service interface to its %s, or reports the route", async (_, implementation) => {
    const project = createProject({ "reports.ts": pollingUrl("/api/v1/jobs/all/reports") });
    project.write({
      [ROUTERS]: routers(
        `server.route({ method: "GET", url: "/all/reports", handler: async () => reportsService.list() });`
      )
    });
    expect((await project.run()).found).toEqual([
      expect.stringContaining("the code behind GET /api/v1/jobs/all/reports could not be followed")
    ]);
    project.write({
      "backend/src/services/reports.ts": `export type TReportsService = { list: () => Promise<string[]> };\n${implementation}`
    });
    expect((await project.run()).found).toEqual([
      "usePolled polls GET /api/v1/jobs/all/reports, which records list-reports"
    ]);
  });

  it("follows a service on server.services", async () => {
    const project = createProject({ "count.ts": pollingUrl("/api/v1/jobs/all/count") });
    project.write({
      "backend/src/services/legacy.ts": `
export const legacyFactory = ({ auditLogService }: { auditLogService: any }) => ({
  count: async () => {
    await auditLogService.createAuditLog({ event: { type: "count" } });
    return 1;
  }
});
export type TLegacyService = ReturnType<typeof legacyFactory>;`,
      [ROUTERS]: routers(
        `server.route({ method: "GET", url: "/all/count", handler: async () => server.services.legacy.count() });`
      )
    });
    expect((await project.run()).found).toEqual([
      "usePolled polls GET /api/v1/jobs/all/count, which records count"
    ]);
  });

  it("fails when it can no longer see services, audit events or polling", async () => {
    const project = createProject({});
    project.write({
      "backend/src/@types/fastify.d.ts": services.replace("FastifyServices", "Renamed")
    });
    expect(await project.run()).toMatchObject({
      code: 1,
      output: expect.stringContaining("FastifyServices was not found")
    });

    project.write({
      "backend/src/@types/fastify.d.ts": services,
      "backend/src/server/routes/known.ts": alwaysFound.replace("createAuditLog", "writeEvent")
    });
    expect(await project.run()).toMatchObject({
      code: 1,
      output: expect.stringContaining("/api/v1/app-connections, /api/v1/cert-manager/signers")
    });

    project.write({
      "backend/src/server/routes/known.ts": alwaysFound,
      "frontend/tsconfig.app.json": tsconfig.replace("src/**/*", "src/request.ts")
    });
    const { code, output } = await project.run();
    expect(code).toBe(1);
    expect(output).toContain("/api/v1/notifications/user, /api/v1/gateway-pools should always");
    expect(output).not.toContain("TypeScript");
  });

  it("explains a break in TypeScript's unstable API", async () => {
    const project = createProject({});
    const modules = path.join(project.root, "frontend/node_modules");
    const installed = realpathSync(modules);
    rmSync(modules);
    project.write({
      "frontend/node_modules/typescript/package.json": `{ "name": "typescript", "exports": { "./unstable/*": "./empty.js" } }`,
      "frontend/node_modules/typescript/empty.js": ""
    });
    symlinkSync(path.join(installed, "tsx"), path.join(modules, "tsx"), "junction");
    const { code, output } = await project.run();
    expect(code).toBe(1);
    expect(output).toContain("unstable API");
    expect(output).toContain("frontend/scripts/check-audited-polling-eval.ts");
  });

  it("accepts an approved exception, warns once it expires and fails one with no approver", async () => {
    const withException = (details: string) => ({
      "job.ts": pollingJob.replace(
        "    refetchInterval",
        `    // audited-polling-ignore -- stops after one minute\n    // ${details}\n    refetchInterval`
      )
    });
    const project = createProject(withException("(expires 2999-01-01, approved by Jane Doe)"));
    const valid = await project.run();
    expect(valid.code, valid.output).toBe(0);
    expect(valid.output).not.toContain("Warning");

    project.writeSource(withException("(expires 2020-01-01, approved by Jane Doe)"));
    const expired = await project.run();
    expect(expired.code, expired.output).toBe(0);
    expect(expired.output).toContain("expired on 2020-01-01");

    project.writeSource(withException("(expires 2999-01-01)"));
    expect(await project.run()).toMatchObject({
      code: 1,
      output: expect.stringContaining("approved by <name>")
    });
  });
});
