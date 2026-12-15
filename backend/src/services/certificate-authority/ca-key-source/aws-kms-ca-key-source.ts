import {
  CreateAliasCommand,
  CreateKeyCommand,
  GetPublicKeyCommand,
  KeySpec,
  KeyUsageType,
  KMSClient,
  MessageType,
  ScheduleKeyDeletionCommand,
  SignCommand,
  SigningAlgorithmSpec
} from "@aws-sdk/client-kms";
import { AsnConvert } from "@peculiar/asn1-schema";
import { SubjectPublicKeyInfo } from "@peculiar/asn1-x509";
import RE2 from "re2";

import { ProjectType } from "@app/db/schemas";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import { CustomAWSHasher } from "@app/lib/aws/hashing";
import { keyAlgorithmToAlgCfg } from "@app/lib/certificates/x509-fns";
import { crypto } from "@app/lib/crypto/cryptography";
import {
  buildCompositePublicKeySpki,
  COMPOSITE_COMBINATIONS,
  isCompositeAlgorithm,
  isPqcAlgorithm,
  splitCompositePublicKeySpki
} from "@app/lib/crypto/pqc";
import { bufferToArrayBuffer } from "@app/lib/csr/pkcs11-algorithm-map";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { asNonSharedBuffer } from "@app/lib/fn";
import { logger } from "@app/lib/logger";
import { alphaNumericNanoId } from "@app/lib/nanoid";
import { retryWithBackoff } from "@app/lib/retry";
import { TAppConnectionDALFactory } from "@app/services/app-connection/app-connection-dal";
import { AppConnection, AWSRegion } from "@app/services/app-connection/app-connection-enums";
import { decryptAppConnection } from "@app/services/app-connection/app-connection-fns";
import { TAppConnectionServiceFactory } from "@app/services/app-connection/app-connection-service";
import { getAwsConnectionConfig } from "@app/services/app-connection/aws/aws-connection-fns";
import { TAwsConnection } from "@app/services/app-connection/aws/aws-connection-types";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";
import { TProjectDALFactory } from "@app/services/project/project-dal";

import {
  algorithmHashName,
  buildCompositeExternalCaSigner,
  buildExternalCaSigner,
  buildPqcExternalCaSigner,
  createEphemeralKeyCache
} from "../ca-signer";
import {
  AWS_KMS_COMPOSITE_CLASSICAL_KEYS,
  AWS_KMS_KEY_SPEC_BY_ALGORITHM,
  computeMlDsaExternalMu,
  parseAwsKmsKeyArnRegion,
  resolveAwsKmsDigestSigning,
  toAwsKmsError
} from "./aws-kms-ca-key-source-fns";
import { AWS_KMS_REQUIRED_SIGNATURE_ALGORITHMS } from "./ca-key-source-fns";
import { TExternalCaKeyInput, TExternalCaKeyProvider } from "./ca-key-source-types";

const AWS_KMS_KEY_DELETION_WINDOW_DAYS = 30;
const PENDING_DELETION_PATTERN = new RE2("pending deletion", "i");
const KEY_RELEASE_RETRIES = 2;
const KEY_RELEASE_RETRY_DELAY_MS = 500;

type TAwsKmsCaKeySourceDep = {
  appConnectionDAL: Pick<TAppConnectionDALFactory, "findById">;
  appConnectionService: Pick<TAppConnectionServiceFactory, "validateAppConnectionUsageById">;
  kmsDataKeyService: TKmsDataKeyService;
  instanceConfigService: TInstanceConfigService;
  projectDAL: Pick<TProjectDALFactory, "findById">;
  licenseService: TLicenseService;
};

const requireAwsKmsInput = (input: TExternalCaKeyInput) => {
  if (!input.appConnectionId || !input.region) {
    throw new BadRequestError({
      message: "An AWS connection and region are required when the key source is AWS KMS."
    });
  }
  return { appConnectionId: input.appConnectionId, region: input.region };
};

export const awsKmsCaKeySourceFactory = ({
  appConnectionDAL,
  appConnectionService,
  kmsDataKeyService,
  instanceConfigService,
  projectDAL,
  licenseService
}: TAwsKmsCaKeySourceDep): TExternalCaKeyProvider => {
  const ephemeralKeys = createEphemeralKeyCache();

  const $getKmsClient = async (appConnectionId: string, region: string) => {
    const appConnection = await appConnectionDAL.findById(appConnectionId);
    if (!appConnection) {
      throw new NotFoundError({ message: `AWS connection with ID '${appConnectionId}' not found` });
    }
    if (appConnection.app !== AppConnection.AWS) {
      throw new BadRequestError({ message: `App connection with ID '${appConnectionId}' is not an AWS connection` });
    }

    const decryptedConnection = (await decryptAppConnection(appConnection, kmsDataKeyService)) as TAwsConnection;
    const awsConfig = await getAwsConnectionConfig(
      { ...decryptedConnection, projectType: ProjectType.CertificateManager },
      instanceConfigService,
      region as AWSRegion
    );

    return new KMSClient({
      sha256: CustomAWSHasher,
      useFipsEndpoint: crypto.isFipsModeEnabled(),
      credentials: awsConfig.credentials,
      region: awsConfig.region
    });
  };

  const $scheduleKeyDeletion = async (client: KMSClient, keyArn: string) => {
    try {
      await client.send(
        new ScheduleKeyDeletionCommand({ KeyId: keyArn, PendingWindowInDays: AWS_KMS_KEY_DELETION_WINDOW_DAYS })
      );
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "KMSInvalidStateException" &&
        PENDING_DELETION_PATTERN.test(error.message)
      ) {
        return;
      }
      throw toAwsKmsError(error, `schedule the deletion of '${keyArn}'`);
    }
  };

  const $releaseUnusedKey = (client: KMSClient, keyArn: string) =>
    $scheduleKeyDeletion(client, keyArn).catch((deletionError: unknown) => {
      logger.error(deletionError, `Failed to schedule deletion of unused AWS KMS CA key [keyArn=${keyArn}]`);
    });

  const $createSigningKey = async (client: KMSClient, keySpec: KeySpec | undefined, caName: string) => {
    let keyArn: string | undefined;
    try {
      const created = await client.send(
        new CreateKeyCommand({
          KeySpec: keySpec,
          KeyUsage: KeyUsageType.SIGN_VERIFY,
          Description: `Infisical certificate authority signing key: ${caName}`,
          Tags: [
            { TagKey: "author", TagValue: "infisical" },
            { TagKey: "purpose", TagValue: "certificate-authority" }
          ]
        })
      );
      keyArn = created.KeyMetadata?.Arn;
    } catch (error) {
      throw toAwsKmsError(error, "create the CA signing key");
    }
    if (!keyArn) throw new BadRequestError({ message: "AWS KMS did not return an ARN for the new signing key." });

    try {
      const { PublicKey: publicKeySpki } = await client.send(new GetPublicKeyCommand({ KeyId: keyArn }));
      if (!publicKeySpki) {
        throw new BadRequestError({ message: `AWS KMS did not return a public key for '${keyArn}'.` });
      }
      await client
        .send(
          new CreateAliasCommand({
            AliasName: `alias/infisical-ca-${caName}-${alphaNumericNanoId(5)}`,
            TargetKeyId: keyArn
          })
        )
        .catch((aliasError: unknown) => {
          logger.warn(aliasError, `Failed to create alias for AWS KMS CA key [keyArn=${keyArn}]`);
        });
      return { keyArn, publicKeySpki: Buffer.from(publicKeySpki) };
    } catch (error) {
      await $releaseUnusedKey(client, keyArn);
      throw toAwsKmsError(error, `read the public key of '${keyArn}'`);
    }
  };

  const $sign = async (
    client: KMSClient,
    keyArn: string,
    message: Buffer,
    messageType: MessageType,
    signingAlgorithm: SigningAlgorithmSpec
  ) => {
    try {
      const { Signature } = await client.send(
        new SignCommand({
          KeyId: keyArn,
          Message: message,
          MessageType: messageType,
          SigningAlgorithm: signingAlgorithm
        })
      );
      if (!Signature) throw new BadRequestError({ message: `AWS KMS returned no signature for '${keyArn}'.` });
      return Buffer.from(Signature);
    } catch (error) {
      throw toAwsKmsError(error, `sign with '${keyArn}'`);
    }
  };

  return {
    displayName: "AWS KMS",
    supportedKeyAlgorithms: [
      ...(Object.keys(AWS_KMS_KEY_SPEC_BY_ALGORITHM) as CertKeyAlgorithm[]),
      ...(Object.keys(COMPOSITE_COMBINATIONS) as CertKeyAlgorithm[])
    ],

    assertCanUse: async ({ actor, projectId, input }) => {
      const { appConnectionId } = requireAwsKmsInput(input);
      await appConnectionService.validateAppConnectionUsageById(
        AppConnection.AWS,
        { connectionId: appConnectionId, projectId },
        actor
      );
    },

    createKey: async ({ projectId, caName, keyAlgorithm, input }) => {
      const { appConnectionId, region } = requireAwsKmsInput(input);

      const project = await projectDAL.findById(projectId);
      if (!project) throw new NotFoundError({ message: `Project with ID '${projectId}' not found` });
      const plan = await licenseService.getPlan(project.orgId);
      if (!plan.has(PlanFeature.PkiAwsKmsSigning)) {
        throw new BadRequestError({
          message:
            "Failed to create certificate authority with an AWS KMS key due to plan restriction. Upgrade plan to use AWS KMS-backed certificate authorities."
        });
      }

      const client = await $getKmsClient(appConnectionId, region);

      if (isCompositeAlgorithm(keyAlgorithm)) {
        const combination = COMPOSITE_COMBINATIONS[keyAlgorithm];
        const mlDsaKey = await $createSigningKey(
          client,
          AWS_KMS_KEY_SPEC_BY_ALGORITHM[combination.mlDsa.algorithm],
          caName
        );
        const createdKeyArns = [mlDsaKey.keyArn];
        try {
          const classicalKey = await $createSigningKey(
            client,
            AWS_KMS_COMPOSITE_CLASSICAL_KEYS[combination.classical].keySpec,
            caName
          );
          createdKeyArns.push(classicalKey.keyArn);
          return {
            appConnectionId,
            externalKeyId: classicalKey.keyArn,
            postQuantumExternalKeyId: mlDsaKey.keyArn,
            publicKeySpki: buildCompositePublicKeySpki(combination, mlDsaKey.publicKeySpki, classicalKey.publicKeySpki)
          };
        } catch (error) {
          await Promise.all(createdKeyArns.map((keyArn) => $releaseUnusedKey(client, keyArn)));
          throw error;
        }
      }

      const { keyArn, publicKeySpki } = await $createSigningKey(
        client,
        AWS_KMS_KEY_SPEC_BY_ALGORITHM[keyAlgorithm],
        caName
      );
      return { appConnectionId, externalKeyId: keyArn, publicKeySpki };
    },

    buildSigner: async ({ keyAlgorithm, reference, signatureAlgorithm }) => {
      const { appConnectionId, externalKeyId: keyArn, publicKeySpki } = reference;
      if (!appConnectionId || !keyArn || !publicKeySpki) {
        throw new BadRequestError({
          message: "AWS KMS-backed CA secret is missing its AWS connection, key ARN, or public key"
        });
      }

      if (isCompositeAlgorithm(keyAlgorithm)) {
        const { postQuantumExternalKeyId: mlDsaKeyArn } = reference;
        if (!mlDsaKeyArn) {
          throw new BadRequestError({
            message: "AWS KMS-backed composite CA secret is missing the key ARN of its ML-DSA key"
          });
        }
        const combination = COMPOSITE_COMBINATIONS[keyAlgorithm];
        const { mlDsaPublicKey } = splitCompositePublicKeySpki(combination, publicKeySpki);
        const classicalSigningAlgorithm = AWS_KMS_COMPOSITE_CLASSICAL_KEYS[combination.classical].signingAlgorithm;
        const compositeClient = await $getKmsClient(appConnectionId, parseAwsKmsKeyArnRegion(keyArn));

        return buildCompositeExternalCaSigner({
          combination,
          publicKeySpki,
          ephemeralKeys,
          signers: {
            signMlDsa: (messageRepresentative, context) =>
              $sign(
                compositeClient,
                mlDsaKeyArn,
                computeMlDsaExternalMu(mlDsaPublicKey, messageRepresentative, Buffer.from(context, "ascii")),
                MessageType.EXTERNAL_MU,
                SigningAlgorithmSpec.ML_DSA_SHAKE_256
              ),
            signClassical: (messageRepresentative) =>
              $sign(compositeClient, keyArn, messageRepresentative, MessageType.RAW, classicalSigningAlgorithm)
          }
        });
      }

      let client: KMSClient | undefined;
      const sign = async (message: Buffer, messageType: MessageType, signingAlgorithm: SigningAlgorithmSpec) => {
        client ??= await $getKmsClient(appConnectionId, parseAwsKmsKeyArnRegion(keyArn));
        return bufferToArrayBuffer(await $sign(client, keyArn, message, messageType, signingAlgorithm));
      };

      const keyAlgCfg = keyAlgorithmToAlgCfg(keyAlgorithm);

      if (isPqcAlgorithm(keyAlgorithm)) {
        const rawPublicKey = new Uint8Array(AsnConvert.parse(publicKeySpki, SubjectPublicKeyInfo).subjectPublicKey);

        return buildPqcExternalCaSigner({
          keyAlgCfg,
          publicKeySpki,
          ephemeralKeys,
          signTbs: (tbs) =>
            sign(
              computeMlDsaExternalMu(rawPublicKey, tbs),
              MessageType.EXTERNAL_MU,
              SigningAlgorithmSpec.ML_DSA_SHAKE_256
            )
        });
      }

      const hash = (signatureAlgorithm && algorithmHashName(signatureAlgorithm)) || keyAlgCfg.hash;
      const { signingAlgorithmSpec, nodeHash } = resolveAwsKmsDigestSigning(keyAlgorithm, hash);
      const certSigningAlgorithm = { name: keyAlgCfg.name, hash } as Algorithm;
      const ephemeralKeyParams = { ...keyAlgCfg, hash } as RsaHashedKeyGenParams;

      const caPublicKey = await crypto.nativeCrypto.subtle.importKey(
        "spki",
        asNonSharedBuffer(publicKeySpki),
        keyAlgCfg,
        true,
        ["verify"]
      );

      return buildExternalCaSigner({
        caPublicKey,
        signingAlgorithm: certSigningAlgorithm,
        generateEphemeralKey: () =>
          ephemeralKeys(ephemeralKeyParams, () =>
            crypto.nativeCrypto.subtle.generateKey(ephemeralKeyParams, true, ["sign", "verify"])
          ),
        signTbs: (tbs) =>
          sign(crypto.nativeCrypto.createHash(nodeHash).update(tbs).digest(), MessageType.DIGEST, signingAlgorithmSpec)
      });
    },

    requiredSignatureAlgorithm: (keyAlgorithm) => AWS_KMS_REQUIRED_SIGNATURE_ALGORITHMS[keyAlgorithm],

    describeKey: async ({ reference }) => {
      const { appConnectionId, externalKeyId: keyArn } = reference;
      const appConnection = appConnectionId ? await appConnectionDAL.findById(appConnectionId) : undefined;
      return {
        appConnectionId: appConnectionId ?? undefined,
        appConnectionName: appConnection?.name,
        externalKeyId: keyArn ?? undefined,
        postQuantumExternalKeyId: reference.postQuantumExternalKeyId ?? undefined,
        region: keyArn ? parseAwsKmsKeyArnRegion(keyArn) : undefined
      };
    },

    prepareKeyRelease: async ({ reference }) => {
      const { appConnectionId, externalKeyId: keyArn, postQuantumExternalKeyId: mlDsaKeyArn } = reference;
      if (!appConnectionId || !keyArn) return async () => {};

      const client = await $getKmsClient(appConnectionId, parseAwsKmsKeyArnRegion(keyArn));
      return async () => {
        const keyArns = mlDsaKeyArn ? [keyArn, mlDsaKeyArn] : [keyArn];
        const results = await Promise.allSettled(
          keyArns.map((arn) =>
            retryWithBackoff(() => $scheduleKeyDeletion(client, arn), KEY_RELEASE_RETRIES, KEY_RELEASE_RETRY_DELAY_MS)
          )
        );
        const failures = results.flatMap((result, index) =>
          result.status === "rejected" ? [{ arn: keyArns[index], error: result.reason as unknown }] : []
        );
        if (failures.length) {
          throw new Error(
            `AWS KMS keys still active after the CA was deleted, schedule their deletion in AWS: ${failures
              .map(({ arn, error }) => `${arn} (${error instanceof Error ? error.message : String(error)})`)
              .join("; ")}`
          );
        }
      };
    }
  };
};
