import { AppConnectionProvider } from "../../models/app-connection-enums";
import { MsSqlConnectionMethod } from "../../models/providers/mssql/mssql-connection-enums";

export const getMsSqlConnectionListItem = () => {
  return {
    name: "Microsoft SQL Server" as const,
    app: AppConnectionProvider.MsSql as const,
    methods: Object.values(MsSqlConnectionMethod) as [MsSqlConnectionMethod.UsernameAndPassword],
    supportsPlatformManagement: true as const
  };
};
