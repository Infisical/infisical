import { PamResourcePermissionActions } from "@app/domains/pam/pam/ce/module";

import { TPamAccountSettingsOverrides } from "../pam-account-template/pam-account-template-schemas";
import { PamAccountType } from "../pam/pam-enums";

export type TCreatePamAccountDTO = {
  projectId: string;
  accountType: PamAccountType;
  name: string;
  description?: string;
  folderId: string;
  templateId: string;
  connectionDetails: Record<string, unknown>;
  credentials: Record<string, unknown>;
  gatewayId?: string;
  gatewayPoolId?: string;
  recordingConnectionId?: string;
  settingsOverrides?: TPamAccountSettingsOverrides | null;
  skipConnectionTest?: boolean;
};

export type TUpdatePamAccountDTO = {
  accountId: string;
  projectId: string;
  accountType: PamAccountType;
  name?: string;
  description?: string | null;
  folderId?: string;
  templateId?: string;
  connectionDetails?: Record<string, unknown>;
  credentials?: Record<string, unknown>;
  gatewayId?: string | null;
  gatewayPoolId?: string | null;
  recordingConnectionId?: string | null;
  settingsOverrides?: TPamAccountSettingsOverrides | null;
};

export type TDeletePamAccountDTO = {
  accountId: string;
  projectId: string;
};

export type TGetPamAccountDTO = {
  accountId: string;
  projectId: string;
};

export type TGetPamAccountCredentialsDTO = {
  accountId: string;
  projectId: string;
  actorEmail: string;
  reason?: string;
  mfaSessionId?: string;
  tokenVersionId?: string;
  deviceVerificationId?: string;
};

export type TListPamAccountsDTO = {
  projectId: string;
  folderId?: string;
  templateId?: string;
  accountType?: string;
  search?: string;
  filterByAction?: PamResourcePermissionActions;
};

export type TListAccessibleAccountsDTO = {
  projectId: string;
  search?: string;
  folderId?: string;
  accountType?: string;
  accountId?: string;
};
