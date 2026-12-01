import { queryOptions, useQuery } from "@tanstack/react-query";

import { apiRequest } from "@app/config/request";
import { TReactQueryOptions } from "@app/types/reactQuery";

import { TAutoApprovalCatalog, TAutoApprovalOption } from "../approvalPolicies/types";
import {
  TGetSecretApprovalPoliciesDTO,
  TGetSecretApprovalPolicyOfBoardDTO,
  TListSecretApprovalAutoApprovalOptionsDTO,
  TListSecretApprovalPolicyImportsDTO,
  TSecretApprovalBoardPolicy,
  TSecretApprovalPolicy,
  TSecretApprovalPolicyImport
} from "./types";

export const secretApprovalKeys = {
  getApprovalPolicies: (projectId: string) => [{ projectId }, "secret-approval-policies"] as const,
  getApprovalPolicyOfABoard: (projectId: string, environment: string, secretPath: string) => [
    { projectId, environment, secretPath },
    "Secret-approval-policy"
  ]
};

export const secretApprovalAutoApprovalQuery = {
  allKey: () => ["secret-approval-auto-approval"] as const,
  catalogKey: (projectId: string) =>
    [...secretApprovalAutoApprovalQuery.allKey(), "catalog", projectId] as const,
  optionsKey: (params: TListSecretApprovalAutoApprovalOptionsDTO) =>
    [...secretApprovalAutoApprovalQuery.allKey(), "options", params] as const,
  catalog: (projectId: string) =>
    queryOptions({
      queryKey: secretApprovalAutoApprovalQuery.catalogKey(projectId),
      queryFn: async () => {
        const { data } = await apiRequest.get<TAutoApprovalCatalog>(
          "/api/v2/secret-approvals/auto-approval/catalog",
          { params: { projectId } }
        );
        return data;
      }
    }),
  options: (params: TListSecretApprovalAutoApprovalOptionsDTO) =>
    queryOptions({
      queryKey: secretApprovalAutoApprovalQuery.optionsKey(params),
      queryFn: async () => {
        const { data } = await apiRequest.get<{ options: TAutoApprovalOption[] }>(
          "/api/v2/secret-approvals/auto-approval/options",
          {
            params: {
              projectId: params.projectId,
              connectionId: params.connectionId,
              subject: params.subject,
              constraint: params.constraint,
              search: params.search || undefined,
              siblings:
                params.siblings && Object.keys(params.siblings).length
                  ? JSON.stringify(params.siblings)
                  : undefined,
              selected: params.selected?.length ? JSON.stringify(params.selected) : undefined
            }
          }
        );
        return data.options;
      }
    })
};

const fetchApprovalPolicies = async (projectId: string) => {
  const { data } = await apiRequest.get<{ approvals: TSecretApprovalPolicy[] }>(
    "/api/v2/secret-approvals",
    { params: { projectId } }
  );
  return data.approvals;
};

export const useGetSecretApprovalPolicies = ({
  projectId,
  options = {}
}: TGetSecretApprovalPoliciesDTO & TReactQueryOptions) =>
  useQuery({
    queryKey: secretApprovalKeys.getApprovalPolicies(projectId),
    queryFn: () => fetchApprovalPolicies(projectId),
    ...options,
    enabled: Boolean(projectId) && (options?.enabled ?? true)
  });

export const fetchSecretApprovalPolicyImports = async ({
  policyId,
  isReplication
}: TListSecretApprovalPolicyImportsDTO) => {
  const { data } = await apiRequest.get<{ imports: TSecretApprovalPolicyImport[] }>(
    `/api/v2/secret-approvals/${policyId}/imports`,
    { params: { isReplication } }
  );
  return data.imports;
};

export const fetchApprovalPolicyOfABoard = async (
  projectId: string,
  environment: string,
  secretPath: string
) => {
  const { data } = await apiRequest.get<{ policy: TSecretApprovalBoardPolicy }>(
    "/api/v2/secret-approvals/board",
    { params: { projectId, environment, secretPath } }
  );
  return data.policy || "";
};

export const useGetSecretApprovalPolicyOfABoard = ({
  projectId,
  secretPath = "/",
  environment,
  options = {}
}: TGetSecretApprovalPolicyOfBoardDTO & TReactQueryOptions) =>
  useQuery({
    queryKey: secretApprovalKeys.getApprovalPolicyOfABoard(projectId, environment, secretPath),
    queryFn: () => fetchApprovalPolicyOfABoard(projectId, environment, secretPath),
    ...options,
    enabled: Boolean(projectId && secretPath && environment) && (options?.enabled ?? true)
  });
