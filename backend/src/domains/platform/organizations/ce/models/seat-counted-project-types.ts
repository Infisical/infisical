import { ProjectType } from "@app/db/schemas";

// Billable = org member in a Secret Manager/KMS project or in no project at all (direct or via a group).
// Actors only in PAM, PKI etc. don't count.
export const SEAT_COUNTED_PROJECT_TYPES: readonly string[] = [ProjectType.SecretManager, ProjectType.KMS];

export const isSeatCountedProjectType = (type: string) => SEAT_COUNTED_PROJECT_TYPES.includes(type);
