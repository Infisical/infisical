import { AppConnectionProvider } from "../../models/app-connection-enums";
import { MySqlConnectionMethod } from "../../models/providers/mysql/mysql-connection-enums";

export const getMySqlConnectionListItem = () => {
  return {
    name: "MySQL" as const,
    app: AppConnectionProvider.MySql as const,
    methods: Object.values(MySqlConnectionMethod) as [MySqlConnectionMethod.UsernameAndPassword],
    supportsPlatformManagement: true as const
  };
};
