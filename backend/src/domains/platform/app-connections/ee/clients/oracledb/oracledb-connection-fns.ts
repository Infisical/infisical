import { AppConnectionProvider } from "../../../ce/models/app-connection-enums";
import { OracleDBConnectionMethod } from "../../models/providers/oracledb/oracledb-connection-enums";

export const getOracleDBConnectionListItem = () => {
  return {
    name: "OracleDB" as const,
    app: AppConnectionProvider.OracleDB as const,
    methods: Object.values(OracleDBConnectionMethod) as [OracleDBConnectionMethod.UsernameAndPassword],
    supportsPlatformManagement: true as const
  };
};
