import { createContext, memo, useCallback, useContext, useEffect, useRef, useState } from "react";

import type { SecretV3RawSanitized } from "@app/hooks/api/secrets/types";

import { useV4Adapter } from "../../../data/adapters";
import type { ScopeState } from "../../../data/secrets/contract";
import type { ScopeSecrets } from "./view-model";

type ScopeRef = { environment: string; path: string };

export const BreadthContext = createContext<(delta: number) => void>(() => undefined);

export const useRequestBreadth = (active: boolean) => {
  const hold = useContext(BreadthContext);
  useEffect(() => {
    if (!active) return undefined;
    hold(1);
    return () => hold(-1);
  }, [active, hold]);
};
const scopeKey = (scope: ScopeRef) => `${scope.environment}\u0000${scope.path}`;

const ScopeFetcher = memo(
  ({
    projectId,
    environment,
    path,
    onResult,
    onFailed
  }: {
    projectId: string;
    environment: string;
    path: string;
    onResult: (key: string, secrets: SecretV3RawSanitized[]) => void;
    onFailed: (key: string) => void;
  }) => {
    const { data, error } = useV4Adapter("secrets").useSecretsAt({
      projectId,
      environment,
      secretPath: path
    });
    const last = useRef("");
    useEffect(() => {
      if (!data) return;
      const signature = JSON.stringify(data);
      if (signature === last.current) return;
      last.current = signature;
      onResult(scopeKey({ environment, path }), data);
    }, [data]);
    useEffect(() => {
      if (error && !data) onFailed(scopeKey({ environment, path }));
    }, [error, data]);
    return null;
  }
);

const EnvironmentFetcher = memo(
  ({
    projectId,
    environment,
    onResult,
    onFailed
  }: {
    projectId: string;
    environment: string;
    onResult: (environment: string, byPath: Record<string, SecretV3RawSanitized[]>) => void;
    onFailed: (environment: string) => void;
  }) => {
    const { data, error } = useV4Adapter("secrets").useSecretsBelow({ projectId, environment });
    useEffect(() => {
      if (data) onResult(environment, data);
    }, [data]);
    useEffect(() => {
      if (error && !data) onFailed(environment);
    }, [error, data]);
    return null;
  }
);

export const useScopeSecrets = (
  projectId: string,
  scopes: readonly ScopeRef[],
  below: readonly ScopeRef[] = []
) => {
  const [loaded, setLoaded] = useState<Record<string, SecretV3RawSanitized[]>>({});
  const [failed, setFailed] = useState<string[]>([]);
  const [environments, setEnvironments] = useState<
    Record<string, Record<string, SecretV3RawSanitized[]>>
  >({});
  const [failedEnvironments, setFailedEnvironments] = useState<string[]>([]);
  const requested = new Set(scopes.map(scopeKey));
  const extra = below.filter((scope) => !requested.has(scopeKey(scope)));
  const belowEnvironments = [...new Set(extra.map((scope) => scope.environment))].filter(
    (environment) => !failedEnvironments.includes(environment)
  );
  const fromEnvironment = (scope: ScopeRef) =>
    !requested.has(scopeKey(scope)) && belowEnvironments.includes(scope.environment);
  const perScope = [...scopes, ...extra.filter((scope) => !fromEnvironment(scope))];
  const secretsOf = (scope: ScopeRef) => {
    if (fromEnvironment(scope)) {
      const byPath = environments[scope.environment];
      return byPath && (byPath[scope.path] ?? []);
    }
    return loaded[scopeKey(scope)];
  };
  const results: ScopeSecrets[] = [...scopes, ...extra].flatMap((scope) => {
    const secrets = secretsOf(scope);
    return secrets ? [{ ...scope, secrets }] : [];
  });
  const arrived = useRef<Record<string, SecretV3RawSanitized[]>>({});
  const arrivedEnvironments = useRef<Record<string, Record<string, SecretV3RawSanitized[]>>>({});
  const flushTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const scheduleFlush = useCallback(() => {
    if (flushTimer.current !== undefined) return;
    flushTimer.current = setTimeout(() => {
      const batch = arrived.current;
      const environmentBatch = arrivedEnvironments.current;
      arrived.current = {};
      arrivedEnvironments.current = {};
      flushTimer.current = undefined;
      if (Object.keys(batch).length > 0) setLoaded((current) => ({ ...current, ...batch }));
      if (Object.keys(environmentBatch).length > 0)
        setEnvironments((current) => ({ ...current, ...environmentBatch }));
    }, 150);
  }, []);
  useEffect(() => {
    if (
      Object.keys(arrived.current).length > 0 ||
      Object.keys(arrivedEnvironments.current).length > 0
    )
      scheduleFlush();
    return () => {
      clearTimeout(flushTimer.current);
      flushTimer.current = undefined;
    };
  }, [scheduleFlush]);
  const onResult = useCallback(
    (key: string, secrets: SecretV3RawSanitized[]) => {
      arrived.current[key] = secrets;
      scheduleFlush();
    },
    [scheduleFlush]
  );
  const onFailed = useCallback(
    (key: string) => setFailed((current) => (current.includes(key) ? current : [...current, key])),
    []
  );
  const onEnvironmentResult = useCallback(
    (environment: string, byPath: Record<string, SecretV3RawSanitized[]>) => {
      arrivedEnvironments.current[environment] = byPath;
      scheduleFlush();
    },
    [scheduleFlush]
  );
  const onEnvironmentFailed = useCallback(
    (environment: string) =>
      setFailedEnvironments((current) =>
        current.includes(environment) ? current : [...current, environment]
      ),
    []
  );
  const fetchers = [
    ...belowEnvironments.map((environment) => (
      <EnvironmentFetcher
        key={`below\u0000${environment}`}
        projectId={projectId}
        environment={environment}
        onResult={onEnvironmentResult}
        onFailed={onEnvironmentFailed}
      />
    )),
    ...perScope.map((scope) => (
      <ScopeFetcher
        key={scopeKey(scope)}
        projectId={projectId}
        environment={scope.environment}
        path={scope.path}
        onResult={onResult}
        onFailed={onFailed}
      />
    ))
  ];
  const state = (scope: ScopeRef): ScopeState => {
    if (secretsOf(scope)) return "loaded";
    return failed.includes(scopeKey(scope)) ? "failed" : "loading";
  };
  return { scopes: results, fetchers, state };
};
