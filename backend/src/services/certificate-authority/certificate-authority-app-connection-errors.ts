import { APP_CONNECTION_NAME_MAP, AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { NotFoundError } from "@app/lib/errors";

export const caAppConnectionNotFoundError = (appConnectionId: string, app: AppConnectionProvider) =>
  new NotFoundError({
    message: `App connection with ID '${appConnectionId}' not found in this organization. Check the ID of the ${APP_CONNECTION_NAME_MAP[app]} connection under App Connections in Certificate Manager and try again.`
  });
