// Package accounttype is the set of PAM account types and the facts about each one that more than one PAM
// capability reads (display name, rotation support, gateway requirement, whether this build supports it).
package accounttype

import "strings"

// Type is a PAM account type, stored in pam_account_templates.type.
type Type string

const (
	SSH               Type = "ssh"
	Postgres          Type = "postgres"
	CockroachDB       Type = "cockroachdb"
	MySQL             Type = "mysql"
	MsSQL             Type = "mssql"
	OracleDB          Type = "oracledb"
	MongoDB           Type = "mongodb"
	Redis             Type = "redis"
	Snowflake         Type = "snowflake"
	ClickHouse        Type = "clickhouse"
	Kubernetes        Type = "kubernetes"
	AwsIam            Type = "aws-iam"
	GcpServiceAccount Type = "gcp-service-account"
	AzureCli          Type = "azure-cli"
	Windows           Type = "windows"
	WindowsAd         Type = "windows-ad"
)

// All lists every type in the order the TS ACCOUNT_TYPE_CONFIGS declares them, which is the order
// GET /pam/accounts/types returns and the order dynamic per-type routes are registered in.
var All = []Type{
	Postgres, CockroachDB, MySQL, MsSQL, OracleDB, MongoDB, Redis, Snowflake, ClickHouse, SSH, Kubernetes,
	GcpServiceAccount, Windows, WindowsAd, AwsIam, AzureCli,
}

// Enum is the comma-separated list for `enum:` route tags and validators.
func Enum() string {
	values := make([]string, len(All))
	for i, t := range All {
		values[i] = string(t)
	}
	return strings.Join(values, ",")
}

// Parse reports whether s names a known type.
func Parse(s string) (Type, bool) {
	for _, t := range All {
		if string(t) == s {
			return t, true
		}
	}
	return "", false
}

// Name is the display name the TS account type config carries.
func (t Type) Name() string {
	switch t {
	case Postgres:
		return "PostgreSQL"
	case CockroachDB:
		return "CockroachDB"
	case MySQL:
		return "MySQL"
	case MsSQL:
		return "Microsoft SQL Server"
	case OracleDB:
		return "Oracle Database"
	case MongoDB:
		return "MongoDB"
	case Redis:
		return "Redis"
	case Snowflake:
		return "Snowflake"
	case ClickHouse:
		return "ClickHouse"
	case SSH:
		return "SSH"
	case Kubernetes:
		return "Kubernetes"
	case GcpServiceAccount:
		return "GCP Service Account"
	case Windows:
		return "Windows"
	case WindowsAd:
		return "Windows AD"
	case AwsIam:
		return "AWS IAM"
	case AzureCli:
		return "Azure CLI"
	}
	return string(t)
}

// Supported reports whether this build can create, update, connect to or rotate accounts of the type.
// Unsupported types keep their enum value and stay listable, readable and deletable (port/SCOPE.md).
func (t Type) Supported() bool {
	switch t {
	case Snowflake, ClickHouse, Windows, WindowsAd:
		return false
	default:
		_, ok := Parse(string(t))
		return ok
	}
}

// SQLRotatable reports whether credentials rotate with a SQL password change.
func (t Type) SQLRotatable() bool {
	switch t {
	case Postgres, CockroachDB, MySQL, MsSQL, OracleDB:
		return true
	default:
		return false
	}
}

// Rotatable reports whether the type supports credential rotation at all.
func (t Type) Rotatable() bool { return t.SQLRotatable() || t == Windows || t == WindowsAd }

// Rotatable lists the rotatable types in TS ROTATABLE_ACCOUNT_TYPES order.
func Rotatable() []Type {
	return []Type{Postgres, CockroachDB, MySQL, MsSQL, OracleDB, Windows, WindowsAd}
}

// RequiresGateway is false only for types that can be reached without a gateway.
func (t Type) RequiresGateway() bool { return t != AwsIam }

// RequiresRecording is true for types whose sessions can only be recorded to external storage.
func (t Type) RequiresRecording() bool { return t == Windows || t == WindowsAd }

// RequiresCredential is false for types that can be reached without a stored credential.
func (t Type) RequiresCredential() bool { return t != Redis && t != ClickHouse }

// SupportsSessionLogMasking reports whether session logs of the type are text that can be masked.
func (t Type) SupportsSessionLogMasking() bool { return t != Windows && t != WindowsAd }

// MasksOutputByDefault is whether a new template of the type starts with output masking of account credentials.
func (t Type) MasksOutputByDefault() bool { return t == SSH || t == Postgres }

// NotSupportedMessage is the refusal for create/update/connect on an unsupported type.
func (t Type) NotSupportedMessage() string { return t.Name() + " is not supported in this version" }
