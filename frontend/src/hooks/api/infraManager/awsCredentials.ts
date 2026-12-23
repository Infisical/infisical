import { useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";

import { apiRequest } from "@app/config/request";
import { queryClient } from "@app/hooks/api/reactQuery";

import type { TInfraScope } from "./types";

export type TInfraAwsCredentials = {
  // The connection whose role applies assume.
  connectionId: string;
  // A connection plans assume instead, such as one with a read-only role. Empty plans with the apply connection.
  planConnectionId: string;
  region: string;
  sessionDurationSeconds: number;
};

export type TInfraAwsCredentialActions = {
  save: (scope: TInfraScope, credentials: TInfraAwsCredentials) => Promise<void>;
  // Removing a stack's own credentials puts it back on the project's.
  remove: (scope: TInfraScope) => Promise<void>;
};

export const INFRA_AWS_SESSION_DURATIONS = [
  { seconds: 900, label: "15 minutes" },
  { seconds: 1800, label: "30 minutes" },
  { seconds: 3600, label: "1 hour" },
  { seconds: 7200, label: "2 hours" },
  { seconds: 14400, label: "4 hours" },
  { seconds: 21600, label: "6 hours" },
  { seconds: 43200, label: "12 hours" }
];

export const INFRA_AWS_DEFAULTS: TInfraAwsCredentials = {
  connectionId: "",
  planConnectionId: "",
  region: "us-east-1",
  sessionDurationSeconds: 3600
};

export const INFRA_AWS_COPY = {
  title: "AWS credentials",
  projectDescription:
    "Each run assumes an AWS role through a connection and gets credentials that expire, so no AWS keys are stored as variables. Every stack uses these unless it sets its own.",
  stackDescription: (hasProjectCredentials: boolean) =>
    hasProjectCredentials
      ? "This stack uses the project's AWS credentials. Turn this on to give it its own."
      : "The project has no AWS credentials. Turn this on to give this stack its own.",
  projectToggle: "Give runs AWS credentials",
  projectToggleDescription:
    "Runs get AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN and AWS_REGION when they start.",
  stackToggle: "Use this stack's own AWS credentials",
  connectionLabel: "AWS connection",
  connectionHint:
    "The connection must use the Assume Role method. Its role needs the permissions your configuration applies with.",
  planConnectionLabel: "Plan connection",
  planConnectionHint:
    "Plans, including pull request plans, assume this connection's role instead. Use a read-only role so code in a pull request can't change anything.",
  regionLabel: "Default region",
  regionHint: "Set as AWS_REGION. A provider block or a variable of that name still wins.",
  sessionLabel: "Session length",
  sessionHint:
    "How long a run's credentials last. AWS refuses more than the role's maximum session duration, which is 1 hour unless raised, and a run that outlasts it loses access.",
  connectionRequired: "Select a connection"
};

type TApiCredential = {
  appConnectionId: string;
  planAppConnectionId: string | null;
  region: string;
  sessionDurationSeconds: number;
};

const base = ({ projectId, stackId }: TInfraScope) =>
  `/api/v1/iac/projects/${projectId}${stackId ? `/stacks/${stackId}` : ""}/aws-credentials`;

// Under the project's key, so the refresh after any other change to the project covers it.
const key = ({ projectId, stackId }: TInfraScope) =>
  ["infra-manager", projectId, "aws-credentials", stackId ?? "project"] as const;

// Null when the scope has none of its own. A stack's answer never includes the project's.
export const useInfraAwsCredentials = (scope: TInfraScope) => {
  const { data, isPending, error } = useQuery({
    queryKey: key(scope),
    queryFn: async (): Promise<TInfraAwsCredentials | null> => {
      const { credential } = (
        await apiRequest.get<{ credential: TApiCredential | null }>(base(scope))
      ).data;
      return credential
        ? {
            connectionId: credential.appConnectionId,
            planConnectionId: credential.planAppConnectionId ?? "",
            region: credential.region,
            sessionDurationSeconds: credential.sessionDurationSeconds
          }
        : null;
    }
  });
  return { data, isPending, error };
};

const refresh = (projectId: string) =>
  queryClient.invalidateQueries({ queryKey: ["infra-manager", projectId, "aws-credentials"] });

export const infraAwsCredentialActions: TInfraAwsCredentialActions = {
  save: async (scope, credentials) => {
    await apiRequest.put(base(scope), {
      appConnectionId: credentials.connectionId,
      planAppConnectionId: credentials.planConnectionId || null,
      region: credentials.region,
      sessionDurationSeconds: credentials.sessionDurationSeconds
    });
    await refresh(scope.projectId);
  },
  remove: async (scope) => {
    await apiRequest.delete(base(scope));
    await refresh(scope.projectId);
  }
};

const demo = new Map<string, TInfraAwsCredentials>();
const listeners = new Set<() => void>();
const demoKey = ({ projectId, stackId }: TInfraScope) => `${projectId}/${stackId ?? ""}`;
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const notify = () => listeners.forEach((listener) => listener());

export const useDemoInfraAwsCredentials = (scope: TInfraScope) => {
  const id = demoKey(scope);
  const data = useSyncExternalStore(subscribe, () => demo.get(id) ?? null);
  return { data, isPending: false, error: null };
};

export const demoInfraAwsCredentialActions: TInfraAwsCredentialActions = {
  save: async (scope, credentials) => {
    demo.set(demoKey(scope), credentials);
    notify();
  },
  remove: async (scope) => {
    demo.delete(demoKey(scope));
    notify();
  }
};
