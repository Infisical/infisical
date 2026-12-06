import { TActorContext } from "@app/domains/lib/actor-context";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import {
  OrgPermissionMemberActions,
  OrgPermissionSubjects,
  TOrganizationsService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";

import { SecretsActivation, TSecretsActivationStage, TSecretsActivationTimes } from "../../models/secrets-activation";
import { TSecretsActivationStores, TUserStore } from "../dependencies";

export type TSecretsActivationStatus = {
  shouldShowActivation: boolean;
  stage: TSecretsActivationStage | null;
  activation: TSecretsActivationTimes | null;
};

export type TSecretsActivationService = {
  // Whether the UI shows the member-invite banner and with which message. Each call moves the user's nudges along.
  checkStatus(input: { actor: TActorContext }): Promise<TSecretsActivationStatus>;
};

export type TSecretsActivationConfig = {
  // SECRETS_ACTIVATION_ORG_MAX_AGE_MONTHS and SECRETS_ACTIVATION_ORG_MAX_MEMBERS: an org older and larger than both
  // gets no banner.
  orgMaxAgeMonths: number;
  orgMaxMembers: number;
};

const NO_ACTIVATION: TSecretsActivationStatus = { shouldShowActivation: false, stage: null, activation: null };

const MEMBER_PAGE_SIZE = 100;

export class SecretsActivationService implements TSecretsActivationService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TSecretsActivationStores>,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly organizationsService: TOrganizationsService,
    private readonly membershipService: Pick<
      TMembershipService,
      "countAcceptedUserMembers" | "pageAcceptedUserMemberIds"
    >,
    private readonly userStore: Pick<TUserStore, "listByIds">,
    private readonly config: TSecretsActivationConfig
  ) {}

  async checkStatus({ actor }: { actor: TActorContext }): Promise<TSecretsActivationStatus> {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    if (!permission.can({ action: OrgPermissionMemberActions.Create, subject: OrgPermissionSubjects.Member })) {
      return NO_ACTIVATION;
    }

    const userId = actor.principal.id;
    const orgId = actor.org.id;
    const createdAt = await this.organizationsService.findCreatedAt(orgId);
    if (!createdAt) return NO_ACTIVATION;

    const ageCutoff = new Date();
    ageCutoff.setMonth(ageCutoff.getMonth() - this.config.orgMaxAgeMonths);
    if (createdAt.getTime() < ageCutoff.getTime() && (await this.hasAtLeastMembers(orgId, this.config.orgMaxMembers))) {
      return NO_ACTIVATION;
    }

    return this.transactionRunner.run(async ({ stores }) => {
      const existing = await stores.secretsActivationStore.findForUpdate({ userId, orgId });
      if (!existing) {
        const created = await stores.secretsActivationStore.upsert(SecretsActivation.start({ userId, orgId }));
        return { shouldShowActivation: true, stage: "FIRST_SECRET" as const, activation: created.times };
      }

      const stage = existing.advance();
      if (!stage) return { shouldShowActivation: false, stage: null, activation: existing.times };
      const saved = await stores.secretsActivationStore.save(existing);
      return { shouldShowActivation: true, stage, activation: saved.times };
    });
  }

  // Accepted, active, non-ghost users with a direct membership. Ghosts are few, so paging stops soon after the
  // threshold instead of reading every member of a large org.
  private async hasAtLeastMembers(orgId: string, threshold: number): Promise<boolean> {
    if (threshold <= 0) return true;
    if ((await this.membershipService.countAcceptedUserMembers(orgId)) < threshold) return false;

    let found = 0;
    let afterUserId: string | undefined;
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      const userIds = await this.membershipService.pageAcceptedUserMemberIds({
        orgId,
        afterUserId,
        limit: MEMBER_PAGE_SIZE
      });
      // eslint-disable-next-line no-await-in-loop
      found += (await this.userStore.listByIds(userIds)).length;
      if (found >= threshold) return true;
      if (userIds.length < MEMBER_PAGE_SIZE) return false;
      afterUserId = userIds[userIds.length - 1];
    }
  }
}
