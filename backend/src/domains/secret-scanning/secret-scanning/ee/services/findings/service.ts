import type { TActorContext } from "@app/domains/lib/actor-context";
import type { TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  ProjectPermissionSecretScanningFindingActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { isUserPrincipal } from "@app/lib/auth/principal";

import { Finding } from "../../models/finding";
import { SecretScanningFindingStatus } from "../../models/secret-scanning-enums";
import type {
  TFindingFilter,
  TFindingLocation,
  TFindingStore,
  TFindingWithDetails,
  TSecretScanningPermissionService,
  TSecretScanningTransactionRunner
} from "../dependencies";
import { assertSecretScanningOnPlan } from "../helpers/assert-secret-scanning-on-plan";

export type TListFindingsInput = { actor: TActorContext; projectId: string; filter: TFindingFilter };

export type TListFindingLocationsInput = {
  actor: TActorContext;
  findingId: string;
  resourceId?: string;
  offset: number;
  limit: number;
};

export type TUpdateFindingInput = {
  actor: TActorContext;
  findingId: string;
  status?: SecretScanningFindingStatus;
  triageComment?: string | null;
};

export type TUpdatedFinding = {
  finding: TFindingWithDetails;
  projectId: string;
  // Undefined when the status stayed the same.
  previousStatus?: SecretScanningFindingStatus;
};

export type TFindingsService = {
  // Reading findings doesn't check the plan, so an org that downgrades can still see what was found.
  countUnresolvedFindings(input: { actor: TActorContext; projectId: string }): Promise<number>;
  listFindings(input: TListFindingsInput): Promise<{ findings: TFindingWithDetails[]; totalCount: number }>;
  listFindingLocations(input: TListFindingLocationsInput): Promise<{
    locations: (TFindingLocation & { resourceName: string })[];
    totalCount: number;
    finding: TFindingWithDetails;
  }>;
  // One transaction per finding, so a batch that fails part way keeps the ones already saved.
  updateFinding(input: TUpdateFindingInput): Promise<TUpdatedFinding>;
};

export class FindingsService implements TFindingsService {
  constructor(
    private readonly findingStore: Pick<
      TFindingStore,
      "countByProjectId" | "searchByProjectId" | "findByIdWithDetails" | "listLocations"
    >,
    private readonly transactionRunner: TSecretScanningTransactionRunner,
    private readonly permissionService: TSecretScanningPermissionService,
    private readonly licenseService: Pick<TLicenseService, "getPlan">
  ) {}

  async countUnresolvedFindings({ actor, projectId }: { actor: TActorContext; projectId: string }): Promise<number> {
    await this.assertPermission({ actor, projectId, action: ProjectPermissionSecretScanningFindingActions.Read });

    return this.findingStore.countByProjectId({ projectId, status: SecretScanningFindingStatus.Unresolved });
  }

  async listFindings({
    actor,
    projectId,
    filter
  }: TListFindingsInput): Promise<{ findings: TFindingWithDetails[]; totalCount: number }> {
    await this.assertPermission({ actor, projectId, action: ProjectPermissionSecretScanningFindingActions.Read });

    return this.findingStore.searchByProjectId({ projectId, filter });
  }

  async listFindingLocations({ actor, findingId, resourceId, offset, limit }: TListFindingLocationsInput): Promise<{
    locations: (TFindingLocation & { resourceName: string })[];
    totalCount: number;
    finding: TFindingWithDetails;
  }> {
    const finding = await this.findAuthorizedFinding({
      actor,
      findingId,
      action: ProjectPermissionSecretScanningFindingActions.Read
    });

    const { locations, totalCount } = await this.findingStore.listLocations({ findingId, resourceId, offset, limit });

    return { locations, totalCount, finding };
  }

  async updateFinding({ actor, findingId, status, triageComment }: TUpdateFindingInput): Promise<TUpdatedFinding> {
    await assertSecretScanningOnPlan(this.licenseService, {
      orgId: actor.org.id,
      attempt: "update Secret Scanning Findings"
    });

    const { projectId } = await this.findAuthorizedFinding({
      actor,
      findingId,
      action: ProjectPermissionSecretScanningFindingActions.Update
    });

    const now = new Date();
    return this.transactionRunner.run(async ({ stores: { findingStore } }) => {
      const current = await findingStore.findByIdOrLocationIdForUpdate(findingId);
      if (!current) throw Finding.notFound(findingId);

      const { changes, previousStatus } = current.triage(
        { status, triageComment, userId: isUserPrincipal(actor.principal) ? actor.principal.id : null },
        now
      );
      await findingStore.saveTriage([current.id], changes);

      // Read back in the same transaction: a replica may not have the write yet.
      const finding = await findingStore.findByIdWithDetails(current.id);
      if (!finding) throw Finding.notFound(findingId);

      return { finding, projectId, previousStatus };
    });
  }

  private async findAuthorizedFinding({
    actor,
    findingId,
    action
  }: {
    actor: TActorContext;
    findingId: string;
    action: ProjectPermissionSecretScanningFindingActions;
  }): Promise<TFindingWithDetails> {
    const finding = await this.findingStore.findByIdWithDetails(findingId);
    if (!finding) throw Finding.notFound(findingId);

    await this.assertPermission({ actor, projectId: finding.projectId, action });

    return finding;
  }

  private async assertPermission({
    actor,
    projectId,
    action
  }: {
    actor: TActorContext;
    projectId: string;
    action: ProjectPermissionSecretScanningFindingActions;
  }): Promise<void> {
    const permission = await this.permissionService.getSecretScanningPermission({ actor, projectId });
    permission.assert({ action, subject: ProjectPermissionSub.SecretScanningFindings });
  }
}
