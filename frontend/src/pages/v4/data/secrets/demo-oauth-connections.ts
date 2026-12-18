import { AxiosError } from "axios";

import { DynamicSecretProviders, OAuth2GrantType } from "@app/hooks/api/dynamicSecret/types";
import {
  DynamicSecretOAuthConnectionStatus,
  DynamicSecretOAuthLeaseError,
  type TDynamicSecretOAuthConnection,
  type TDynamicSecretOAuthConnectionListItem,
  type TDynamicSecretOAuthConnectionLocation
} from "@app/hooks/api/dynamicSecretOAuthConnection/types";

import { v4Path } from "../../links";
import { V4_DEMO_ORG_ID } from "../../mode";
import { createFixtureStore, fixtureMutation } from "../fixture-store";
import { demoSession } from "../session/demo";
import type { SecretsFlowsAdapter } from "./contract-flows";
import { demoMutation, type DemoStore, dynamicAt, now, useStore } from "./demo-store";
import type { SecretsFixtures } from "./fixtures";

type DemoDynamicSecret = SecretsFixtures["dynamicSecrets"][number];

const ACCESS_TOKEN_LIFETIME_MS = 60 * 60 * 1000;

const connectionStore = createFixtureStore<Record<string, TDynamicSecretOAuthConnection[]>>({});
const pendingSignIns = new Map<string, DemoDynamicSecret>();

const refused = (message: string, code?: DynamicSecretOAuthLeaseError, reason?: string) =>
  new AxiosError(message, "400", undefined, undefined, {
    status: 400,
    statusText: "Bad Request",
    headers: {},
    config: { headers: {} as never },
    data: { message, ...(code ? { error: code } : {}), ...(reason ? { details: { reason } } : {}) }
  });

const inputsOf = (entry: DemoDynamicSecret) =>
  (entry.inputs ?? {}) as { grantType?: OAuth2GrantType; scope?: string };

const normalizedScope = (scope?: string | null) =>
  (scope ?? "").split(/\s+/).filter(Boolean).sort().join(" ");

const findDynamicSecret = (store: DemoStore, location: TDynamicSecretOAuthConnectionLocation) =>
  store
    .get()
    .dynamicSecrets.find(
      dynamicAt(
        location.projectSlug,
        location.environmentSlug,
        location.path,
        location.dynamicSecretName
      )
    );

const withStatus = (entry: DemoDynamicSecret, connection: TDynamicSecretOAuthConnection) =>
  connection.status === DynamicSecretOAuthConnectionStatus.Active &&
  normalizedScope(connection.grantedScope) !== normalizedScope(inputsOf(entry).scope)
    ? {
        ...connection,
        status: DynamicSecretOAuthConnectionStatus.ReauthorizationRequired,
        statusDetails:
          "The dynamic secret's scopes changed since this user connected. They have to connect again."
      }
    : connection;

export const isDemoAuthorizationCode = (entry: DemoDynamicSecret) =>
  entry.type === DynamicSecretProviders.OAuth2 &&
  inputsOf(entry).grantType === OAuth2GrantType.AuthorizationCode;

export const assertDemoOAuthConnection = (entry: DemoDynamicSecret) => {
  const own = connectionStore
    .get()
    [entry.id]?.find((connection) => connection.userId === demoSession.user.id);
  if (!own)
    throw refused(
      `You haven't connected your account to dynamic secret '${entry.name}' yet.`,
      DynamicSecretOAuthLeaseError.ConnectionRequired
    );
  const current = withStatus(entry, own);
  if (current.status === DynamicSecretOAuthConnectionStatus.ReauthorizationRequired)
    throw refused(
      `Your connection to dynamic secret '${entry.name}' needs to be renewed.`,
      DynamicSecretOAuthLeaseError.ReauthorizationRequired,
      current.statusDetails ?? undefined
    );
};

export const secretsOAuthConnectionsDemo: Pick<
  SecretsFlowsAdapter,
  | "useDynamicSecretOAuthConnections"
  | "useAuthorizeDynamicSecretOAuthConnection"
  | "useCompleteDynamicSecretOAuthCallback"
  | "useDeleteDynamicSecretOAuthConnection"
> = {
  useDynamicSecretOAuthConnections: ({ enabled, offset, limit, search, ...location }) => {
    const store = useStore();
    const state = store.use();
    const connections = connectionStore.use();
    const entry = findDynamicSecret(store, location);
    const refetch = async () => undefined;
    if (enabled === false || !entry)
      return { data: undefined, isPending: true, error: null, refetch };
    const query = search?.trim().toLowerCase();
    const rows: TDynamicSecretOAuthConnectionListItem[] = (connections[entry.id] ?? [])
      .map((connection) => ({
        ...withStatus(entry, connection),
        ownerName: demoSession.user.email,
        activeLeaseCount: state.leases[entry.id]?.length ?? 0
      }))
      .filter((row) => !query || row.ownerName.toLowerCase().includes(query));
    return {
      data: { connections: rows.slice(offset, offset + limit), totalCount: rows.length },
      isPending: false,
      error: null,
      refetch
    };
  },
  useAuthorizeDynamicSecretOAuthConnection: demoMutation((store, location) => {
    const entry = findDynamicSecret(store, location);
    if (!entry) throw new Error("Dynamic secret not found");
    const state = `${crypto.randomUUID()}.demo`;
    pendingSignIns.set(state, entry);
    const params = new URLSearchParams({ org: V4_DEMO_ORG_ID, state, code: "demo-code" });
    return {
      authorizationUrl: `${v4Path("/dynamic-secrets/oauth/callback")}?${params.toString()}`
    };
  }),
  useCompleteDynamicSecretOAuthCallback: fixtureMutation(({ state, error }) => {
    const pending = pendingSignIns.get(state);
    pendingSignIns.delete(state);
    if (!pending)
      throw refused(
        "This sign-in expired or was started by another user. Connect your account again."
      );
    if (error) throw refused(`The provider refused the connection: ${error}`);
    const timestamp = now();
    let connection: TDynamicSecretOAuthConnection | undefined;
    connectionStore.update((current) => {
      const others = (current[pending.id] ?? []).filter(
        (existing) => existing.userId !== demoSession.user.id
      );
      const previous = current[pending.id]?.find(
        (existing) => existing.userId === demoSession.user.id
      );
      connection = {
        id: previous?.id ?? crypto.randomUUID(),
        dynamicSecretId: pending.id,
        userId: demoSession.user.id,
        identityId: null,
        status: DynamicSecretOAuthConnectionStatus.Active,
        statusDetails: null,
        grantedScope: inputsOf(pending).scope?.trim() || null,
        accessTokenExpiresAt: new Date(Date.now() + ACCESS_TOKEN_LIFETIME_MS).toISOString(),
        lastRefreshedAt: null,
        createdAt: previous?.createdAt ?? timestamp,
        updatedAt: timestamp
      };
      return { ...current, [pending.id]: [...others, connection] };
    });
    return {
      connection: connection as TDynamicSecretOAuthConnection,
      dynamicSecretName: pending.name,
      projectId: pending.projectId,
      environment: pending.environment,
      secretPath: pending.path
    };
  }),
  useDeleteDynamicSecretOAuthConnection: demoMutation((store, { connectionId, ...location }) => {
    const entry = findDynamicSecret(store, location);
    const connection = entry
      ? connectionStore.get()[entry.id]?.find((existing) => existing.id === connectionId)
      : undefined;
    if (!entry || !connection) throw refused("This user's connection was already deleted.");
    const endedLeaseCount = store.get().leases[entry.id]?.length ?? 0;
    connectionStore.update((current) => ({
      ...current,
      [entry.id]: (current[entry.id] ?? []).filter((existing) => existing.id !== connectionId)
    }));
    store.update((state) => ({ ...state, leases: { ...state.leases, [entry.id]: [] } }));
    return { connection, isRefreshTokenRevoked: true, isAccessTokenRevoked: true, endedLeaseCount };
  })
};
