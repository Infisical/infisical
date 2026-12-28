import { TAppConnectionCredentialRotations, TAppConnections } from "@app/db/schemas";

import { AppConnection, TAppConnectionRecord } from "../models/app-connection";
import { AppConnectionProvider } from "../models/app-connection-enums";
import {
  AppConnectionCredentialRotationStatus,
  AppConnectionCredentialRotationStrategy
} from "../models/credential-rotation/app-connection-credential-rotation-enums";
import { CredentialRotation } from "../models/credential-rotation/credential-rotation";
import { RotationSchedule } from "../models/credential-rotation/rotation-schedule";

const toRecord = (row: TAppConnections): TAppConnectionRecord => ({
  id: row.id,
  name: row.name,
  description: row.description ?? null,
  app: row.app as AppConnectionProvider,
  method: row.method,
  encryptedCredentials: row.encryptedCredentials,
  encryptedConfiguration: row.encryptedConfiguration ?? null,
  version: row.version,
  orgId: row.orgId,
  projectId: row.projectId ?? null,
  gatewayId: row.gatewayId ?? null,
  gatewayPoolId: row.gatewayPoolId ?? null,
  isPlatformManagedCredentials: row.isPlatformManagedCredentials ?? null,
  isAutoRotationEnabled: row.isAutoRotationEnabled,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt
});

export const connectionFromRow = (row: TAppConnections) => AppConnection.restore(toRecord(row));

// A stored schedule that doesn't parse can't be run or shown, so every read treats its rotation as absent.
export const rotationFromRow = (row: TAppConnectionCredentialRotations): CredentialRotation | null => {
  const rotateAtUtc = RotationSchedule.parseRotateAtUtc(row.rotateAtUtc);
  if (!rotateAtUtc) return null;
  return CredentialRotation.restore({
    ...row,
    strategy: row.strategy as AppConnectionCredentialRotationStrategy,
    rotateAtUtc,
    rotationStatus: row.rotationStatus as AppConnectionCredentialRotationStatus,
    lastRotationAttemptedAt: row.lastRotationAttemptedAt ?? null,
    lastRotatedAt: row.lastRotatedAt ?? null,
    encryptedLastRotationMessage: row.encryptedLastRotationMessage ?? null,
    lastRotationJobId: row.lastRotationJobId ?? null,
    nextRotationAt: row.nextRotationAt ?? null
  });
};
