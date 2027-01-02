package models

import (
	"strings"
)

// GatewayAccountType is the account type a gateway sees: Windows AD rides its RDP protocol and
// CockroachDB its Postgres protocol.
func GatewayAccountType(accountType string) string {
	switch accountType {
	case "windows-ad":
		return "windows"
	case "cockroachdb":
		return "postgres"
	}
	return accountType
}

// GatewayConnectionDetails are the connection details a gateway dials. A Windows AD account has
// several hosts and connects to the one the session selected, or its first.
func GatewayConnectionDetails(accountType string, details map[string]any, selectedHost *string) map[string]any {
	if accountType != "windows-ad" {
		return details
	}
	host := ""
	if selectedHost != nil && *selectedHost != "" {
		host = *selectedHost
	} else if hosts := stringList(details["hosts"]); len(hosts) > 0 {
		host = hosts[0]
	}
	return map[string]any{"host": host, "port": details["rdpPort"]}
}

// SelectableHosts are the hosts a launcher may pick from, or nil for single-host account types.
func SelectableHosts(accountType string, details map[string]any) []string {
	if accountType != "windows-ad" {
		return nil
	}
	return stringList(details["hosts"])
}

func stringList(v any) []string {
	items, _ := v.([]any)
	out := make([]string, 0, len(items))
	for _, item := range items {
		if s, ok := item.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

// QualifyUsernameWithDomain turns a bare username into NETBIOS\user for RDP; a username already in
// NT4 (DOMAIN\user) or UPN (user@domain) form passes through.
func QualifyUsernameWithDomain(username, domainFQDN string) string {
	if strings.Contains(username, `\`) || strings.Contains(username, "@") {
		return username
	}
	netbios := strings.ToUpper(strings.SplitN(domainFQDN, ".", 2)[0])
	return netbios + `\` + username
}

// RecordingBackendFromSettings is where a template records sessions; Postgres unless it names another.
func RecordingBackendFromSettings(settings map[string]any) StorageBackend {
	if name, ok := settings["recordingStorageBackend"].(string); ok {
		for _, b := range StorageBackends {
			if string(b) == name {
				return b
			}
		}
	}
	return StoragePostgres
}
