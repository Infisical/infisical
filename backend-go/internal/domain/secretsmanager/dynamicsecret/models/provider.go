package models

// ProviderType is the kind of system a dynamic secret issues credentials for.
type ProviderType string

const (
	ProviderSQLDatabase      ProviderType = "sql-database"
	ProviderClickhouse       ProviderType = "clickhouse"
	ProviderCassandra        ProviderType = "cassandra"
	ProviderAwsIam           ProviderType = "aws-iam"
	ProviderRedis            ProviderType = "redis"
	ProviderAwsElastiCache   ProviderType = "aws-elasticache"
	ProviderAwsMemoryDB      ProviderType = "aws-memorydb"
	ProviderMongoAtlas       ProviderType = "mongo-db-atlas"
	ProviderElasticSearch    ProviderType = "elastic-search"
	ProviderMongoDB          ProviderType = "mongo-db"
	ProviderRabbitMQ         ProviderType = "rabbit-mq"
	ProviderAzureEntraID     ProviderType = "azure-entra-id"
	ProviderAzureSQLDatabase ProviderType = "azure-sql-database"
	ProviderLdap             ProviderType = "ldap"
	ProviderSapHana          ProviderType = "sap-hana"
	ProviderSnowflake        ProviderType = "snowflake"
	ProviderTotp             ProviderType = "totp"
	ProviderSapAse           ProviderType = "sap-ase"
	ProviderKubernetes       ProviderType = "kubernetes"
	ProviderVertica          ProviderType = "vertica"
	ProviderGcpIam           ProviderType = "gcp-iam"
	ProviderGithub           ProviderType = "github"
	ProviderCouchbase        ProviderType = "couchbase"
	ProviderMilvus           ProviderType = "milvus"
	ProviderSSH              ProviderType = "ssh"
	ProviderIbmAPIConnect    ProviderType = "ibm-api-connect"
	ProviderTailscale        ProviderType = "tailscale"
	ProviderOAuth2           ProviderType = "oauth2"
	ProviderKafka            ProviderType = "kafka"
	ProviderOpenRouter       ProviderType = "openrouter"
	ProviderNeon             ProviderType = "neon"
	ProviderPlanetScale      ProviderType = "planetscale"
)

// ProviderTypes lists every provider the API accepts, in the TS enum order.
var ProviderTypes = []ProviderType{
	ProviderSQLDatabase, ProviderClickhouse, ProviderCassandra, ProviderAwsIam, ProviderRedis,
	ProviderAwsElastiCache, ProviderAwsMemoryDB, ProviderMongoAtlas, ProviderElasticSearch, ProviderMongoDB,
	ProviderRabbitMQ, ProviderAzureEntraID, ProviderAzureSQLDatabase, ProviderLdap, ProviderSapHana,
	ProviderSnowflake, ProviderTotp, ProviderSapAse, ProviderKubernetes, ProviderVertica, ProviderGcpIam,
	ProviderGithub, ProviderCouchbase, ProviderMilvus, ProviderSSH, ProviderIbmAPIConnect, ProviderTailscale,
	ProviderOAuth2, ProviderKafka, ProviderOpenRouter, ProviderNeon, ProviderPlanetScale,
}

// Valid reports whether t is a provider the API knows.
func (t ProviderType) Valid() bool {
	for _, known := range ProviderTypes {
		if t == known {
			return true
		}
	}
	return false
}

// SecretFields are the input fields a read never returns (dot paths into the inputs object).
func (t ProviderType) SecretFields() []string {
	switch t {
	case ProviderSSH:
		return []string{"caPrivateKey"}
	case ProviderOAuth2:
		return []string{"clientAuth.clientSecret"}
	case ProviderOpenRouter:
		return []string{"managementKey"}
	case ProviderNeon:
		return []string{"apiKey"}
	case ProviderPlanetScale:
		return []string{"serviceToken"}
	default:
		return nil
	}
}

// RedactInputs removes the provider's secret fields from stored inputs before they are returned.
func (t ProviderType) RedactInputs(inputs map[string]any) map[string]any {
	out := inputs
	for _, field := range t.SecretFields() {
		out = omitPath(out, splitPath(field))
	}
	return out
}

// RestoreOmittedSecretFields keeps a stored secret field an edit left out: reads never return secret
// fields, so a client that edits other inputs cannot send them back. The provider schema drops the
// value again when the edit switched to a shape without that field.
func (t ProviderType) RestoreOmittedSecretFields(stored, edited map[string]any) map[string]any {
	out := edited
	for _, field := range t.SecretFields() {
		path := splitPath(field)
		if _, present := getPath(out, path); present {
			continue
		}
		value, ok := getPath(stored, path)
		if !ok {
			continue
		}
		out = setPath(out, path, value)
	}
	return out
}

func splitPath(field string) []string {
	var parts []string
	start := 0
	for i := 0; i < len(field); i++ {
		if field[i] == '.' {
			parts = append(parts, field[start:i])
			start = i + 1
		}
	}
	return append(parts, field[start:])
}

func omitPath(value map[string]any, path []string) map[string]any {
	if value == nil {
		return value
	}
	child, ok := value[path[0]]
	if !ok {
		return value
	}
	out := make(map[string]any, len(value))
	for k, v := range value {
		out[k] = v
	}
	if len(path) == 1 {
		delete(out, path[0])
		return out
	}
	if nested, isMap := child.(map[string]any); isMap {
		out[path[0]] = omitPath(nested, path[1:])
	}
	return out
}

func getPath(value map[string]any, path []string) (any, bool) {
	var current any = value
	for _, segment := range path {
		m, ok := current.(map[string]any)
		if !ok {
			return nil, false
		}
		current, ok = m[segment]
		if !ok {
			return nil, false
		}
	}
	return current, current != nil
}

func setPath(value map[string]any, path []string, fieldValue any) map[string]any {
	out := make(map[string]any, len(value)+1)
	for k, v := range value {
		out[k] = v
	}
	if len(path) == 1 {
		out[path[0]] = fieldValue
		return out
	}
	child, ok := value[path[0]].(map[string]any)
	if !ok {
		return value
	}
	out[path[0]] = setPath(child, path[1:], fieldValue)
	return out
}

// ValidationRuleProvider is the provider name secret validation rules use for t, "" when rules cannot
// constrain its generated credentials.
func (t ProviderType) ValidationRuleProvider() string {
	switch t {
	case ProviderSQLDatabase, ProviderMilvus:
		return string(t)
	default:
		return ""
	}
}
