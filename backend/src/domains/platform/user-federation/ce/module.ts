import { TDbClient } from "@app/db";

export * from "./models/external-group-role-mappings";
export * from "./models/org-sso-settings";

export type TUserFederationDeps = {
  db: TDbClient;
};

export class UserFederationModule {
  constructor(private readonly deps: TUserFederationDeps) {}
}
