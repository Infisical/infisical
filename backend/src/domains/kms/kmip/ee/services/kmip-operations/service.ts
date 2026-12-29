import slugify from "@sindresorhus/slugify";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { KmsKeyUsage, TKmsKeyDetails, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import { SymmetricKeyAlgorithm } from "@app/lib/crypto/cipher";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { hasPostgresErrorCode } from "@app/lib/errors/postgres";
import { KmipOperationType, recordKmipOperationMetric } from "@app/lib/telemetry/metrics";

import { KmipCertificateSerial } from "../../models/kmip-certificate-serial";
import { KmipPermission } from "../../models/kmip-client";
import { TKmipClientCertificateStore, TKmipClientStore, TKmipServerCertificateStore } from "../dependencies";
import { assertKmipProxyAccess } from "../helpers/assert-kmip-proxy-access";

// The KMIP client a KMIP server says it is acting for.
type TKmipCaller = {
  actor: TActorContext;
  projectId: string;
  clientId: string;
};

type TKmipObjectInput = TKmipCaller & { id: string };

type TKmipObjectAttributes = {
  id: string;
  algorithm: string;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
  kmipMetadata: Record<string, unknown>;
};

export type TKmipOperationService = {
  // Refuses a client outside the caller's org, and certificates this org did not issue to that server and client.
  verifySession(
    input: TKmipCaller & {
      clientCertificateSerialNumber: string;
      serverCertificateSerialNumber: string;
    }
  ): Promise<{ clientName: string }>;
  create(input: TKmipCaller & { algorithm: SymmetricKeyAlgorithm }): Promise<TKmsKeyDetails>;
  get(input: TKmipObjectInput): Promise<TKmipObjectAttributes & { value: string }>;
  getAttributes(input: TKmipObjectInput): Promise<TKmipObjectAttributes>;
  activate(input: TKmipObjectInput): Promise<{ id: string; isActive: boolean }>;
  revoke(input: TKmipObjectInput): Promise<{ id: string; updatedAt: Date }>;
  destroy(input: TKmipObjectInput): Promise<TKmsKeyDetails>;
  locate(input: TKmipCaller): Promise<(TKmipObjectAttributes & { name: string })[]>;
  register(
    input: TKmipCaller & {
      key: string;
      name: string;
      algorithm: SymmetricKeyAlgorithm;
      kmipMetadata?: Record<string, unknown> | null;
    }
  ): Promise<TKmsKeyDetails>;
};

const attributesOf = (key: TKmsKeyDetails, algorithm: string | undefined): TKmipObjectAttributes => ({
  id: key.id,
  algorithm: algorithm as string,
  isActive: !key.isDisabled,
  createdAt: key.createdAt,
  updatedAt: key.updatedAt,
  kmipMetadata: key.kmipMetadata as Record<string, unknown>
});

export class KmipOperationService implements TKmipOperationService {
  constructor(
    private readonly kmipClientStore: TKmipClientStore,
    private readonly kmipClientCertificateStore: TKmipClientCertificateStore,
    private readonly kmipServerCertificateStore: TKmipServerCertificateStore,
    private readonly kmsKeyService: TKmsKeyService,
    private readonly orgPermissionService: TOrgPermissionService
  ) {}

  async verifySession({
    actor,
    projectId,
    clientId,
    clientCertificateSerialNumber,
    serverCertificateSerialNumber
  }: Parameters<TKmipOperationService["verifySession"]>[0]) {
    const found = await this.kmipClientStore.findInProjectWithOrg({ id: clientId, projectId });
    if (!found) throw new EntityNotFoundError({ message: "KMIP client cannot be found." });

    const { kmipClient, orgId } = found;
    if (orgId !== actor.org.id) {
      throw new PermissionDeniedError({
        message: "Client specified in the request does not belong in the organization"
      });
    }

    // The client identity arrives in headers, so both presented certificates must be ones this org issued, and the
    // client one must belong to this client.
    const serverCertificate = await this.kmipServerCertificateStore.findInOrgBySerial({
      orgId: actor.org.id,
      serial: KmipCertificateSerial.fromPresented(serverCertificateSerialNumber)
    });
    if (!serverCertificate) throw new PermissionDeniedError({ message: "Invalid KMIP server certificate" });
    if (serverCertificate.isExpired()) {
      throw new PermissionDeniedError({ message: "KMIP server certificate has expired" });
    }

    const clientCertificate = await this.kmipClientCertificateStore.findBySerial(
      KmipCertificateSerial.fromPresented(clientCertificateSerialNumber)
    );
    if (!clientCertificate?.belongsTo(kmipClient.id)) {
      throw new PermissionDeniedError({ message: "Client certificate does not match the specified KMIP client" });
    }
    if (clientCertificate.isExpired()) {
      throw new PermissionDeniedError({ message: "Client certificate has expired" });
    }

    return { clientName: kmipClient.name };
  }

  async create({ algorithm, ...caller }: Parameters<TKmipOperationService["create"]>[0]) {
    await this.authorize(caller, KmipPermission.Create);

    const kmsKey = await this.kmsKeyService.generateKmsKey({
      encryptionAlgorithm: algorithm,
      orgId: caller.actor.org.id,
      projectId: caller.projectId,
      isReserved: false
    });

    KmipOperationService.recordOperation(KmipOperationType.CREATE, caller, kmsKey);
    return kmsKey;
  }

  async get({ id, ...caller }: TKmipObjectInput) {
    await this.authorize(caller, KmipPermission.Get);
    const { key, algorithm } = await this.loadManagedKey(id, caller.projectId, "get");

    const material = await this.kmsKeyService.getKeyMaterial({ kmsId: key.id });

    KmipOperationService.recordOperation(KmipOperationType.GET, caller, { id, name: key.name });
    return { ...attributesOf(key, algorithm), value: material.toString("base64") };
  }

  async getAttributes({ id, ...caller }: TKmipObjectInput) {
    await this.authorize(caller, KmipPermission.GetAttributes);
    const { key, algorithm } = await this.loadManagedKey(id, caller.projectId, "get");

    KmipOperationService.recordOperation(KmipOperationType.GET_ATTRIBUTES, caller, { id, name: key.name });
    return attributesOf(key, algorithm);
  }

  async activate({ id, ...caller }: TKmipObjectInput) {
    await this.authorize(caller, KmipPermission.Activate);
    const key = await this.requireKey(id, caller.projectId);

    // In KMIP a revoked object is deactivated for good, so activating it again is a lifecycle error, not a no-op.
    if (key.isDisabled) {
      throw new RuleViolationError({ message: `Key with ID ${id} is revoked and cannot be activated again` });
    }

    KmipOperationService.recordOperation(KmipOperationType.ACTIVATE, caller, { id, name: key.name });
    return { id: key.id, isActive: !key.isDisabled };
  }

  async revoke({ id, ...caller }: TKmipObjectInput) {
    await this.authorize(caller, KmipPermission.Revoke);
    const { key } = await this.loadManagedKey(id, caller.projectId, "revoke");

    const revoked = await this.kmsKeyService.updateKeyAttributes(key.id, { isDisabled: true });

    KmipOperationService.recordOperation(KmipOperationType.REVOKE, caller, { id, name: key.name });
    return { id: key.id, updatedAt: revoked.updatedAt };
  }

  async destroy({ id, ...caller }: TKmipObjectInput) {
    await this.authorize(caller, KmipPermission.Destroy);
    const { key, isDisabled } = await this.loadManagedKey(id, caller.projectId, "destroy");

    if (!isDisabled) throw new RuleViolationError({ message: "Cannot destroy active keys" });

    const deleted = await this.kmsKeyService.deleteKey(id);
    if (!deleted) {
      throw new RuleViolationError({
        message: `Key with ID ${id} has delete protection enabled. Disable delete protection on the key before destroying it.`
      });
    }

    KmipOperationService.recordOperation(KmipOperationType.DESTROY, caller, { id, name: key.name });
    return deleted;
  }

  async locate(caller: TKmipCaller) {
    await this.authorize(caller, KmipPermission.Locate);

    // KMIP here only handles symmetric keys, so sign-verify and MAC keys aren't KMIP objects.
    const keys = await this.kmsKeyService.findKeys({
      projectId: caller.projectId,
      isReserved: false,
      keyUsage: KmsKeyUsage.ENCRYPT_DECRYPT
    });
    const objects = keys
      .filter((key) => !key.isExternal)
      .map((key) => ({ ...attributesOf(key, key.encryptionAlgorithm), name: key.name }));

    KmipOperationService.recordOperation(KmipOperationType.LOCATE, caller);
    return objects;
  }

  async register({ key, name, algorithm, kmipMetadata, ...caller }: Parameters<TKmipOperationService["register"]>[0]) {
    await this.authorize(caller, KmipPermission.Register);

    let kmsKey: TKmsKeyDetails;
    try {
      kmsKey = await this.kmsKeyService.importKeyMaterial({
        name,
        key: Buffer.from(key, "base64"),
        algorithm,
        isReserved: false,
        projectId: caller.projectId,
        keyUsage: KmsKeyUsage.ENCRYPT_DECRYPT,
        orgId: caller.actor.org.id,
        kmipMetadata
      });
    } catch (err) {
      if (hasPostgresErrorCode(err, DatabaseErrorCode.UniqueViolation)) {
        // Names are stored as slugs, so name the slug the new key collided on rather than what the client sent.
        throw new RuleViolationError({
          message: `A key with the name "${slugify(name)}" already exists in this project`
        });
      }
      throw err;
    }

    KmipOperationService.recordOperation(KmipOperationType.REGISTER, caller, kmsKey);
    return kmsKey;
  }

  private async authorize({ actor, projectId, clientId }: TKmipCaller, permission: KmipPermission): Promise<void> {
    await assertKmipProxyAccess(this.orgPermissionService, actor);

    const kmipClient = await this.kmipClientStore.findInProject({ id: clientId, projectId });
    if (!kmipClient) throw new EntityNotFoundError({ message: `KMIP client with ID ${clientId} does not exist` });
    kmipClient.assertCan(permission);
  }

  private async requireKey(id: string, projectId: string): Promise<TKmsKeyDetails> {
    const [key] = await this.kmsKeyService.findKeys({ id, projectId, keyUsage: KmsKeyUsage.ENCRYPT_DECRYPT });
    if (!key) throw new EntityNotFoundError({ message: `Key with ID ${id} not found` });
    return key;
  }

  // A key KMIP may act on the material of: in the project, and neither Infisical's own nor held in an external KMS.
  private async loadManagedKey(id: string, projectId: string, verb: "get" | "destroy" | "revoke") {
    const key = await this.requireKey(id, projectId);
    if (key.isReserved) throw new RuleViolationError({ message: `Cannot ${verb} reserved keys` });

    const details = await this.kmsKeyService.findKeyById(id);
    if (!details) throw new EntityNotFoundError({ message: `Key with ID '${id}' not found` });
    if (details.isExternal) throw new RuleViolationError({ message: `Cannot ${verb} external keys` });

    return { key, algorithm: details.encryptionAlgorithm, isDisabled: details.isDisabled };
  }

  private static recordOperation(
    operationType: KmipOperationType,
    { actor, projectId, clientId }: TKmipCaller,
    object?: { id: string; name: string }
  ): void {
    recordKmipOperationMetric({
      operationType,
      orgId: actor.org.id,
      projectId,
      clientId,
      objectId: object?.id,
      objectName: object?.name
    });
  }
}
