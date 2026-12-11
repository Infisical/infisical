import { Knex } from "knex";

import { TProjectEnvironments, TSecretApprovalPolicies } from "@app/db/schemas";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { EnforcementLevel, TActorInput } from "@app/lib/types";
import { TAlertServiceFactory } from "@app/services/alert/alert-service";
import {
  TApprovalPolicyBypassersDALFactory,
  TApprovalPolicyDALFactory,
  TApprovalPolicySecretEnvironmentDALFactory,
  TApprovalPolicyStepApproversDALFactory,
  TApprovalPolicyStepsDALFactory
} from "@app/services/approval-policy/approval-policy-dal";
import { TApprovalRequestDALFactory } from "@app/services/approval-policy/approval-request-dal";
import { TAutoApprovalServiceFactory } from "@app/services/approval-policy/auto-approval/auto-approval-service";
import {
  TAutoApprovalConfig,
  TAutoApprovalPolicyResponse
} from "@app/services/approval-policy/auto-approval/auto-approval-types";
import { TDelegatedApprovalPolicyInput } from "@app/services/delegated-approval/delegated-approval-types";
import { TProjectEnvDALFactory } from "@app/services/project-env/project-env-dal";
import { TProjectDALFactory } from "@app/services/project/project-dal";
import { TSecretFolderDALFactory } from "@app/services/secret-folder/secret-folder-dal";
import { TSecretImportDALFactory } from "@app/services/secret-import/secret-import-dal";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { ApproverType, BypasserType } from "../access-approval-policy/access-approval-policy-types";
import { TSecretChangePolicyDALFactory } from "./secret-change-policy-dal";

export type TCreateSapDTO = {
  approvals: number;
  secretPath: string;
  environment?: string;
  environments?: string[];
  approvers: ({ type: ApproverType.Group; id: string } | { type: ApproverType.User; id?: string; username?: string })[];
  bypassers?: (
    | { type: BypasserType.Group; id: string }
    | { type: BypasserType.User; id?: string; username?: string }
  )[];
  projectId: string;
  name: string;
  enforcementLevel: EnforcementLevel;
  allowedSelfApprovals: boolean;
  enforceOnSecretImports: boolean;
  bypassForMachineIdentities: boolean;
  delegatedApproval?: TDelegatedApprovalPolicyInput;
  autoApproval?: TAutoApprovalConfig;
} & TActorInput;

export type TUpdateSapDTO = {
  secretPolicyId: string;
  approvals?: number;
  secretPath?: string;
  approvers: ({ type: ApproverType.Group; id: string } | { type: ApproverType.User; id?: string; username?: string })[];
  bypassers?: (
    | { type: BypasserType.Group; id: string }
    | { type: BypasserType.User; id?: string; username?: string }
  )[];
  name?: string;
  enforcementLevel?: EnforcementLevel;
  allowedSelfApprovals?: boolean;
  enforceOnSecretImports?: boolean;
  bypassForMachineIdentities?: boolean;
  environments?: string[];
  delegatedApproval?: TDelegatedApprovalPolicyInput;
  autoApproval?: TAutoApprovalConfig;
} & TActorInput;

export type TDeleteSapDTO = {
  secretPolicyId: string;
} & TActorInput;

export type TListSapDTO = { projectId: string } & TActorInput;

export type TGetSapAutoApprovalCatalogDTO = { projectId: string } & TActorInput;

export type TListSapAutoApprovalOptionsDTO = {
  projectId: string;
  connectionId: string;
  subject: string;
  constraint: string;
  search?: string;
  siblings: Record<string, string[]>;
  selected: string[];
} & TActorInput;

export type TGetSapByIdDTO = TActorInput & { sapId: string };

export type TGetBoardSapDTO = {
  projectId: string;
  environment: string;
  secretPath: string;
} & TActorInput;

export type TListSecretChangePolicyImportsDTO = {
  sapId: string;
  isReplication?: boolean;
} & TActorInput;

export type TSecretChangePolicyImport = {
  id: string;
  environment: { slug: string; name: string };
  secretPath: string;
  sourceEnvironment: { slug: string; name: string };
  sourceSecretPath: string;
  isReplication: boolean;
};

export type TSecretChangePolicyEnvironment = Pick<TProjectEnvironments, "id" | "name" | "slug">;

export type TSecretChangePolicyApprover = { type: ApproverType; id: string; username?: string | null };
export type TSecretChangePolicyBypasser = { type: BypasserType; id: string; username?: string | null };

export type TSecretChangePolicy = TSecretApprovalPolicies & {
  projectId: string;
  enforceOnSecretImports: boolean;
  environments: TSecretChangePolicyEnvironment[];
  environment: TSecretChangePolicyEnvironment;
  approvers: TSecretChangePolicyApprover[];
  bypassers: TSecretChangePolicyBypasser[];
  userApprovers: { userId: string }[];
  autoApproval?: TAutoApprovalPolicyResponse;
};

export type TSecretChangePolicyMethods = {
  createSecretApprovalPolicy: (dto: TCreateSapDTO) => Promise<TSecretChangePolicy>;
  updateSecretApprovalPolicy: (dto: TUpdateSapDTO) => Promise<TSecretChangePolicy>;
  deleteSecretApprovalPolicy: (dto: TDeleteSapDTO) => Promise<TSecretChangePolicy>;
  findSecretChangePolicyById: (policyId: string, tx?: Knex) => Promise<TSecretChangePolicy | undefined>;
  getSecretApprovalPolicyById: (dto: TGetSapByIdDTO) => Promise<TSecretChangePolicy>;
  getSecretApprovalPolicyByProjectId: (dto: TListSapDTO) => Promise<TSecretChangePolicy[]>;
  getSecretApprovalPolicy: (
    projectId: string,
    environment: string,
    path: string,
    tx?: Knex
  ) => Promise<TSecretChangePolicy | undefined>;
  getSecretApprovalPolicyByPaths: (
    projectId: string,
    environment: string,
    secretPaths: string[],
    tx?: Knex
  ) => Promise<Map<string, TSecretChangePolicy>>;
  getSecretApprovalPolicyOfFolder: (dto: TGetBoardSapDTO) => Promise<TSecretChangePolicy | undefined>;
  getSecretApprovalPolicyBoard: (
    dto: TGetBoardSapDTO
  ) => Promise<(Omit<TSecretChangePolicy, "autoApproval"> & { hasAutoApproval: boolean }) | undefined>;
  listSecretApprovalPolicyImports: (dto: TListSecretChangePolicyImportsDTO) => Promise<TSecretChangePolicyImport[]>;
  getAutoApprovalCatalog: (dto: TGetSapAutoApprovalCatalogDTO) => ReturnType<TAutoApprovalServiceFactory["getCatalog"]>;
  listAutoApprovalOptions: (
    dto: TListSapAutoApprovalOptionsDTO
  ) => ReturnType<TAutoApprovalServiceFactory["listOptions"]>;
};

export type TSecretChangePolicyServiceFactoryDep = {
  approvalPolicyDAL: Pick<
    TApprovalPolicyDALFactory,
    "findByIdForUpdate" | "create" | "updateById" | "deleteById" | "transaction"
  >;
  approvalPolicyStepsDAL: Pick<TApprovalPolicyStepsDALFactory, "create" | "updateById">;
  approvalPolicyStepApproversDAL: Pick<TApprovalPolicyStepApproversDALFactory, "insertMany" | "delete">;
  approvalPolicyBypassersDAL: Pick<TApprovalPolicyBypassersDALFactory, "insertMany" | "delete">;
  approvalPolicySecretEnvironmentDAL: Pick<
    TApprovalPolicySecretEnvironmentDALFactory,
    "insertMany" | "delete" | "findSecretChangePolicyByEnvIdsAndSecretPath" | "countPoliciesByEnvIds"
  >;
  approvalRequestDAL: Pick<TApprovalRequestDALFactory, "update">;
  secretChangePolicyDAL: Pick<TSecretChangePolicyDALFactory, "findSecretChangePolicies">;
  projectEnvDAL: Pick<TProjectEnvDALFactory, "find" | "findOne">;
  projectDAL: Pick<TProjectDALFactory, "findById" | "findEffectiveProjectSubjectsMembership">;
  userDAL: Pick<TUserDALFactory, "find">;
  secretImportDAL: Pick<TSecretImportDALFactory, "findSameProjectImportsByEnvIds">;
  folderDAL: Pick<TSecretFolderDALFactory, "findSecretPathByFolderIds">;
  secretsPermissionService: TSecretsPermissionService;
  licenseService: TLicenseService;
  autoApprovalService: Pick<
    TAutoApprovalServiceFactory,
    "validateConfig" | "replaceConfig" | "findByPolicyIds" | "toPolicyResponse" | "getCatalog" | "listOptions"
  >;
  alertService: Pick<TAlertServiceFactory, "deleteAlertsForDeletedResource">;
};
