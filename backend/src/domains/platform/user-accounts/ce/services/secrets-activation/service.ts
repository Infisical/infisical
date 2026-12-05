import { TActorContext } from "@app/domains/lib/actor-context";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import {
  OrgPermissionMemberActions,
  OrgPermissionSubjects,
  TOrganizationsService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";

import { SecretsActivation, TSecretsActivationStage, TSecretsActivationTimes } from "../../models/secrets-activation";
import { TSecretsActivationStores } from "../dependencies";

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

export class SecretsActivationService implements TSecretsActivationService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TSecretsActivationStores>,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly organizationsService: TOrganizationsService,
    private readonly config: TSecretsActivationConfig
  ) {}

  async checkStatus({ actor }: { actor: TActorContext }): Promise<TSecretsActivationStatus> {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    if (!permission.can({ action: OrgPermissionMemberActions.Create, subject: OrgPermissionSubjects.Member })) {
      return NO_ACTIVATION;
    }

    const userId = actor.principal.id;
    const orgId = actor.org.id;
    const org = await this.organizationsService.findAgeAndMemberCount(orgId);
    if (!org) return NO_ACTIVATION;

    const ageCutoff = new Date();
    ageCutoff.setMonth(ageCutoff.getMonth() - this.config.orgMaxAgeMonths);
    if (org.createdAt.getTime() < ageCutoff.getTime() && org.memberCount >= this.config.orgMaxMembers) {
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
}
