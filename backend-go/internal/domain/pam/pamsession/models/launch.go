package models

import (
	"fmt"
	"math"
	"net"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/infisical/api/internal/platform/errutil"
)

// GatewayTarget is the host and port the gateway dials for an account.
type GatewayTarget struct {
	Host string
	Port int
}

// ResolveGatewayTarget reads the dial target from an account's connection details. lookupSRV resolves
// a MongoDB SRV host; it returns the records of _mongodb._tcp.<host>.
func ResolveGatewayTarget(accountType string, details map[string]any, lookupSRV func(host string) ([]*net.SRV, error)) (GatewayTarget, error) {
	switch accountType {
	case "ssh", "postgres", "cockroachdb", "mysql", "mssql", "oracledb", "redis", "windows":
		return GatewayTarget{Host: stringField(details, "host"), Port: intField(details, "port")}, nil
	case "clickhouse":
		port := intField(details, "port")
		if _, ok := details["port"]; !ok {
			port = intField(details, "nativePort")
		}
		return GatewayTarget{Host: stringField(details, "host"), Port: port}, nil
	case "kubernetes":
		parsed, err := url.Parse(stringField(details, "url"))
		if err != nil {
			return GatewayTarget{}, errutil.BadRequest("Invalid Kubernetes API URL")
		}
		port := 443
		if parsed.Scheme == "http" {
			port = 80
		}
		if p := parsed.Port(); p != "" {
			port, _ = strconv.Atoi(p)
		}
		return GatewayTarget{Host: parsed.Hostname(), Port: port}, nil
	case "mongodb":
		return mongoTarget(stringField(details, "connectionString"), lookupSRV)
	case "windows-ad":
		hosts := stringList(details["hosts"])
		host := ""
		if len(hosts) > 0 {
			host = hosts[0]
		}
		return GatewayTarget{Host: host, Port: intField(details, "rdpPort")}, nil
	case "gcp-service-account":
		return GatewayTarget{Host: "googleapis.com", Port: 443}, nil
	case "aws-iam":
		return GatewayTarget{Host: "amazonaws.com", Port: 443}, nil
	case "snowflake":
		return GatewayTarget{Host: stringField(details, "account") + ".snowflakecomputing.com", Port: 443}, nil
	case "azure-cli":
		return GatewayTarget{Host: "management.azure.com", Port: 443}, nil
	}
	return GatewayTarget{}, fmt.Errorf("no gateway target extraction defined for account type '%s'", accountType)
}

func mongoTarget(connectionString string, lookupSRV func(host string) ([]*net.SRV, error)) (GatewayTarget, error) {
	isSRV := strings.HasPrefix(connectionString, "mongodb+srv://")
	rest := strings.TrimPrefix(strings.TrimPrefix(connectionString, "mongodb+srv://"), "mongodb://")
	if at := strings.LastIndex(strings.SplitN(rest, "/", 2)[0], "@"); at != -1 {
		rest = rest[at+1:]
	}
	hostList := strings.SplitN(strings.SplitN(rest, "/", 2)[0], "?", 2)[0]
	firstHost := strings.Split(hostList, ",")[0]
	if isSRV {
		records, err := lookupSRV(firstHost)
		if err != nil || len(records) == 0 {
			return GatewayTarget{}, errutil.BadRequest("Unable to resolve SRV record for MongoDB host \"%s\". Ensure the host is a valid SRV domain.", firstHost)
		}
		record := records[time.Now().UnixNano()%int64(len(records))]
		return GatewayTarget{Host: strings.TrimSuffix(record.Target, "."), Port: int(record.Port)}, nil
	}
	if idx := strings.LastIndex(firstHost, ":"); idx != -1 {
		port, _ := strconv.Atoi(firstHost[idx+1:])
		return GatewayTarget{Host: firstHost[:idx], Port: port}, nil
	}
	return GatewayTarget{Host: firstHost, Port: 27017}, nil
}

// ResolveSelectedHost picks the host a multi-host account connects to: the requested one when it is
// allowed, else the first. It is nil for single-host account types.
func ResolveSelectedHost(accountType string, details map[string]any, requested *string) (*string, error) {
	hosts := SelectableHosts(accountType, details)
	if hosts == nil {
		return nil, nil
	}
	if requested != nil && *requested != "" {
		for _, h := range hosts {
			if h == *requested {
				return requested, nil
			}
		}
		return nil, errutil.BadRequest("Host '%s' is not in this account's allowed hosts", *requested)
	}
	if len(hosts) == 0 {
		return nil, nil
	}
	return &hosts[0], nil
}

var accountsWithDatabaseMetadata = map[string]bool{
	"postgres": true, "cockroachdb": true, "mysql": true, "mongodb": true, "mssql": true, "oracledb": true, "clickhouse": true,
}

// LaunchMetadata is the account-type-specific detail the CLI shows and connects with.
func LaunchMetadata(accountType string, details, credentials map[string]any, expiresAt time.Time) map[string]string {
	metadata := map[string]string{}
	setIfString := func(key string, source map[string]any, field string) {
		if v, ok := source[field].(string); ok && v != "" {
			metadata[key] = v
		}
	}
	switch accountType {
	case "gcp-service-account":
		metadata["serviceAccountEmail"] = stringField(details, "serviceAccountEmail")
		metadata["authMethod"] = stringField(credentials, "authMethod")
	case "azure-cli":
		metadata["tenantId"] = stringField(details, "tenantId")
		metadata["clientId"] = stringField(credentials, "clientId")
		setIfString("subscriptionId", details, "subscriptionId")
	case "aws-iam":
		roleArn := stringField(details, "roleArn")
		metadata["roleArn"] = roleArn
		metadata["expiresAt"] = expiresAt.UTC().Format("2006-01-02T15:04:05.000Z")
		if parts := strings.Split(roleArn, ":"); len(parts) >= 5 && parts[4] != "" {
			metadata["awsAccountId"] = parts[4]
		}
	case "snowflake":
		for _, key := range []string{"account", "warehouse", "database", "schema", "role"} {
			setIfString(key, details, key)
		}
	case "kubernetes":
		metadata["authMethod"] = stringField(credentials, "authMethod")
		setIfString("namespace", credentials, "namespace")
		setIfString("serviceAccountName", credentials, "serviceAccountName")
	default:
		metadata["username"] = stringField(credentials, "username")
		if accountsWithDatabaseMetadata[accountType] {
			setIfString("database", details, "database")
		}
	}
	return metadata
}

var durationPattern = regexp.MustCompile(`(?i)^(-?(?:\d+)?\.?\d+) *(milliseconds?|msecs?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w|years?|yrs?|y)?$`)

// ParseDuration reads a duration the way the `ms` npm package does ("1h", "30m", "90 seconds", or a
// bare number of milliseconds); ok is false when it does not parse.
func ParseDuration(value string) (time.Duration, bool) {
	if len(value) > 100 {
		return 0, false
	}
	match := durationPattern.FindStringSubmatch(value)
	if match == nil {
		return 0, false
	}
	n, err := strconv.ParseFloat(match[1], 64)
	if err != nil {
		return 0, false
	}
	unit := 1.0
	switch u := strings.ToLower(match[2]); {
	case u == "" || strings.HasPrefix(u, "ms") || strings.HasPrefix(u, "msec") || strings.HasPrefix(u, "millisecond"):
		unit = 1
	case strings.HasPrefix(u, "s"):
		unit = 1000
	case strings.HasPrefix(u, "m"):
		unit = 60 * 1000
	case strings.HasPrefix(u, "h"):
		unit = 60 * 60 * 1000
	case strings.HasPrefix(u, "d"):
		unit = 24 * 60 * 60 * 1000
	case strings.HasPrefix(u, "w"):
		unit = 7 * 24 * 60 * 60 * 1000
	case strings.HasPrefix(u, "y"):
		unit = 365.25 * 24 * 60 * 60 * 1000
	}
	ms := n * unit
	if math.IsInf(ms, 0) || math.IsNaN(ms) || ms > float64(math.MaxInt64/int64(time.Millisecond)) {
		return 0, false
	}
	return time.Duration(ms * float64(time.Millisecond)), true
}

const minDirectTransportCLI = "0.43.131"

var cliVersionPrefix = regexp.MustCompile(`^(\d+)\.(\d+)\.(\d+)`)

// CLISupportsDirectTransport reports whether the user agent is an Infisical CLI new enough to dial a
// gateway directly. A source build ("cli/devel") supports everything.
func CLISupportsDirectTransport(userAgent string) bool {
	segment, ok := strings.CutPrefix(userAgent, "cli/")
	if !ok {
		return false
	}
	if segment == "devel" {
		return true
	}
	match := cliVersionPrefix.FindStringSubmatch(segment)
	if match == nil {
		return false
	}
	floor := cliVersionPrefix.FindStringSubmatch(minDirectTransportCLI)
	for i := 1; i <= 3; i++ {
		have, _ := strconv.Atoi(match[i])
		want, _ := strconv.Atoi(floor[i])
		if have != want {
			return have > want
		}
	}
	return true
}

var recordingSettingsKeys = map[StorageBackend]string{
	StorageAWSS3:     "recordingS3Config",
	StorageAzureBlob: "recordingAzureBlobConfig",
}

// RecordingLocationConfigured reports whether an external recording backend has a bucket or container
// set on the account's overrides or its template.
func RecordingLocationConfigured(backend StorageBackend, overrides, templateSettings map[string]any) bool {
	key, external := recordingSettingsKeys[backend]
	if !external {
		return false
	}
	return isSetObject(overrides[key]) || isSetObject(templateSettings[key])
}

// RequiresExternalRecording is true for account types whose sessions cannot be recorded to Postgres.
func RequiresExternalRecording(accountType string) bool {
	return accountType == "windows" || accountType == "windows-ad"
}

func isSetObject(v any) bool {
	m, ok := v.(map[string]any)
	return ok && len(m) > 0
}

func stringField(m map[string]any, key string) string {
	s, _ := m[key].(string)
	return s
}

func intField(m map[string]any, key string) int {
	switch v := m[key].(type) {
	case float64:
		return int(v)
	case int:
		return v
	case string:
		n, _ := strconv.Atoi(v)
		return n
	}
	return 0
}
