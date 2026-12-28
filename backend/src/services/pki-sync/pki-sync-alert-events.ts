import crypto from "node:crypto";

import { Knex } from "knex";
import { v5 as uuidv5 } from "uuid";
import { z } from "zod";

import { TEventEmitter } from "@app/lib/knex/event-emitter";
import {
  CERT_MANAGER_APPLICATION_RESOURCE_TYPE,
  CertificateApplicationAlertEvent
} from "@app/services/certificate/certificate-alert-events";
import { TProjectDALFactory } from "@app/services/project/project-dal";

import { PkiSyncAction, PkiSyncFailureKind } from "./pki-sync-enums";

export const CERT_MANAGER_PKI_SYNC_RESOURCE_TYPE = "cert-manager.certificate-sync";

export enum PkiSyncAlertEvent {
  Failed = "cert-manager.certificate-sync.failed"
}

export const PkiSyncFailedPayloadSchema = z.object({
  action: z.nativeEnum(PkiSyncAction),
  failureKind: z.nativeEnum(PkiSyncFailureKind),
  failureMessage: z.string().nullish(),
  attemptedAt: z.coerce.date()
});

type TPkiSyncFailedEventInput = {
  projectId: string;
  applicationId?: string | null;
  syncId: string;
  action: PkiSyncAction;
  failureKind: PkiSyncFailureKind;
  failureMessage?: string | null;
  attemptedAt: Date;
  dedupKey?: string;
};

const PKI_SYNC_FAILED_EVENT_NAMESPACE = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";

const stableFailureEventId = (dedupKey: string): string =>
  uuidv5(`pki-sync-failed:${dedupKey}`, PKI_SYNC_FAILED_EVENT_NAMESPACE);

export const emitPkiSyncFailed = async (
  eventEmitter: TEventEmitter,
  projectDAL: Pick<TProjectDALFactory, "findById">,
  {
    projectId,
    applicationId,
    syncId,
    action,
    failureKind,
    failureMessage,
    attemptedAt,
    dedupKey
  }: TPkiSyncFailedEventInput,
  tx: Knex
): Promise<void> => {
  const resolvedOrgId = (await projectDAL.findById(projectId, tx))?.orgId;
  if (!resolvedOrgId) return;

  await eventEmitter.emit(
    [
      {
        id: dedupKey ? stableFailureEventId(dedupKey) : crypto.randomUUID(),
        type: CertificateApplicationAlertEvent.SyncFailed,
        data: {
          orgId: resolvedOrgId,
          projectId,
          resourceType: CERT_MANAGER_APPLICATION_RESOURCE_TYPE,
          resourceId: applicationId ?? null,
          targetIds: [syncId],
          action,
          failureKind,
          failureMessage: failureMessage ? failureMessage.toWellFormed() : null,
          attemptedAt: attemptedAt.toISOString()
        }
      }
    ],
    tx
  );
};
