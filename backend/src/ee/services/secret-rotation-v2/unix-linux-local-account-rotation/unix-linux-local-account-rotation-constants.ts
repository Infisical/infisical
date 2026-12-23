import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretRotation } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-enums";

import { TUnixLinuxLocalAccountRotationListItem } from "./unix-linux-local-account-rotation-types";

export const UNIX_LINUX_LOCAL_ACCOUNT_ROTATION_LIST_OPTION: TUnixLinuxLocalAccountRotationListItem = {
  name: "Unix/Linux Local Account",
  type: SecretRotation.UnixLinuxLocalAccount,
  connection: AppConnectionProvider.SSH,
  template: {
    secretsMapping: {
      username: "UNIX_USERNAME",
      password: "UNIX_PASSWORD"
    }
  }
};
