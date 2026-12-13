import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { AuthenticationRefusedError, EntityNotFoundError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { ProjectPermissionIacSettingsActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";

import { IacRun, IacRunKind, IacRunTrigger } from "../../models/iac-run";
import { IacVcsConnection, TIacVcsEvent } from "../../models/iac-vcs-connection";
import { iacProjectLock, TIacCipher, TIacRunStore, TIacStores, TIacVcsConnectionStore } from "../dependencies";
import { TIacPermissionService } from "../permission/service";
import { TIacRunService } from "../run/service";

type TProjectInput = { actor: TActorContext; projectId: string };

type TVcsSettings = {
  appConnectionId: string;
  repository: string;
  branch: string;
  triggerPaths: string[];
  speculativePlansEnabled: boolean;
  postPlanComments: boolean;
};

export type TIacVcsConnectionService = {
  findConnection(input: TProjectInput): Promise<IacVcsConnection | null>;
  // Saves the settings. The caller registers the webhook with the returned secret and then calls recordWebhook; the
  // repository is never called from here.
  saveConnection(
    input: TProjectInput & TVcsSettings
  ): Promise<{ connection: IacVcsConnection; webhookSecret: string; previous: IacVcsConnection | null }>;
  recordWebhook(input: { projectId: string; webhookId: string }): Promise<void>;
  deleteConnection(input: TProjectInput): Promise<IacVcsConnection>;
  // Without a permission check, for the caller that fetches source and reports run outcomes.
  findConnectionForProject(projectId: string): Promise<IacVcsConnection | null>;
  // Refuses an event for no known connection, for a route to call before it reads the event's body.
  assertWebhookTarget(connectionId: string): Promise<void>;
  // Checks the signature against the connection's secret, then starts the run the event calls for, if any.
  receiveWebhook(input: {
    connectionId: string;
    signature: string | undefined;
    rawBody: Buffer;
    // Built from the body only after the signature is checked.
    toEvent: () => TIacVcsEvent | null;
    // Whether the pushed commit is still the head of its branch, asked of the provider.
    isBranchHead: (connection: IacVcsConnection, push: { branch: string; commitSha: string }) => Promise<boolean>;
  }): Promise<IacRun | null>;
};

export class IacVcsConnectionService implements TIacVcsConnectionService {
  constructor(
    private readonly vcsConnectionStore: TIacVcsConnectionStore,
    private readonly runStore: TIacRunStore,
    private readonly transactionRunner: TTransactionRunner<TIacStores>,
    private readonly permissionService: TIacPermissionService,
    private readonly runService: TIacRunService,
    private readonly cipher: TIacCipher
  ) {}

  async findConnection({ actor, projectId }: TProjectInput): Promise<IacVcsConnection | null> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacSettingsActions.Read, subject: ProjectPermissionSub.IacSettings });
    return this.vcsConnectionStore.findByProjectId(projectId);
  }

  async saveConnection({ actor, projectId, ...settings }: TProjectInput & TVcsSettings) {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacSettingsActions.Edit, subject: ProjectPermissionSub.IacSettings });

    const webhookSecret = randomBytes(32).toString("hex");
    const encryptedWebhookSecret = await this.cipher.encrypt(projectId, Buffer.from(webhookSecret, "utf8"));
    const existing = await this.vcsConnectionStore.findByProjectId(projectId);
    const existingSecret = existing
      ? (await this.cipher.decrypt(projectId, existing.encryptedWebhookSecret)).toString("utf8")
      : null;

    return this.transactionRunner.run(async ({ stores }) => {
      await stores.locks.acquire(iacProjectLock(projectId));
      const current = await stores.vcsConnectionStore.findByProjectId(projectId);
      // Connected or removed by someone else since the read above: start over rather than guess which secret holds.
      if ((current?.id ?? null) !== (existing?.id ?? null)) {
        throw new EntityNotFoundError({ message: "The repository connection changed. Try again." });
      }
      if (!current) {
        const connection = IacVcsConnection.create({ projectId, encryptedWebhookSecret, ...settings });
        await stores.vcsConnectionStore.insert(connection);
        return { connection, webhookSecret, previous: null };
      }
      const previous = IacVcsConnection.restore(current.toJSON());
      current.update(settings);
      await stores.vcsConnectionStore.save(current);
      return { connection: current, webhookSecret: existingSecret as string, previous };
    });
  }

  async recordWebhook({ projectId, webhookId }: { projectId: string; webhookId: string }): Promise<void> {
    await this.transactionRunner.run(async ({ stores }) => {
      await stores.locks.acquire(iacProjectLock(projectId));
      const connection = await stores.vcsConnectionStore.findByProjectId(projectId);
      if (!connection) return;
      connection.recordWebhook(webhookId);
      await stores.vcsConnectionStore.save(connection);
    });
  }

  async deleteConnection({ actor, projectId }: TProjectInput): Promise<IacVcsConnection> {
    const permission = await this.permissionService.getIacPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionIacSettingsActions.Edit, subject: ProjectPermissionSub.IacSettings });
    const connection = await this.vcsConnectionStore.findByProjectId(projectId);
    if (!connection) throw new EntityNotFoundError({ message: "This project has no repository connected" });
    await this.vcsConnectionStore.delete(connection);
    return connection;
  }

  async assertWebhookTarget(connectionId: string): Promise<void> {
    const connection = await this.vcsConnectionStore.findById(connectionId);
    if (!connection) throw new AuthenticationRefusedError({ message: "Invalid webhook signature" });
  }

  findConnectionForProject(projectId: string): Promise<IacVcsConnection | null> {
    return this.vcsConnectionStore.findByProjectId(projectId);
  }

  async receiveWebhook({
    connectionId,
    signature,
    rawBody,
    toEvent,
    isBranchHead
  }: Parameters<TIacVcsConnectionService["receiveWebhook"]>[0]): Promise<IacRun | null> {
    const connection = await this.vcsConnectionStore.findById(connectionId);
    // An unknown connection and a bad signature are refused alike, so the endpoint does not reveal which ids exist.
    const refusal = new AuthenticationRefusedError({ message: "Invalid webhook signature" });
    if (!connection || !signature) throw refusal;
    const secret = await this.cipher.decrypt(connection.projectId, connection.encryptedWebhookSecret);
    const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`);
    const actual = Buffer.from(signature);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw refusal;

    const event = toEvent();
    if (!event || !connection.tracks(event.repository)) return null;

    if (event.kind === "push") {
      if (!connection.matchesPush(event)) return null;
      // Deliveries can arrive out of order or be redelivered. Applying an older commit after a newer one would
      // roll the infrastructure back, so only the branch's current head runs.
      if (!(await isBranchHead(connection, event))) return null;
      return this.queueOnce({
        projectId: connection.projectId,
        kind: IacRunKind.PlanAndApply,
        trigger: IacRunTrigger.VcsPush,
        message: event.message.split("\n")[0].slice(0, 512),
        branch: event.branch,
        commitSha: event.commitSha
      });
    }
    if (!connection.matchesPullRequest(event)) return null;
    return this.queueOnce({
      projectId: connection.projectId,
      kind: IacRunKind.Speculative,
      trigger: IacRunTrigger.PullRequest,
      message: event.title.slice(0, 512),
      branch: event.headBranch,
      commitSha: event.headSha,
      pullRequestNumber: event.number
    });
  }

  private async queueOnce(input: {
    projectId: string;
    kind: IacRunKind;
    trigger: IacRunTrigger;
    message: string;
    branch: string;
    commitSha: string;
    pullRequestNumber?: number;
  }): Promise<IacRun | null> {
    const duplicate = await this.runStore.findActiveForCommit(input);
    if (duplicate) return null;
    return this.runService.queueRun({ ...input, createdByUserId: null });
  }
}
