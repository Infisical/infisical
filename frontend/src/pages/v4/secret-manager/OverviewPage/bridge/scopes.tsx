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

export const useScopeSecrets = (projectId: string, scopes: readonly ScopeRef[]) => {
  const [loaded, setLoaded] = useState<Record<string, SecretV3RawSanitized[]>>({});
  const [failed, setFailed] = useState<string[]>([]);
  const results: ScopeSecrets[] = scopes
    .filter((scope) => scopeKey(scope) in loaded)
    .map((scope) => ({ ...scope, secrets: loaded[scopeKey(scope)] }));
  const arrived = useRef<Record<string, SecretV3RawSanitized[]>>({});
  const flushTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const scheduleFlush = useCallback(() => {
    if (flushTimer.current !== undefined) return;
    flushTimer.current = setTimeout(() => {
      const batch = arrived.current;
      arrived.current = {};
      flushTimer.current = undefined;
      setLoaded((current) => ({ ...current, ...batch }));
    }, 150);
  }, []);
  useEffect(() => {
    if (Object.keys(arrived.current).length > 0) scheduleFlush();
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
  const fetchers = scopes.map((scope) => (
    <ScopeFetcher
      key={scopeKey(scope)}
      projectId={projectId}
      environment={scope.environment}
      path={scope.path}
      onResult={onResult}
      onFailed={onFailed}
    />
  ));
  const state = (scope: ScopeRef): ScopeState => {
    const key = scopeKey(scope);
    if (key in loaded) return "loaded";
    return failed.includes(key) ? "failed" : "loading";
  };
  return { scopes: results, fetchers, state };
};
