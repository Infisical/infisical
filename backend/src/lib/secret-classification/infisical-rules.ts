import { TSecretClassificationRule } from "./secret-classification-types";

// A connection string counts only when it carries a password, in the URL's user info or as a parameter.
const connectionString = (id: string, scheme: string, keyword = id): TSecretClassificationRule => ({
  id: `${id}-connection-string`,
  regex: `^(?:jdbc:)?${scheme}://(?:[^\\s:@/]*:[^\\s@/]+@\\S+|\\S+[?&;]password=[^\\s&;]+\\S*)$`,
  keywords: [keyword]
});

export const INFISICAL_RULES: TSecretClassificationRule[] = [
  connectionString("postgres", "postgres(?:ql)?"),
  connectionString("mysql", "mysql"),
  connectionString("mssql", "sqlserver", "sqlserver"),
  connectionString("redis", "rediss?"),
  connectionString("clickhouse", "clickhouse"),
  {
    id: "oracle-connection-string",
    regex: "^jdbc:oracle:thin:[^\\s/@]+/[^\\s@]+@\\S+$",
    keywords: ["jdbc:oracle"]
  },
  { id: "fireworks-api-key", regex: "^fw_[A-Za-z0-9]{20,}$", keywords: ["fw_"], entropy: 3 }
];
