import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { TableName } from "@app/db/schemas";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn/string";
import { ormify, selectAllTableCols } from "@app/lib/knex";
import {
  applyProcessedPermissionRulesToQuery,
  type ProcessedPermissionRules
} from "@app/lib/knex/permission-filter-utils";
import { CaType } from "@app/services/certificate-authority/certificate-authority-enums";
import { resolveCurrentCertificateStatus } from "@app/services/certificate/certificate-fns";
import { CertStatus } from "@app/services/certificate/certificate-types";

import {
  EnrollmentType,
  IssuerType,
  TCertificateProfile,
  TCertificateProfileCertificate,
  TCertificateProfileDefaults,
  TCertificateProfileInsert,
  TCertificateProfileUpdate,
  TCertificateProfileWithConfigs
} from "./certificate-profile-types";

export type TCertificateProfileDALFactory = ReturnType<typeof certificateProfileDALFactory>;

// DigiCert pins one product per CA, and that product constrains what a request may ask for
// (ssl_wildcard rejects a non-wildcard common name, for instance). Surface it so the request
// form can show which product it is ordering against.
const extractProductNameId = (externalCaType: unknown, configuration: unknown): string | undefined => {
  if (externalCaType !== CaType.DIGICERT || typeof configuration !== "object" || configuration === null) {
    return undefined;
  }

  const { productNameId } = configuration as { productNameId?: unknown };
  return typeof productNameId === "string" ? productNameId : undefined;
};

export const certificateProfileDALFactory = (db: TDbClient) => {
  const certificateProfileOrm = ormify(db, TableName.PkiCertificateProfile);

  const create = async (data: TCertificateProfileInsert, tx?: Knex): Promise<TCertificateProfile> => {
    try {
      const dataToInsert = {
        ...data,
        externalConfigs: data.externalConfigs ? JSON.stringify(data.externalConfigs) : null,
        defaults: data.defaults ? JSON.stringify(data.defaults) : null
      };

      const [insertedProfile] = await (tx || db)(TableName.PkiCertificateProfile).insert(dataToInsert).returning("*");

      return {
        ...insertedProfile,
        externalConfigs: insertedProfile.externalConfigs
          ? (JSON.parse(insertedProfile.externalConfigs) as Record<string, unknown>)
          : null,
        defaults: (insertedProfile.defaults as TCertificateProfileDefaults) ?? null
      } as TCertificateProfile;
    } catch (error) {
      throw new DatabaseError({ error, name: "Create certificate profile" });
    }
  };

  const updateById = async (id: string, data: TCertificateProfileUpdate, tx?: Knex): Promise<TCertificateProfile> => {
    try {
      const dataToUpdate: Partial<Record<string, unknown>> = {
        ...data
      };

      if (data.externalConfigs !== undefined) {
        dataToUpdate.externalConfigs = data.externalConfigs ? JSON.stringify(data.externalConfigs) : null;
      }

      if (data.defaults !== undefined) {
        dataToUpdate.defaults = data.defaults ? JSON.stringify(data.defaults) : null;
      }

      const [updatedProfile] = await (tx || db)(TableName.PkiCertificateProfile)
        .where({ id })
        .update(dataToUpdate)
        .returning("*");

      return {
        ...updatedProfile,
        externalConfigs: updatedProfile.externalConfigs
          ? (JSON.parse(updatedProfile.externalConfigs) as Record<string, unknown>)
          : null,
        defaults: (updatedProfile.defaults as TCertificateProfileDefaults) ?? null
      } as TCertificateProfile;
    } catch (error) {
      throw new DatabaseError({ error, name: "Update certificate profile" });
    }
  };

  const deleteById = async (id: string, tx?: Knex): Promise<TCertificateProfile | undefined> => {
    try {
      const [certificateProfile] = await (tx || db)(TableName.PkiCertificateProfile).where({ id }).del().returning("*");

      if (!certificateProfile) return undefined;

      return {
        ...certificateProfile,
        externalConfigs: certificateProfile.externalConfigs
          ? (JSON.parse(certificateProfile.externalConfigs) as Record<string, unknown>)
          : null,
        defaults: (certificateProfile.defaults as TCertificateProfileDefaults) ?? null
      } as TCertificateProfile;
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete certificate profile" });
    }
  };

  const findById = async (id: string, tx?: Knex): Promise<TCertificateProfile | undefined> => {
    try {
      const certificateProfile = await (tx || db)(TableName.PkiCertificateProfile).where({ id }).first();

      if (!certificateProfile) return undefined;

      return {
        ...certificateProfile,
        externalConfigs: certificateProfile.externalConfigs
          ? (JSON.parse(certificateProfile.externalConfigs) as Record<string, unknown>)
          : null,
        defaults: (certificateProfile.defaults as TCertificateProfileDefaults) ?? null
      } as TCertificateProfile;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find certificate profile by id" });
    }
  };

  const findByIdWithOwnerOrgId = async (
    id: string,
    tx?: Knex
  ): Promise<(TCertificateProfile & { ownerOrgId: string }) | undefined> => {
    try {
      const certificateProfile = (await (tx || db)(TableName.PkiCertificateProfile)
        .join(TableName.Project, `${TableName.PkiCertificateProfile}.projectId`, `${TableName.Project}.id`)
        .select(selectAllTableCols(TableName.PkiCertificateProfile))
        .select(db.ref("orgId").withSchema(TableName.Project).as("ownerOrgId"))
        .where(`${TableName.PkiCertificateProfile}.id`, id)
        .first()) as (TCertificateProfile & { ownerOrgId: string }) | undefined;
      return certificateProfile;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find certificate profile by id with owner org id" });
    }
  };

  const findByIdWithConfigs = async (id: string, tx?: Knex): Promise<TCertificateProfileWithConfigs | undefined> => {
    try {
      const query = (tx || db)(TableName.PkiCertificateProfile)
        .leftJoin(TableName.Project, `${TableName.PkiCertificateProfile}.projectId`, `${TableName.Project}.id`)
        .leftJoin(
          TableName.CertificateAuthority,
          `${TableName.PkiCertificateProfile}.caId`,
          `${TableName.CertificateAuthority}.id`
        )
        .leftJoin(
          TableName.ExternalCertificateAuthority,
          `${TableName.CertificateAuthority}.id`,
          `${TableName.ExternalCertificateAuthority}.caId`
        )
        .leftJoin(
          TableName.InternalCertificateAuthority,
          `${TableName.CertificateAuthority}.id`,
          `${TableName.InternalCertificateAuthority}.caId`
        )
        .leftJoin(
          TableName.PkiCertificatePolicy,
          `${TableName.PkiCertificateProfile}.certificatePolicyId`,
          `${TableName.PkiCertificatePolicy}.id`
        )
        .leftJoin(
          TableName.PkiEstEnrollmentConfig,
          `${TableName.PkiCertificateProfile}.estConfigId`,
          `${TableName.PkiEstEnrollmentConfig}.id`
        )
        .leftJoin(
          TableName.PkiApiEnrollmentConfig,
          `${TableName.PkiCertificateProfile}.apiConfigId`,
          `${TableName.PkiApiEnrollmentConfig}.id`
        )
        .leftJoin(
          TableName.PkiAcmeEnrollmentConfig,
          `${TableName.PkiCertificateProfile}.acmeConfigId`,
          `${TableName.PkiAcmeEnrollmentConfig}.id`
        )
        .leftJoin(
          TableName.PkiScepEnrollmentConfig,
          `${TableName.PkiCertificateProfile}.scepConfigId`,
          `${TableName.PkiScepEnrollmentConfig}.id`
        )
        .select(selectAllTableCols(TableName.PkiCertificateProfile))
        .select(
          db.ref("id").withSchema(TableName.Project).as("projectId"),
          db.ref("orgId").withSchema(TableName.Project).as("orgId"),
          db.ref("id").withSchema(TableName.CertificateAuthority).as("caId"),
          db.ref("projectId").withSchema(TableName.CertificateAuthority).as("caProjectId"),
          db.ref("status").withSchema(TableName.CertificateAuthority).as("caStatus"),
          db.ref("name").withSchema(TableName.CertificateAuthority).as("caName"),
          db.ref("id").withSchema(TableName.ExternalCertificateAuthority).as("externalCaId"),
          db.ref("type").withSchema(TableName.ExternalCertificateAuthority).as("externalCaType"),
          db.ref("configuration").withSchema(TableName.ExternalCertificateAuthority).as("externalCaConfiguration"),
          db.ref("keyAlgorithm").withSchema(TableName.InternalCertificateAuthority).as("internalCaKeyAlgorithm"),
          db.ref("id").withSchema(TableName.PkiCertificatePolicy).as("policyId"),
          db.ref("projectId").withSchema(TableName.PkiCertificatePolicy).as("policyProjectId"),
          db.ref("name").withSchema(TableName.PkiCertificatePolicy).as("policyName"),
          db.ref("description").withSchema(TableName.PkiCertificatePolicy).as("policyDescription"),
          db.ref("id").withSchema(TableName.PkiEstEnrollmentConfig).as("estConfigId"),
          db
            .ref("disableBootstrapCaValidation")
            .withSchema(TableName.PkiEstEnrollmentConfig)
            .as("estConfigDisableBootstrapCaValidation"),
          db.ref("hashedPassphrase").withSchema(TableName.PkiEstEnrollmentConfig).as("estConfigHashedPassphrase"),
          db.ref("encryptedCaChain").withSchema(TableName.PkiEstEnrollmentConfig).as("estConfigEncryptedCaChain"),
          db.ref("id").withSchema(TableName.PkiApiEnrollmentConfig).as("apiConfigId"),
          db.ref("autoRenew").withSchema(TableName.PkiApiEnrollmentConfig).as("apiConfigAutoRenew"),
          db.ref("renewBeforeDays").withSchema(TableName.PkiApiEnrollmentConfig).as("apiConfigRenewBeforeDays"),
          db.ref("id").withSchema(TableName.PkiAcmeEnrollmentConfig).as("acmeConfigId"),
          db.ref("encryptedEabSecret").withSchema(TableName.PkiAcmeEnrollmentConfig).as("acmeConfigEncryptedEabSecret"),
          db
            .ref("skipDnsOwnershipVerification")
            .withSchema(TableName.PkiAcmeEnrollmentConfig)
            .as("acmeConfigSkipDnsOwnershipVerification"),
          db.ref("skipEabBinding").withSchema(TableName.PkiAcmeEnrollmentConfig).as("acmeConfigSkipEabBinding"),
          db.ref("id").withSchema(TableName.PkiScepEnrollmentConfig).as("scepConfigDbId"),
          db.ref("raCertificate").withSchema(TableName.PkiScepEnrollmentConfig).as("scepConfigRaCertificate"),
          db.ref("raCertExpiresAt").withSchema(TableName.PkiScepEnrollmentConfig).as("scepConfigRaCertExpiresAt"),
          db
            .ref("includeCaCertInResponse")
            .withSchema(TableName.PkiScepEnrollmentConfig)
            .as("scepConfigIncludeCaCertInResponse"),
          db
            .ref("allowCertBasedRenewal")
            .withSchema(TableName.PkiScepEnrollmentConfig)
            .as("scepConfigAllowCertBasedRenewal"),
          db.ref("challengeType").withSchema(TableName.PkiScepEnrollmentConfig).as("scepConfigChallengeType"),
          db
            .ref("dynamicChallengeExpiryMinutes")
            .withSchema(TableName.PkiScepEnrollmentConfig)
            .as("scepConfigDynamicChallengeExpiryMinutes"),
          db
            .ref("dynamicChallengeMaxPending")
            .withSchema(TableName.PkiScepEnrollmentConfig)
            .as("scepConfigDynamicChallengeMaxPending")
        )
        .where(`${TableName.PkiCertificateProfile}.id`, id)
        .first();

      const result = await query;

      if (!result) return undefined;

      const estConfig =
        result.estConfigId && result.estConfigHashedPassphrase
          ? ({
              id: result.estConfigId,
              disableBootstrapCaValidation: !!result.estConfigDisableBootstrapCaValidation,
              passphrase: result.estConfigHashedPassphrase,
              caChain: result.estConfigEncryptedCaChain ? result.estConfigEncryptedCaChain.toString("utf8") : ""
            } as TCertificateProfileWithConfigs["estConfig"])
          : undefined;

      const apiConfig = result.apiConfigId
        ? ({
            id: result.apiConfigId,
            autoRenew: !!result.apiConfigAutoRenew,
            renewBeforeDays: result.apiConfigRenewBeforeDays || undefined
          } as TCertificateProfileWithConfigs["apiConfig"])
        : undefined;

      const acmeConfig = result.acmeConfigId
        ? ({
            id: result.acmeConfigId,
            encryptedEabSecret: result.acmeConfigEncryptedEabSecret,
            skipDnsOwnershipVerification: result.acmeConfigSkipDnsOwnershipVerification ?? false,
            skipEabBinding: result.acmeConfigSkipEabBinding ?? false
          } as TCertificateProfileWithConfigs["acmeConfig"])
        : undefined;

      const scepConfig = result.scepConfigDbId
        ? ({
            id: result.scepConfigDbId,
            raCertificatePem: result.scepConfigRaCertificate,
            raCertExpiresAt: result.scepConfigRaCertExpiresAt,
            includeCaCertInResponse: result.scepConfigIncludeCaCertInResponse ?? true,
            allowCertBasedRenewal: result.scepConfigAllowCertBasedRenewal ?? true,
            challengeType: result.scepConfigChallengeType,
            dynamicChallengeExpiryMinutes: result.scepConfigDynamicChallengeExpiryMinutes,
            dynamicChallengeMaxPending: result.scepConfigDynamicChallengeMaxPending
          } as TCertificateProfileWithConfigs["scepConfig"])
        : undefined;

      const certificateAuthority = result.caId
        ? ({
            id: result.caId,
            projectId: result.caProjectId,
            status: result.caStatus,
            name: result.caName,
            isExternal: !!result.externalCaId,
            externalType: result.externalCaType as string | undefined,
            productNameId: extractProductNameId(result.externalCaType, result.externalCaConfiguration),
            keyAlgorithm: result.internalCaKeyAlgorithm as string | null
          } as TCertificateProfileWithConfigs["certificateAuthority"])
        : undefined;

      const certificatePolicy =
        result.policyId && result.policyProjectId && result.policyName
          ? ({
              id: result.policyId,
              projectId: result.policyProjectId,
              name: result.policyName,
              description: result.policyDescription || undefined
            } as TCertificateProfileWithConfigs["certificatePolicy"])
          : undefined;

      const project = {
        id: result.projectId,
        orgId: result.orgId
      } as TCertificateProfileWithConfigs["project"];

      const transformedResult: TCertificateProfileWithConfigs = {
        id: result.id,
        projectId: result.projectId,
        caId: result.caId,
        certificatePolicyId: result.certificatePolicyId,
        slug: result.slug,
        description: result.description,
        enrollmentType: result.enrollmentType as EnrollmentType,
        issuerType: result.issuerType as IssuerType,
        estConfigId: result.estConfigId,
        apiConfigId: result.apiConfigId,
        acmeConfigId: result.acmeConfigId,
        scepConfigId: result.scepConfigId,
        externalConfigs: result.externalConfigs
          ? (JSON.parse(result.externalConfigs) as Record<string, unknown>)
          : null,
        defaults: (result.defaults as TCertificateProfileDefaults) ?? null,
        createdAt: result.createdAt,
        updatedAt: result.updatedAt,
        estConfig,
        apiConfig,
        acmeConfig,
        scepConfig,
        project,
        certificateAuthority,
        certificatePolicy
      };

      return transformedResult;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find certificate profile by id with configs" });
    }
  };

  const findBySlugAndProjectId = async (
    slug: string,
    projectId: string,
    tx?: Knex
  ): Promise<TCertificateProfile | undefined> => {
    try {
      const certificateProfile = (await (tx || db)(TableName.PkiCertificateProfile)
        .where({ slug, projectId })
        .first()) as TCertificateProfile | undefined;
      return certificateProfile;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find certificate profile by slug and project id" });
    }
  };

  const findByCaId = async (caId: string, tx?: Knex): Promise<Pick<TCertificateProfile, "id" | "slug">[]> => {
    try {
      const certificateProfiles = (await (tx || db)(TableName.PkiCertificateProfile)
        .where({ caId })
        .select("id", "slug")) as Pick<TCertificateProfile, "id" | "slug">[];
      return certificateProfiles;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find certificate profiles by ca id" });
    }
  };

  const findByProjectId = async (
    projectId: string,
    options: {
      offset?: number;
      limit?: number;
      search?: string;
      enrollmentType?: EnrollmentType;
      issuerType?: IssuerType;
      caId?: string;
      profileIds?: string[];
    } = {},
    processedRules?: ProcessedPermissionRules,
    tx?: Knex
  ): Promise<TCertificateProfile[] | TCertificateProfileWithConfigs[]> => {
    try {
      const { offset = 0, limit = 20, search, enrollmentType, issuerType, caId, profileIds } = options;

      let baseQuery = (tx || db)(TableName.PkiCertificateProfile).where(
        `${TableName.PkiCertificateProfile}.projectId`,
        projectId
      );

      if (profileIds) {
        baseQuery = baseQuery.whereIn(`${TableName.PkiCertificateProfile}.id`, profileIds);
      }

      if (search) {
        baseQuery = baseQuery.where((builder) => {
          void builder.where((qb) => {
            void qb
              .whereILike(`${TableName.PkiCertificateProfile}.slug`, `%${search}%`)
              .orWhereILike(`${TableName.PkiCertificateProfile}.description`, `%${search}%`);
          });
        });
      }

      if (enrollmentType) {
        baseQuery = baseQuery.where(`${TableName.PkiCertificateProfile}.enrollmentType`, enrollmentType);
      }

      if (caId) {
        baseQuery = baseQuery.where(`${TableName.PkiCertificateProfile}.caId`, caId);
      }

      if (issuerType) {
        baseQuery = baseQuery.where(`${TableName.PkiCertificateProfile}.issuerType`, issuerType);
      }

      let query = baseQuery
        .leftJoin(
          TableName.CertificateAuthority,
          `${TableName.PkiCertificateProfile}.caId`,
          `${TableName.CertificateAuthority}.id`
        )
        .leftJoin(
          TableName.ExternalCertificateAuthority,
          `${TableName.CertificateAuthority}.id`,
          `${TableName.ExternalCertificateAuthority}.caId`
        )
        .leftJoin(
          TableName.InternalCertificateAuthority,
          `${TableName.CertificateAuthority}.id`,
          `${TableName.InternalCertificateAuthority}.caId`
        )
        .leftJoin(
          TableName.PkiEstEnrollmentConfig,
          `${TableName.PkiCertificateProfile}.estConfigId`,
          `${TableName.PkiEstEnrollmentConfig}.id`
        )
        .leftJoin(
          TableName.PkiApiEnrollmentConfig,
          `${TableName.PkiCertificateProfile}.apiConfigId`,
          `${TableName.PkiApiEnrollmentConfig}.id`
        )
        .leftJoin(
          TableName.PkiAcmeEnrollmentConfig,
          `${TableName.PkiCertificateProfile}.acmeConfigId`,
          `${TableName.PkiAcmeEnrollmentConfig}.id`
        )
        .leftJoin(
          TableName.PkiScepEnrollmentConfig,
          `${TableName.PkiCertificateProfile}.scepConfigId`,
          `${TableName.PkiScepEnrollmentConfig}.id`
        )
        .select(selectAllTableCols(TableName.PkiCertificateProfile))
        .select(
          db.ref("id").withSchema(TableName.CertificateAuthority).as("caId"),
          db.ref("name").withSchema(TableName.CertificateAuthority).as("caName"),
          db.ref("status").withSchema(TableName.CertificateAuthority).as("caStatus"),
          db.ref("id").withSchema(TableName.ExternalCertificateAuthority).as("externalCaId"),
          db.ref("type").withSchema(TableName.ExternalCertificateAuthority).as("externalCaType"),
          db.ref("configuration").withSchema(TableName.ExternalCertificateAuthority).as("externalCaConfiguration"),
          db.ref("keyAlgorithm").withSchema(TableName.InternalCertificateAuthority).as("internalCaKeyAlgorithm"),
          db.ref("id").withSchema(TableName.PkiEstEnrollmentConfig).as("estId"),
          db
            .ref("disableBootstrapCaValidation")
            .withSchema(TableName.PkiEstEnrollmentConfig)
            .as("estDisableBootstrapCaValidation"),
          db.ref("hashedPassphrase").withSchema(TableName.PkiEstEnrollmentConfig).as("estHashedPassphrase"),
          db.ref("encryptedCaChain").withSchema(TableName.PkiEstEnrollmentConfig).as("estEncryptedCaChain"),
          db.ref("id").withSchema(TableName.PkiApiEnrollmentConfig).as("apiId"),
          db.ref("autoRenew").withSchema(TableName.PkiApiEnrollmentConfig).as("apiAutoRenew"),
          db.ref("renewBeforeDays").withSchema(TableName.PkiApiEnrollmentConfig).as("apiRenewBeforeDays"),
          db.ref("id").withSchema(TableName.PkiAcmeEnrollmentConfig).as("acmeId"),
          db
            .ref("skipDnsOwnershipVerification")
            .withSchema(TableName.PkiAcmeEnrollmentConfig)
            .as("acmeSkipDnsOwnershipVerification"),
          db.ref("skipEabBinding").withSchema(TableName.PkiAcmeEnrollmentConfig).as("acmeSkipEabBinding"),
          db.ref("id").withSchema(TableName.PkiScepEnrollmentConfig).as("scepId"),
          db.ref("raCertificate").withSchema(TableName.PkiScepEnrollmentConfig).as("scepRaCertificate"),
          db.ref("raCertExpiresAt").withSchema(TableName.PkiScepEnrollmentConfig).as("scepRaCertExpiresAt"),
          db
            .ref("includeCaCertInResponse")
            .withSchema(TableName.PkiScepEnrollmentConfig)
            .as("scepIncludeCaCertInResponse"),
          db.ref("allowCertBasedRenewal").withSchema(TableName.PkiScepEnrollmentConfig).as("scepAllowCertBasedRenewal"),
          db.ref("challengeType").withSchema(TableName.PkiScepEnrollmentConfig).as("scepChallengeType"),
          db
            .ref("dynamicChallengeExpiryMinutes")
            .withSchema(TableName.PkiScepEnrollmentConfig)
            .as("scepDynamicChallengeExpiryMinutes"),
          db
            .ref("dynamicChallengeMaxPending")
            .withSchema(TableName.PkiScepEnrollmentConfig)
            .as("scepDynamicChallengeMaxPending")
        );

      if (processedRules) {
        query = applyProcessedPermissionRulesToQuery(
          query,
          TableName.PkiCertificateProfile,
          processedRules
        ) as typeof query;
      }

      const results = (await query
        .orderBy(`${TableName.PkiCertificateProfile}.createdAt`, "desc")
        .offset(offset)
        .limit(limit)) as Record<string, unknown>[];

      return results.map((result: Record<string, unknown>) => {
        const estConfig =
          result.estId && result.estHashedPassphrase
            ? {
                id: result.estId as string,
                disableBootstrapCaValidation: !!result.estDisableBootstrapCaValidation,
                passphrase: result.estConfigHashedPassphrase,
                caChain: result.estEncryptedCaChain ? (result.estEncryptedCaChain as Buffer).toString("utf8") : ""
              }
            : undefined;

        const apiConfig = result.apiId
          ? {
              id: result.apiId as string,
              autoRenew: !!result.apiAutoRenew,
              renewBeforeDays: (result.apiRenewBeforeDays as number) || undefined
            }
          : undefined;

        const acmeConfig = result.acmeId
          ? {
              id: result.acmeId as string,
              skipDnsOwnershipVerification: !!result.acmeSkipDnsOwnershipVerification,
              skipEabBinding: !!result.acmeSkipEabBinding
            }
          : undefined;

        const scepConfigResult = result.scepId
          ? {
              id: result.scepId as string,
              raCertificatePem: result.scepRaCertificate as string,
              raCertExpiresAt: result.scepRaCertExpiresAt as Date,
              includeCaCertInResponse: (result.scepIncludeCaCertInResponse as boolean) ?? true,
              allowCertBasedRenewal: (result.scepAllowCertBasedRenewal as boolean) ?? true,
              challengeType: result.scepChallengeType as string,
              dynamicChallengeExpiryMinutes: result.scepDynamicChallengeExpiryMinutes as number,
              dynamicChallengeMaxPending: result.scepDynamicChallengeMaxPending as number
            }
          : undefined;

        const certificateAuthority = result.caId
          ? {
              id: result.caId as string,
              name: result.caName as string,
              status: result.caStatus as string,
              isExternal: !!result.externalCaId,
              externalType: result.externalCaType as string | undefined,
              productNameId: extractProductNameId(result.externalCaType, result.externalCaConfiguration),
              keyAlgorithm: result.internalCaKeyAlgorithm as string | null
            }
          : undefined;

        const baseProfile = {
          id: result.id,
          projectId: result.projectId,
          caId: result.caId,
          certificatePolicyId: result.certificatePolicyId,
          slug: result.slug,
          description: result.description,
          enrollmentType: result.enrollmentType as EnrollmentType,
          issuerType: result.issuerType as IssuerType,
          estConfigId: result.estConfigId,
          apiConfigId: result.apiConfigId,
          acmeConfigId: result.acmeConfigId,
          scepConfigId: result.scepConfigId,
          externalConfigs: result.externalConfigs
            ? (JSON.parse(result.externalConfigs as string) as Record<string, unknown>)
            : null,
          defaults: (result.defaults as TCertificateProfileDefaults) ?? null,
          createdAt: result.createdAt,
          updatedAt: result.updatedAt,
          estConfig,
          apiConfig,
          acmeConfig,
          scepConfig: scepConfigResult,
          certificateAuthority
        };

        return baseProfile as TCertificateProfileWithConfigs;
      });
    } catch (error) {
      throw new DatabaseError({ error, name: "Find certificate profiles by project id" });
    }
  };

  const countByProjectId = async (
    projectId: string,
    options: {
      search?: string;
      enrollmentType?: EnrollmentType;
      issuerType?: IssuerType;
      caId?: string;
      profileIds?: string[];
    } = {},
    processedRules?: ProcessedPermissionRules,
    tx?: Knex
  ): Promise<number> => {
    try {
      const { search, enrollmentType, issuerType, caId, profileIds } = options;

      let query = (tx || db)(TableName.PkiCertificateProfile).where({ projectId });

      if (profileIds) {
        query = query.whereIn("id", profileIds);
      }

      if (search) {
        query = query.where((builder) => {
          void builder.where((qb) => {
            void qb.whereILike("description", `%${search}%`).orWhereILike("slug", `%${search}%`);
          });
        });
      }

      if (enrollmentType) {
        query = query.where({ enrollmentType });
      }

      if (caId) {
        query = query.where({ caId });
      }

      if (issuerType) {
        query = query.where({ issuerType });
      }

      if (processedRules) {
        query = applyProcessedPermissionRulesToQuery(
          query,
          TableName.PkiCertificateProfile,
          processedRules
        ) as typeof query;
      }

      const result = await query.count("*").first();
      return parseInt((result as unknown as { count: string }).count || "0", 10);
    } catch (error) {
      throw new DatabaseError({ error, name: "Count certificate profiles by project id" });
    }
  };

  const findByNameAndProjectId = async (
    name: string,
    projectId: string,
    tx?: Knex
  ): Promise<TCertificateProfile | undefined> => {
    try {
      const certificateProfile = (await (tx || db)(TableName.PkiCertificateProfile)
        .where({ slug: name, projectId })
        .first()) as TCertificateProfile | undefined;
      return certificateProfile;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find certificate profile by name and project id" });
    }
  };

  const getCertificatesByProfile = async (
    profileId: string,
    options: {
      offset?: number;
      limit?: number;
      status?: CertStatus;
      search?: string;
    } = {},
    permissionFilters?: ProcessedPermissionRules,
    tx?: Knex
  ): Promise<TCertificateProfileCertificate[]> => {
    try {
      const { offset = 0, limit = 20, status, search } = options;
      const now = new Date();

      let query = (tx || db)(TableName.Certificate).where("profileId", profileId);
      if (permissionFilters) {
        query = applyProcessedPermissionRulesToQuery(query, TableName.Certificate, permissionFilters) as typeof query;
      }

      if (search) {
        const sanitizedSearch = sanitizeSqlLikeString(search);
        query = query.where((builder) => {
          void builder.where((qb) => {
            void qb
              .whereILike("commonName", `%${sanitizedSearch}%`)
              .orWhereILike("serialNumber", `%${sanitizedSearch}%`);
          });
        });
      }

      query = status === CertStatus.DELETED ? query.whereNotNull("deletedAt") : query.whereNull("deletedAt");

      if (status) {
        switch (status) {
          case CertStatus.ACTIVE:
            query = query
              .where("notAfter", ">", now)
              .whereNot("status", CertStatus.REVOKED)
              .whereNull("renewedByCertificateId");
            break;
          case CertStatus.RENEWED:
            query = query
              .where("notAfter", ">", now)
              .whereNot("status", CertStatus.REVOKED)
              .whereNotNull("renewedByCertificateId");
            break;
          case CertStatus.EXPIRED:
            query = query.where("notAfter", "<=", now).whereNot("status", CertStatus.REVOKED);
            break;
          case CertStatus.REVOKED:
            query = query.where("status", CertStatus.REVOKED);
            break;
          default:
            break;
        }
      }

      const certificates = await query
        .select((tx || db).ref("id").withSchema(TableName.Certificate))
        .select((tx || db).ref("serialNumber").withSchema(TableName.Certificate))
        .select((tx || db).ref("commonName").withSchema(TableName.Certificate).as("cn"))
        .select((tx || db).ref("notBefore").withSchema(TableName.Certificate))
        .select((tx || db).ref("notAfter").withSchema(TableName.Certificate))
        .select((tx || db).ref("revokedAt").withSchema(TableName.Certificate))
        .select((tx || db).ref("createdAt").withSchema(TableName.Certificate))
        .select((tx || db).ref("deletedAt").withSchema(TableName.Certificate))
        .select((tx || db).ref("status").withSchema(TableName.Certificate))
        .select((tx || db).ref("renewedByCertificateId").withSchema(TableName.Certificate))
        .orderBy("createdAt", "desc")
        .orderBy("id", "desc")
        .offset(offset)
        .limit(limit);

      return (certificates as (TCertificateProfileCertificate & { renewedByCertificateId: string | null })[]).map(
        ({ renewedByCertificateId, ...cert }) => ({
          ...cert,
          // Soft deletion and renewal leave the stored status, so report the status the inventory shows.
          status: resolveCurrentCertificateStatus({ ...cert, renewedByCertificateId }, now),
          revokedAt: cert.revokedAt ?? null,
          deletedAt: cert.deletedAt ?? null
        })
      );
    } catch (error) {
      throw new DatabaseError({ error, name: "Get certificates by profile" });
    }
  };

  const getLatestActiveCertificateForProfile = async (profileId: string, tx?: Knex) => {
    try {
      const now = new Date();

      const certificate = await (tx || db)(TableName.Certificate)
        .where("profileId", profileId)
        .where("status", "active")
        .where("notAfter", ">", now)
        .whereNull("revokedAt")
        .whereNull("deletedAt")
        .orderBy("createdAt", "desc")
        .first();

      return certificate;
    } catch (error) {
      throw new DatabaseError({ error, name: "Get latest active certificate by profile" });
    }
  };

  const isProfileInUse = async (profileId: string, tx?: Knex) => {
    try {
      const doc = await (tx || db)(TableName.Certificate).where("profileId", profileId).count("*").first();

      return parseInt((doc as unknown as { count: string }).count || "0", 10);
    } catch (error) {
      throw new DatabaseError({ error, name: "Check if certificate profile is in use" });
    }
  };

  return {
    ...certificateProfileOrm,
    create,
    updateById,
    deleteById,
    findById,
    findByIdWithOwnerOrgId,
    findByIdWithConfigs,
    findBySlugAndProjectId,
    findByCaId,
    findByProjectId,
    countByProjectId,
    findByNameAndProjectId,
    getCertificatesByProfile,
    getLatestActiveCertificateForProfile,
    isProfileInUse
  };
};
