import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import type { TAgentVaultReach } from "@app/domains/agent-vault/agent-vault/ce/module";
import { DatabaseError } from "@app/lib/errors";

import { AgentVaultServiceType } from "../agent-vault/agent-vault-enums";
import {
  AgentVaultPatternRelation,
  parseHostPatterns,
  relateHostPatterns,
  TAgentVaultHostPattern
} from "../agent-vault/agent-vault-host-pattern-fns";
import type { TAgentVaultServiceReach } from "../agent-vault/agent-vault-permission";
import { AGENT_VAULT_MCP_GATEWAY_TOOL_SERVICE_TYPES } from "../agent-vault/agent-vault-service-type-fns";

export type TAgentVaultResolveDALFactory = ReturnType<typeof agentVaultResolveDALFactory>;

export type TResolveServiceRow = {
  id: string;
  name: string;
  description: string | null;
  // Null for a service the session lists itself rather than reaching through its bundle. An override carries the bundle
  // that pairs it with the listed service.
  accessBundleId: string | null;
  accessBundleName: string | null;
  // A service the session gets only because a bundle that gives the owner one of its listed services uses it for some of
  // that service's hosts.
  isOverride?: boolean;
  type: string;
  hostPattern: string | null;
  config: unknown;
  credentialType: string;
  credentialConfig: unknown;
  encryptedCredential: Buffer | null;
  allowedMethods: string[] | null;
  allowedPathPrefixes: string[] | null;
  allowedTools: string[] | null;
  responseMasking: unknown;
  memberProvidedFields: string[] | null;
  hookId: string | null;
  hookMethods: string[] | null;
  hookPaths: string[] | null;
  hookTools: string[] | null;
  position: number;
};

export type TResolveHookRow = {
  id: string;
  name: string;
  url: string;
  encryptedSecret: Buffer;
};

export type TResolveSkillRow = {
  id: string;
  name: string;
  version: number;
  sha256: string;
  encryptedFiles: Buffer;
  // Null for a skill the session lists itself rather than reaching through its bundle.
  accessBundleId: string | null;
  accessBundleName: string | null;
};

// The owner's live reach: the bundles they are granted and the services and skills granted to them directly, all null
// when they reach every bundle in the project.
type TResolveScope = { sessionId: string; projectId: string } & TAgentVaultReach;

// A session found only on the primary is newer than the replica, and so are the bundle links written with it.
type TResolveReadOptions = { onPrimary?: boolean };

export const agentVaultResolveDALFactory = (db: TDbClient) => {
  // The session's bundles that the actor can still reach: the bundle set fixed at mint, intersected with the bundles
  // the actor's live grants allow (accessBundleIds, null when every bundle in the project is allowed). Services and
  // skills both hang off this, so a lost grant takes both away together.
  const reachableSessionBundles = (conn: Knex, { sessionId, projectId, accessBundleIds }: TResolveScope) => {
    const query = conn(TableName.AgentVaultSessionAccessBundle)
      .where(`${TableName.AgentVaultSessionAccessBundle}.sessionId`, sessionId)
      .whereNotNull(`${TableName.AgentVaultSessionAccessBundle}.accessBundleId`)
      .join(
        TableName.AgentVaultAccessBundle,
        `${TableName.AgentVaultSessionAccessBundle}.accessBundleId`,
        `${TableName.AgentVaultAccessBundle}.id`
      )
      .where(`${TableName.AgentVaultAccessBundle}.projectId`, projectId);

    if (accessBundleIds) void query.whereIn(`${TableName.AgentVaultAccessBundle}.id`, accessBundleIds);
    return query;
  };

  const SERVICE_COLUMNS = [
    "id",
    "name",
    "description",
    "type",
    "hostPattern",
    "config",
    "credentialType",
    "credentialConfig",
    "encryptedCredential",
    "allowedMethods",
    "allowedPathPrefixes",
    "allowedTools",
    "responseMasking",
    "memberProvidedFields",
    "hookId",
    "hookMethods",
    "hookPaths",
    "hookTools"
  ] as const;

  const wildcardsOf = ({ hostPattern }: { hostPattern: string | null }) =>
    hostPattern ? parseHostPatterns(hostPattern).patterns.filter((pattern) => pattern.isWildcard) : [];

  const coversExactHostOf = (wildcards: TAgentVaultHostPattern[], { hostPattern }: { hostPattern: string | null }) =>
    Boolean(hostPattern) &&
    parseHostPatterns(hostPattern!).patterns.some(
      (pattern) =>
        !pattern.isWildcard &&
        wildcards.some((wildcard) => relateHostPatterns(wildcard, pattern) === AgentVaultPatternRelation.Contained)
    );

  /**
   * An exact host beats a wildcard, which is how a bundle writes an override: `api.example.com` read-only beside an
   * unrestricted `*.example.com`. A session that names only the wildcard service would take that host with the
   * wildcard's credential and rules, so it also gets each service that a bundle giving the owner a listed service uses for
   * one of its hosts, and those services' overrides in turn, the way a session carrying that bundle would.
   */
  const findOverridesOfServices = async (
    conn: Knex,
    { projectId, accessBundleIds }: { projectId: string; accessBundleIds: string[] },
    listedServices: Pick<TResolveServiceRow, "id" | "hostPattern" | "position">[],
    presentIds: Set<string>
  ): Promise<TResolveServiceRow[]> => {
    const roots = listedServices.filter((row) => wildcardsOf(row).length);
    if (!roots.length) return [];

    const rows = (await conn(TableName.AgentVaultAccessBundleService)
      .join(
        TableName.AgentVaultAccessBundle,
        `${TableName.AgentVaultAccessBundle}.id`,
        `${TableName.AgentVaultAccessBundleService}.accessBundleId`
      )
      .join(
        TableName.AgentVaultService,
        `${TableName.AgentVaultService}.id`,
        `${TableName.AgentVaultAccessBundleService}.serviceId`
      )
      .where(`${TableName.AgentVaultAccessBundle}.projectId`, projectId)
      .whereIn(`${TableName.AgentVaultAccessBundle}.id`, accessBundleIds)
      .whereIn(
        `${TableName.AgentVaultAccessBundle}.id`,
        conn({ holder: TableName.AgentVaultAccessBundleService })
          .whereIn(
            "holder.serviceId",
            roots.map((row) => row.id)
          )
          .select("holder.accessBundleId")
      )
      .whereNull(`${TableName.AgentVaultService}.sessionId`)
      .whereNotNull(`${TableName.AgentVaultService}.hostPattern`)
      .select(
        ...SERVICE_COLUMNS.map((column) => db.ref(column).withSchema(TableName.AgentVaultService)),
        db.ref("id").withSchema(TableName.AgentVaultAccessBundle).as("accessBundleId"),
        db.ref("name").withSchema(TableName.AgentVaultAccessBundle).as("accessBundleName")
      )
      .orderBy(`${TableName.AgentVaultAccessBundle}.name`, "asc")
      .orderBy(`${TableName.AgentVaultService}.name`, "asc")) as Omit<TResolveServiceRow, "position">[];

    const rootById = new Map(roots.map((row) => [row.id, row]));
    const byBundle = new Map<string, typeof rows>();
    rows.forEach((row) => byBundle.set(row.accessBundleId!, [...(byBundle.get(row.accessBundleId!) ?? []), row]));

    // Bundles in name order, so a service two of them pair with a listed service is credited to the same one each time.
    const overrides = new Map<string, TResolveServiceRow>();
    byBundle.forEach((bundleRows) => {
      // A root's hosts come from the row resolve sends, not this second read: an edit committed between the two would
      // otherwise pair the old wildcard with the overrides of the new one and drop a restriction neither state has.
      const bundleRoots = bundleRows
        .filter((row) => rootById.has(row.id))
        .map((row) => ({ ...row, hostPattern: rootById.get(row.id)!.hostPattern }));
      const position = Math.min(...bundleRoots.map((row) => rootById.get(row.id)!.position));
      const reached = new Set(bundleRoots.map((row) => row.id));
      let frontier: typeof bundleRows = bundleRoots;
      while (frontier.length) {
        const wildcards = frontier.flatMap(wildcardsOf);
        frontier = wildcards.length
          ? bundleRows.filter((row) => !reached.has(row.id) && coversExactHostOf(wildcards, row))
          : [];
        frontier.forEach((row) => {
          reached.add(row.id);
          if (!presentIds.has(row.id) && !overrides.has(row.id)) {
            overrides.set(row.id, { ...row, position, isOverride: true });
          }
        });
      }
    });
    return [...overrides.values()];
  };

  /**
   * The hot path, and an intersection: the services a session reaches through its bundle and the ones it lists are a
   * ceiling fixed at mint, re-checked against live grants on every resolve, so losing a grant empties a running session
   * without touching its rows. A listed service stays only while the owner is granted it or a bundle that holds it
   * (any of them when accessBundleIds is null), and brings the overrides of its hosts from each such bundle; a grant on the
   * service itself brings none. Services through the bundle come first, then the listed ones, then the overrides.
   *
   * Read on the replica unless onPrimary, so replica lag adds to the one-poll-interval staleness promise.
   */
  const findResolvableServices = async (
    {
      serviceId,
      onPrimary,
      ...scope
    }: TResolveScope &
      TResolveReadOptions & {
        // Narrows to one service, for a credential refresh that must stay inside the session's resolved set.
        serviceId?: string;
      },
    tx?: Knex
  ): Promise<TResolveServiceRow[]> => {
    if (scope.accessBundleIds?.length === 0 && !scope.grantedServiceIds?.length) return [];
    try {
      const conn = tx || (onPrimary ? db : db.replicaNode());
      const serviceColumns = SERVICE_COLUMNS.map((column) => db.ref(column).withSchema(TableName.AgentVaultService));

      const throughBundleQuery = reachableSessionBundles(conn, scope)
        .join(
          TableName.AgentVaultAccessBundleService,
          `${TableName.AgentVaultAccessBundleService}.accessBundleId`,
          `${TableName.AgentVaultAccessBundle}.id`
        )
        .join(
          TableName.AgentVaultService,
          `${TableName.AgentVaultService}.id`,
          `${TableName.AgentVaultAccessBundleService}.serviceId`
        )
        .whereNull(`${TableName.AgentVaultService}.sessionId`);
      const throughBundle = (await throughBundleQuery
        .select(
          ...serviceColumns,
          db.ref("id").withSchema(TableName.AgentVaultAccessBundle).as("accessBundleId"),
          // Resolve only reaches live bundles, so the current name is always the truthful one here.
          db.ref("name").withSchema(TableName.AgentVaultAccessBundle).as("accessBundleName"),
          db.ref("position").withSchema(TableName.AgentVaultSessionAccessBundle)
        )
        .orderBy(`${TableName.AgentVaultSessionAccessBundle}.position`, "asc")
        .orderBy(`${TableName.AgentVaultService}.name`, "asc")) as TResolveServiceRow[];

      const listedQuery = conn(TableName.AgentVaultSessionService)
        .where(`${TableName.AgentVaultSessionService}.sessionId`, scope.sessionId)
        .join(
          TableName.AgentVaultService,
          `${TableName.AgentVaultService}.id`,
          `${TableName.AgentVaultSessionService}.serviceId`
        )
        .where(`${TableName.AgentVaultService}.projectId`, scope.projectId)
        .whereNull(`${TableName.AgentVaultService}.sessionId`);
      const { accessBundleIds, grantedServiceIds } = scope;
      if (accessBundleIds) {
        void listedQuery.where((reached) => {
          void reached
            .whereExists(
              conn(TableName.AgentVaultAccessBundleService)
                .whereRaw("??.?? = ??.??", [
                  TableName.AgentVaultAccessBundleService,
                  "serviceId",
                  TableName.AgentVaultService,
                  "id"
                ])
                .whereIn(`${TableName.AgentVaultAccessBundleService}.accessBundleId`, accessBundleIds)
                .select(db.raw("1"))
            )
            .orWhereIn(`${TableName.AgentVaultService}.id`, grantedServiceIds ?? []);
        });
      }
      const listedRows = (await listedQuery
        .select(
          ...serviceColumns,
          db.raw("NULL::uuid AS ??", ["accessBundleId"]),
          db.raw("NULL::text AS ??", ["accessBundleName"]),
          db.ref("position").withSchema(TableName.AgentVaultSessionService)
        )
        .orderBy(`${TableName.AgentVaultSessionService}.position`, "asc")) as unknown as TResolveServiceRow[];

      // A service the session lists that its bundle also holds is sent once, as the bundle's, with the bundle's
      // overrides already beside it.
      const throughBundleIds = new Set(throughBundle.map((row) => row.id));
      const listedOnly = listedRows.filter((row) => !throughBundleIds.has(row.id));
      const present = [...throughBundle, ...listedOnly];
      // An owner who reaches every bundle could name the wildcard service alone anyway, so theirs get none.
      const overrides = scope.accessBundleIds
        ? await findOverridesOfServices(
            conn,
            { projectId: scope.projectId, accessBundleIds: scope.accessBundleIds },
            listedOnly,
            new Set(present.map((row) => row.id))
          )
        : [];
      const resolvable = [...present, ...overrides];
      // Narrowed after the overrides are found, since one can only be found through the service it overrides.
      return serviceId ? resolvable.filter((row) => row.id === serviceId) : resolvable;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find resolvable agent vault services" });
    }
  };

  // The overrides resolve would send beside these listed services for an owner who reaches accessBundleIds, so a mint can
  // check what it is about to send against them.
  const findServiceOverrides = async (
    {
      projectId,
      accessBundleIds,
      services
    }: { projectId: string; accessBundleIds: string[]; services: Pick<TResolveServiceRow, "id" | "hostPattern">[] },
    tx?: Knex
  ) => {
    if (!accessBundleIds.length || !services.length) return [];
    try {
      return await findOverridesOfServices(
        tx || db.replicaNode(),
        { projectId, accessBundleIds },
        services.map((service, position) => ({ ...service, position })),
        new Set(services.map(({ id }) => id))
      );
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault service overrides" });
    }
  };

  /**
   * The latest version of each skill the session reaches through its bundle or names, once. Like the services, both are
   * a ceiling fixed at mint and re-checked against live grants: a listed skill stays only while the owner is granted it or
   * a bundle that holds it (any of them when accessBundleIds is null). A skill through the bundle is credited to the first of
   * the session's bundles that carries it, and one the bundle also holds is sent once, as the bundle's. Reads the
   * primary: this runs once per agent start, and a skill published a moment before must not arrive a version late.
   */
  const findSessionSkills = async (scope: TResolveScope, tx?: Knex): Promise<TResolveSkillRow[]> => {
    if (scope.accessBundleIds?.length === 0 && !scope.grantedSkillIds?.length) return [];
    try {
      const conn = tx || db;
      const latestVersion = function joinLatestVersion(this: Knex.JoinClause) {
        this.on(`${TableName.AgentVaultSkillVersion}.skillId`, `${TableName.AgentVaultSkill}.id`).andOn(
          `${TableName.AgentVaultSkillVersion}.version`,
          db.raw(`(SELECT MAX(v."version") FROM ?? v WHERE v."skillId" = ??.id)`, [
            TableName.AgentVaultSkillVersion,
            TableName.AgentVaultSkill
          ])
        );
      };
      const skillColumns = [
        db.ref("id").withSchema(TableName.AgentVaultSkill),
        db.ref("name").withSchema(TableName.AgentVaultSkill),
        db.ref("version").withSchema(TableName.AgentVaultSkillVersion),
        db.ref("sha256").withSchema(TableName.AgentVaultSkillVersion),
        db.ref("encryptedFiles").withSchema(TableName.AgentVaultSkillVersion)
      ];

      const throughBundle = (await reachableSessionBundles(conn, scope)
        .join(
          TableName.AgentVaultAccessBundleSkill,
          `${TableName.AgentVaultAccessBundleSkill}.accessBundleId`,
          `${TableName.AgentVaultAccessBundle}.id`
        )
        .join(
          TableName.AgentVaultSkill,
          `${TableName.AgentVaultAccessBundleSkill}.skillId`,
          `${TableName.AgentVaultSkill}.id`
        )
        .where(`${TableName.AgentVaultSkill}.projectId`, scope.projectId)
        .whereNull(`${TableName.AgentVaultSkill}.sessionId`)
        .join(TableName.AgentVaultSkillVersion, latestVersion)
        .distinctOn(`${TableName.AgentVaultSkill}.id`)
        .select(
          ...skillColumns,
          db.ref("id").withSchema(TableName.AgentVaultAccessBundle).as("accessBundleId"),
          db.ref("name").withSchema(TableName.AgentVaultAccessBundle).as("accessBundleName")
        )
        .orderBy([
          { column: `${TableName.AgentVaultSkill}.id` },
          { column: `${TableName.AgentVaultSessionAccessBundle}.position`, order: "asc" }
        ])) as TResolveSkillRow[];

      const listedQuery = conn(TableName.AgentVaultSessionSkill)
        .where(`${TableName.AgentVaultSessionSkill}.sessionId`, scope.sessionId)
        .join(
          TableName.AgentVaultSkill,
          `${TableName.AgentVaultSkill}.id`,
          `${TableName.AgentVaultSessionSkill}.skillId`
        )
        .where(`${TableName.AgentVaultSkill}.projectId`, scope.projectId)
        .whereNull(`${TableName.AgentVaultSkill}.sessionId`)
        .join(TableName.AgentVaultSkillVersion, latestVersion);
      const { accessBundleIds, grantedSkillIds } = scope;
      if (accessBundleIds) {
        void listedQuery.where((reached) => {
          void reached
            .whereExists(
              conn(TableName.AgentVaultAccessBundleSkill)
                .whereRaw("??.?? = ??.??", [
                  TableName.AgentVaultAccessBundleSkill,
                  "skillId",
                  TableName.AgentVaultSkill,
                  "id"
                ])
                .whereIn(`${TableName.AgentVaultAccessBundleSkill}.accessBundleId`, accessBundleIds)
                .select(db.raw("1"))
            )
            .orWhereIn(`${TableName.AgentVaultSkill}.id`, grantedSkillIds ?? []);
        });
      }
      const listedRows = (await listedQuery.select(
        ...skillColumns,
        db.raw("NULL::uuid AS ??", ["accessBundleId"]),
        db.raw("NULL::text AS ??", ["accessBundleName"])
      )) as unknown as TResolveSkillRow[];

      const throughBundleIds = new Set(throughBundle.map((row) => row.id));
      return [...throughBundle, ...listedRows.filter((row) => !throughBundleIds.has(row.id))].sort((a, b) =>
        a.name < b.name ? -1 : 1
      );
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault session skills" });
    }
  };

  // The session's bundles the actor can still reach, in the order they were minted with, whether or not they hold a
  // service.
  const findReachableBundles = async (
    { onPrimary, ...scope }: TResolveScope & TResolveReadOptions,
    tx?: Knex
  ): Promise<{ id: string; name: string }[]> => {
    if (scope.accessBundleIds?.length === 0) return [];
    try {
      return (await reachableSessionBundles(tx || (onPrimary ? db : db.replicaNode()), scope)
        .select(
          db.ref("id").withSchema(TableName.AgentVaultAccessBundle),
          db.ref("name").withSchema(TableName.AgentVaultAccessBundle)
        )
        .orderBy(`${TableName.AgentVaultSessionAccessBundle}.position`, "asc")) as { id: string; name: string }[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find reachable agent vault session bundles" });
    }
  };

  // The hooks the session's services use, as they are now, so an edit to a hook reaches the session on the next poll.
  // Kept to the session's project.
  const findHooks = async ({
    hookIds,
    projectId,
    onPrimary
  }: { hookIds: string[]; projectId: string } & TResolveReadOptions): Promise<TResolveHookRow[]> => {
    if (!hookIds.length) return [];
    try {
      return (await (onPrimary ? db : db.replicaNode())(TableName.AgentVaultHook)
        .where({ projectId })
        .whereIn("id", [...new Set(hookIds)])
        .select("id", "name", "url", "encryptedSecret")) as TResolveHookRow[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault hooks for resolve" });
    }
  };

  // In the order they were written, which is the order they were sent in.
  const findSessionMetadata = async ({
    sessionId,
    onPrimary
  }: { sessionId: string } & TResolveReadOptions): Promise<Record<string, string>> => {
    try {
      const rows = (await (onPrimary ? db : db.replicaNode())(TableName.ResourceMetadata)
        .where({ agentVaultSessionId: sessionId })
        .orderBy([
          { column: "createdAt", order: "asc" },
          { column: "id", order: "asc" }
        ])
        .select("key", "value")) as { key: string; value: string | null }[];
      return Object.fromEntries(rows.map((row) => [row.key, row.value ?? ""]));
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault session metadata" });
    }
  };

  // What an MCP gateway can serve to an app: every MCP service, and a PostgreSQL or CockroachDB service only while it is
  // available through MCP gateways. Both queries below apply it, so a service granted directly can't skip the setting.
  const whereServedThroughMcpGateways = (query: Knex.QueryBuilder) =>
    query.where(function servedThroughMcpGateways(this: Knex.QueryBuilder) {
      void this.where(`${TableName.AgentVaultService}.type`, AgentVaultServiceType.Mcp).orWhere(
        function availableDatabase(this: Knex.QueryBuilder) {
          void this.whereIn(`${TableName.AgentVaultService}.type`, AGENT_VAULT_MCP_GATEWAY_TOOL_SERVICE_TYPES).where(
            `${TableName.AgentVaultService}.availableThroughMcpGateways`,
            true
          );
        }
      );
    });

  /**
   * What an MCP session with serviceScope 'all' reaches, read live: every service an MCP gateway can serve
   * (`whereServedThroughMcpGateways`) of the project for an owner who reaches every bundle (accessBundleIds null), with
   * no bundle named, otherwise those in the bundles they reach and the ones granted to them directly. One row per
   * service, credited to its first reached bundle by name so the same service always reports the same bundle; a service
   * reached only by a direct grant names no bundle. Empty reach is nothing, never everything.
   */
  const findOwnerServices = async (
    {
      projectId,
      accessBundleIds,
      grantedServiceIds,
      serviceId,
      onPrimary
    }: { projectId: string; serviceId?: string } & TAgentVaultServiceReach & TResolveReadOptions,
    tx?: Knex
  ): Promise<TResolveServiceRow[]> => {
    if (accessBundleIds?.length === 0 && !grantedServiceIds?.length) return [];
    try {
      const conn = tx || (onPrimary ? db : db.replicaNode());
      const query = whereServedThroughMcpGateways(
        conn(TableName.AgentVaultService).where(`${TableName.AgentVaultService}.projectId`, projectId)
      ).whereNull(`${TableName.AgentVaultService}.sessionId`);
      if (serviceId) void query.where(`${TableName.AgentVaultService}.id`, serviceId);
      const serviceColumns = SERVICE_COLUMNS.map((column) => db.ref(column).withSchema(TableName.AgentVaultService));

      // An admin reaches every service by role, not through a bundle: naming one that happens to hold the service would
      // credit it in logs with access it didn't grant.
      if (!accessBundleIds) {
        void query.select(
          ...serviceColumns,
          db.raw("NULL::uuid AS ??", ["accessBundleId"]),
          db.raw("NULL::text AS ??", ["accessBundleName"])
        );
      } else {
        void query
          .join(
            TableName.AgentVaultAccessBundleService,
            `${TableName.AgentVaultAccessBundleService}.serviceId`,
            `${TableName.AgentVaultService}.id`
          )
          .join(TableName.AgentVaultAccessBundle, function joinProjectBundle(this: Knex.JoinClause) {
            this.on(
              `${TableName.AgentVaultAccessBundle}.id`,
              `${TableName.AgentVaultAccessBundleService}.accessBundleId`
            ).andOn(`${TableName.AgentVaultAccessBundle}.projectId`, `${TableName.AgentVaultService}.projectId`);
          })
          .whereIn(`${TableName.AgentVaultAccessBundle}.id`, accessBundleIds)
          .distinctOn(`${TableName.AgentVaultService}.id`)
          .select(
            ...serviceColumns,
            db.ref("id").withSchema(TableName.AgentVaultAccessBundle).as("accessBundleId"),
            db.ref("name").withSchema(TableName.AgentVaultAccessBundle).as("accessBundleName")
          )
          .orderBy(`${TableName.AgentVaultService}.id`, "asc")
          .orderBy(`${TableName.AgentVaultAccessBundle}.name`, "asc");
      }

      const throughBundle = (accessBundleIds?.length === 0 ? [] : await query) as unknown as Omit<
        TResolveServiceRow,
        "position"
      >[];
      const throughBundleIds = new Set(throughBundle.map((row) => row.id));
      const grantedOnlyIds = accessBundleIds
        ? (grantedServiceIds ?? []).filter((id) => !throughBundleIds.has(id) && (!serviceId || id === serviceId))
        : [];
      const grantedOnly = grantedOnlyIds.length
        ? ((await whereServedThroughMcpGateways(
            conn(TableName.AgentVaultService).where(`${TableName.AgentVaultService}.projectId`, projectId)
          )
            .whereNull(`${TableName.AgentVaultService}.sessionId`)
            .whereIn(`${TableName.AgentVaultService}.id`, grantedOnlyIds)
            .select(
              ...serviceColumns,
              db.raw("NULL::uuid AS ??", ["accessBundleId"]),
              db.raw("NULL::text AS ??", ["accessBundleName"])
            )) as unknown as Omit<TResolveServiceRow, "position">[])
        : [];

      return [...throughBundle, ...grantedOnly]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((row, position) => ({ ...row, accessBundleId: row.accessBundleId ?? null, position }));
    } catch (error) {
      throw new DatabaseError({ error, name: "Find agent vault owner services" });
    }
  };

  return {
    findOwnerServices,
    findResolvableServices,
    findServiceOverrides,
    findSessionSkills,
    findReachableBundles,
    findHooks,
    findSessionMetadata
  };
};
