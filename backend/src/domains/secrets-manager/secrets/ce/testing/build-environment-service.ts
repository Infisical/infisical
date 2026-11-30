import { TDbClient } from "@app/db";
import { poolStoreConnection } from "@app/domains/lib/data-access";

import { EnvironmentStore } from "../data-access/environment-store";
import { SecretsEnvironmentService } from "../services/environments/service";
import { InMemoryEnvironmentStore } from "./in-memory-environment-store";

// Postgres-backed, for other domains' integration tests.
export const buildSecretsEnvironmentService = (db: TDbClient) =>
  new SecretsEnvironmentService(new EnvironmentStore(poolStoreConnection(db)));

// Over rows a test adds to `store`.
export const buildInMemorySecretsEnvironmentService = () => {
  const store = new InMemoryEnvironmentStore();
  return { store, secretsEnvironmentService: new SecretsEnvironmentService(store) };
};
