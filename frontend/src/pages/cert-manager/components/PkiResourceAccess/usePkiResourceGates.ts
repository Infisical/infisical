import { useCallback } from "react";

import { resolvePkiDetailGate, resolvePkiRowGate } from "@app/hooks/api/pkiResourceAccess/gates";
import {
  useGetMyPkiResourceRoles,
  useGetPkiResourceAccess
} from "@app/hooks/api/pkiResourceAccess/queries";
import { PkiResourceRole, PkiResourceType } from "@app/hooks/api/pkiResourceAccess/types";

export const usePkiRowGates = (resourceType: PkiResourceType) => {
  const { data, isLoading, isError } = useGetMyPkiResourceRoles(resourceType);
  const isProjectAdmin = Boolean(data?.isProjectAdmin);
  const rolesByResourceId = data?.rolesByResourceId;
  const hasData = Boolean(data);

  const role = useCallback(
    (id: string): PkiResourceRole | undefined => {
      const r = rolesByResourceId?.[id];
      if (r === "admin") return PkiResourceRole.Admin;
      if (r === "operator") return PkiResourceRole.Operator;
      return undefined;
    },
    [rolesByResourceId]
  );

  const editReason = useCallback(
    (id: string) =>
      resolvePkiRowGate({
        resourceType,
        role: rolesByResourceId?.[id],
        isProjectAdmin,
        isLoading,
        isError,
        hasData
      }).editReason,
    [hasData, isError, isLoading, isProjectAdmin, resourceType, rolesByResourceId]
  );

  const deleteReason = useCallback(
    (id: string) =>
      resolvePkiRowGate({
        resourceType,
        role: rolesByResourceId?.[id],
        isProjectAdmin,
        isLoading,
        isError,
        hasData
      }).deleteReason,
    [hasData, isError, isLoading, isProjectAdmin, resourceType, rolesByResourceId]
  );

  return {
    isLoading,
    isError,
    isProjectAdmin,
    role,
    editReason,
    deleteReason
  };
};

export const usePkiDetailGates = (resourceType: PkiResourceType, resourceId: string) => {
  const { data, isLoading, isError } = useGetPkiResourceAccess({
    resourceType,
    resourceId
  });
  const caps = data?.callerCapabilities;
  const { editReason, deleteReason } = resolvePkiDetailGate({
    resourceType,
    caps,
    isLoading,
    isError
  });

  return {
    caps,
    isLoading,
    isError,
    editReason,
    deleteReason
  };
};
