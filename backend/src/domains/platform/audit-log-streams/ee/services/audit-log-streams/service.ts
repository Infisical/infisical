import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError, StateConflictError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { Plan, PlanFeature, PlanLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionAuditLogsActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";

import type { TAuditStreamActivityPolicy } from "../../../ce/services/dependencies";
import { AuditLogStream, LogProvider, StreamMode, TAuditLogStreamRecord } from "../../models/audit-log-stream";
import { StreamFilters, TStreamFiltersRecord } from "../../models/stream-filters";
import type {
  TAuditLogStreamsStores,
  TAuditLogStreamStore,
  TLogStreamCredentials,
  TLogStreamProviderClients,
  TLogStreamProviderOption,
  TStreamCredentialCipher
} from "../dependencies";

// A stream with its credentials decrypted. The router's response schema masks the write-only ones.
export type TAuditLogStreamView = Omit<TAuditLogStreamRecord, "encryptedCredentials" | "provider"> & {
  provider: LogProvider;
  credentials: TLogStreamCredentials;
};

// A changed stream, and its destination's host for the audit log.
export type TChangedAuditLogStream = { auditLogStream: TAuditLogStreamView; destinationHost: string };

export type TCreateAuditLogStreamInput = {
  actor: TActorContext;
  provider: LogProvider;
  credentials: TLogStreamCredentials;
  // Omitted or null: every product's logs and no session activity.
  filters?: TStreamFiltersRecord | null;
};

export type TAuditLogStreamRef = {
  actor: TActorContext;
  logStreamId: string;
  provider: LogProvider;
};

export type TUpdateAuditLogStreamInput = TAuditLogStreamRef & {
  credentials: TLogStreamCredentials;
  streamMode?: StreamMode;
  // Omitted leaves the stored filters; null clears them.
  filters?: TStreamFiltersRecord | null;
};

export type TAuditLogStreamsService = {
  create(input: TCreateAuditLogStreamInput): Promise<TChangedAuditLogStream>;
  updateById(input: TUpdateAuditLogStreamInput): Promise<TChangedAuditLogStream>;
  deleteById(input: TAuditLogStreamRef): Promise<TChangedAuditLogStream>;
  getById(input: TAuditLogStreamRef): Promise<TAuditLogStreamView>;
  list(actor: TActorContext): Promise<TAuditLogStreamView[]>;
  listProviderOptions(): TLogStreamProviderOption[];
};

const toView = (stream: AuditLogStream, credentials: TLogStreamCredentials): TAuditLogStreamView => {
  const { encryptedCredentials, ...record } = stream.toJSON();
  return { ...record, provider: stream.provider, credentials };
};

const streamNotFound = (logStreamId: string) =>
  new EntityNotFoundError({ message: `Audit Log Stream with ID '${logStreamId}' not found` });

export class AuditLogStreamsService implements TAuditLogStreamsService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TAuditLogStreamsStores>,
    private readonly auditLogStreamStore: TAuditLogStreamStore,
    private readonly logStreamProviderClients: TLogStreamProviderClients,
    private readonly streamCredentialCipher: TStreamCredentialCipher,
    private readonly licenseService: TLicenseService,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly auditStreamActivityPolicy: TAuditStreamActivityPolicy
  ) {}

  async create({ actor, provider, credentials, filters }: TCreateAuditLogStreamInput): Promise<TChangedAuditLogStream> {
    const plan = await this.assertPlanIncludesStreams(actor, "create");
    await this.assertOrgPermission(actor, OrgPermissionAuditLogsActions.Edit);
    if (StreamFilters.restore(filters).receivesSessionActivity) {
      await this.auditStreamActivityPolicy.assertCanConfigure(actor);
    }

    const streams = await this.auditLogStreamStore.listByOrg(actor.org.id);
    if (plan.exceeds(PlanLimit.AuditLogStreams, streams.length)) {
      throw new RuleViolationError({
        message: "Failed to create Audit Log Stream: Plan limit reached. Contact Infisical to increase quota."
      });
    }

    const validatedCredentials = await this.logStreamProviderClients[provider].validateCredentials(credentials);
    const encryptedCredentials = await this.streamCredentialCipher.encrypt(actor.org.id, validatedCredentials);
    const stream = await this.transactionRunner.run(({ stores }) =>
      stores.auditLogStreamStore.insert(
        AuditLogStream.create({ orgId: actor.org.id, provider, encryptedCredentials, filters: filters ?? null })
      )
    );
    return this.toChanged(stream, validatedCredentials);
  }

  async updateById({
    actor,
    logStreamId,
    provider,
    credentials,
    streamMode,
    filters
  }: TUpdateAuditLogStreamInput): Promise<TChangedAuditLogStream> {
    await this.assertPlanIncludesStreams(actor, "update");
    // From the primary, since a replica that hasn't seen session activity turned on would skip the policy check.
    const stream = await this.findStream(logStreamId, { readFrom: ReadFrom.Primary });
    await this.assertOrgPermission(actor, OrgPermissionAuditLogsActions.Edit, stream.orgId);

    const checkedActivityPolicy =
      stream.filters.receivesSessionActivity || StreamFilters.restore(filters).receivesSessionActivity;
    if (checkedActivityPolicy) await this.auditStreamActivityPolicy.assertCanConfigure(actor);

    stream.assertProvider(provider);
    stream.assertModeChange(streamMode);

    const client = this.logStreamProviderClients[provider];
    const restoredCredentials = client.restoreMaskedValues
      ? await client.restoreMaskedValues(credentials, () => this.decryptCredentials(stream))
      : credentials;
    const validatedCredentials = await client.validateCredentials(restoredCredentials);
    const encryptedCredentials = await this.streamCredentialCipher.encrypt(stream.orgId, validatedCredentials);

    const updated = await this.transactionRunner.run(async ({ stores }) => {
      // Re-checked under the row lock, so session activity turned on during the credential test never reaches a
      // destination the policy did not approve.
      const current = await stores.auditLogStreamStore.findByIdForUpdate(logStreamId);
      if (!current) throw streamNotFound(logStreamId);
      if (!checkedActivityPolicy && current.filters.receivesSessionActivity) {
        throw new StateConflictError({
          message:
            "PAM session activity was turned on for this log stream while you were updating it. Reload the stream and try again."
        });
      }

      const result = await stores.auditLogStreamStore.update(logStreamId, {
        encryptedCredentials,
        streamMode,
        filters
      });
      if (!result) throw streamNotFound(logStreamId);
      return result;
    });
    return this.toChanged(updated, validatedCredentials);
  }

  async deleteById({ actor, logStreamId, provider }: TAuditLogStreamRef): Promise<TChangedAuditLogStream> {
    const stream = await this.findStream(logStreamId);
    await this.assertOrgPermission(actor, OrgPermissionAuditLogsActions.Edit, stream.orgId);
    stream.assertProvider(provider);

    const deleted = await this.transactionRunner.run(({ stores }) =>
      stores.auditLogStreamStore.deleteById(logStreamId)
    );
    if (!deleted) throw new Error(`Audit Log Stream with ID '${logStreamId}' was deleted while it was being deleted`);
    return this.toChanged(deleted, await this.decryptCredentials(deleted));
  }

  async getById({ actor, logStreamId, provider }: TAuditLogStreamRef): Promise<TAuditLogStreamView> {
    const stream = await this.auditLogStreamStore.findById(logStreamId);
    if (!stream) throw new EntityNotFoundError({ message: `Audit log stream with ID '${logStreamId}' not found` });
    await this.assertOrgPermission(actor, OrgPermissionAuditLogsActions.Read, stream.orgId);
    stream.assertProvider(provider);
    return toView(stream, await this.decryptCredentials(stream));
  }

  async list(actor: TActorContext): Promise<TAuditLogStreamView[]> {
    await this.assertOrgPermission(actor, OrgPermissionAuditLogsActions.Read);
    const streams = await this.auditLogStreamStore.listByOrg(actor.org.id);
    return Promise.all(streams.map(async (stream) => toView(stream, await this.decryptCredentials(stream))));
  }

  listProviderOptions(): TLogStreamProviderOption[] {
    return Object.values(this.logStreamProviderClients)
      .map((client) => client.option)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  private async assertPlanIncludesStreams(actor: TActorContext, action: "create" | "update"): Promise<Plan> {
    const plan = await this.licenseService.getPlan(actor.org.id);
    plan.assert(
      PlanFeature.AuditLogStreams,
      `Failed to ${action} Audit Log Stream: Plan restriction. Upgrade plan to continue.`
    );
    return plan;
  }

  private async assertOrgPermission(
    actor: TActorContext,
    action: OrgPermissionAuditLogsActions,
    orgId?: string
  ): Promise<void> {
    const permission = await this.orgPermissionService.getOrgPermission({ actor, orgId });
    permission.assert({ action, subject: OrgPermissionSubjects.AuditLogStreams });
  }

  private async findStream(logStreamId: string, options?: TReadOptions): Promise<AuditLogStream> {
    const stream = await this.auditLogStreamStore.findById(logStreamId, options);
    if (!stream) throw streamNotFound(logStreamId);
    return stream;
  }

  private decryptCredentials(stream: AuditLogStream): Promise<TLogStreamCredentials> {
    return this.streamCredentialCipher.decrypt(stream.orgId, stream.encryptedCredentials);
  }

  private toChanged(stream: AuditLogStream, credentials: TLogStreamCredentials): TChangedAuditLogStream {
    return {
      auditLogStream: toView(stream, credentials),
      destinationHost: this.logStreamProviderClients[stream.provider].destinationHost(credentials)
    };
  }
}
