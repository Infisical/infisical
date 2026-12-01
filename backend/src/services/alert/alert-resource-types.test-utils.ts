import { AUDIT_LOG_STREAM_RESOURCE_TYPE } from "@app/ee/services/audit-log-stream/audit-log-stream-events";
import { GATEWAY_RESOURCE_TYPE } from "@app/ee/services/gateway-v2/gateway-v2-events";
import { HONEY_TOKEN_RESOURCE_TYPE } from "@app/ee/services/honey-token/honey-token-events";
import { PAM_FOLDER_RESOURCE_TYPE } from "@app/ee/services/pam-access-request/pam-access-request-events";
import { SECRET_ROTATION_RESOURCE_TYPE } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-events";
import { SECRET_SCANNING_RESOURCE_TYPE } from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-events";
import {
  CERT_MANAGER_APPLICATION_RESOURCE_TYPE,
  CERT_MANAGER_RESOURCE_TYPE
} from "@app/services/certificate/certificate-alert-events";
import { IDENTITY_AUTHENTICATION_RESOURCE_TYPE } from "@app/services/identity/identity-auth-method-events";
import { SECRET_REMINDER_RESOURCE_TYPE } from "@app/services/reminder/reminder-events";
import { SECRET_SYNC_RESOURCE_TYPE } from "@app/services/secret-sync/secret-sync-events";
import { CERT_MANAGER_SIGNER_RESOURCE_TYPE } from "@app/services/signer/signer-alert-events";

export const CERT_MANAGER_ALERT_RESOURCE_TYPES = [
  CERT_MANAGER_RESOURCE_TYPE,
  CERT_MANAGER_APPLICATION_RESOURCE_TYPE,
  CERT_MANAGER_SIGNER_RESOURCE_TYPE
];

// Every other provider registered in server/routes/index.ts. Their alerts must not send the description.
export const OTHER_ALERT_RESOURCE_TYPES = [
  AUDIT_LOG_STREAM_RESOURCE_TYPE,
  GATEWAY_RESOURCE_TYPE,
  HONEY_TOKEN_RESOURCE_TYPE,
  IDENTITY_AUTHENTICATION_RESOURCE_TYPE,
  PAM_FOLDER_RESOURCE_TYPE,
  SECRET_REMINDER_RESOURCE_TYPE,
  SECRET_ROTATION_RESOURCE_TYPE,
  SECRET_SCANNING_RESOURCE_TYPE,
  SECRET_SYNC_RESOURCE_TYPE
];
