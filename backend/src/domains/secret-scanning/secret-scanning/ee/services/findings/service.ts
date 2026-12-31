import type { TActorContext } from "@app/domains/lib/actor-context";

import type { SecretScanningFindingStatus } from "../../models/secret-scanning-enums";
import type { TFindingFilter, TFindingLocation, TFindingWithDetails } from "../dependencies";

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
