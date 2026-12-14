import { TConnectionAccessService } from "@app/domains/platform/app-connections/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { TScepEnrollmentConfigDALFactory } from "@app/services/enrollment-config/scep-enrollment-config-dal";

import { TScepDynamicChallengeDALFactory } from "../pki-scep-dynamic-challenge-dal";

export type ScepValidationContext = {
  challengePassword: string;
  transactionId: string;
  csrDer: Buffer;
  scepConfigId: string;
  validationConnectionId?: string | null;
};

export type ScepValidationResult = { allowed: true } | { allowed: false; error?: string };

export type ScepIssuedContext = {
  transactionId: string;
  csrDer: Buffer;
  certificateDer: Buffer;
  validationConnectionId?: string | null;
};

export type ScepFailureContext = {
  transactionId: string;
  csrDer: Buffer;
  error?: string;
  validationConnectionId?: string | null;
};

type TScepValidationHandlerBase = {
  supportsPendingIssuance: boolean;
  validateRequest(ctx: ScepValidationContext): Promise<ScepValidationResult>;
  reportFailure?(ctx: ScepFailureContext): Promise<void>;
};

export type IScepValidationHandler = TScepValidationHandlerBase &
  (
    | { requiresIssuanceNotification: false; reportIssued?: (ctx: ScepIssuedContext) => Promise<void> }
    | { requiresIssuanceNotification: true; reportIssued: (ctx: ScepIssuedContext) => Promise<void> }
  );

export type TScepValidationHandlerDeps = {
  scepEnrollmentConfigDAL: Pick<TScepEnrollmentConfigDALFactory, "findById">;
  scepDynamicChallengeDAL: Pick<TScepDynamicChallengeDALFactory, "consumeByHash">;
  connectionAccessService: Pick<TConnectionAccessService, "findById" | "reveal" | "saveRefreshedCredentials">;
  keyStore: Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiry">;
  kmsDataKeyService: TKmsDataKeyService;
};
