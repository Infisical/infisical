import { TDbClient } from "@app/db";

export type TUserFederationDeps = {
  db: TDbClient;
};

export class UserFederationModule {
  constructor(private readonly deps: TUserFederationDeps) {}
}
