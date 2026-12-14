import { AppConnectionProvider } from "../../models/app-connection-enums";
import { PostgresConnectionMethod } from "../../models/providers/postgres/postgres-connection-enums";

export const getPostgresConnectionListItem = () => {
  return {
    name: "PostgreSQL" as const,
    app: AppConnectionProvider.Postgres as const,
    methods: Object.values(PostgresConnectionMethod) as [PostgresConnectionMethod.UsernameAndPassword],
    supportsPlatformManagement: true as const
  };
};
