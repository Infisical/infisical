package models_test

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/auditlogstream/models"
)

func messages(issues []models.CredentialIssue) []string {
	out := make([]string, 0, len(issues))
	for _, issue := range issues {
		out = append(out, issue.Message)
	}
	return out
}

// Ported from models/providers/splunk-credentials.test.ts.
func TestSplunkCredentials_Hostname(t *testing.T) {
	token := "6f9d3a52-3c1b-4f0e-9a64-0c8f1d2e3b4a"
	port := 8443
	valid := models.SplunkCredentials{Hostname: " splunk.example.com ", Port: &port, Token: token}
	require.Empty(t, valid.Validate())
	require.Equal(t, "splunk.example.com", valid.Hostname)
	require.Equal(t, "https://splunk.example.com:8443/services/collector/event", valid.CollectorURL())

	noPort := models.SplunkCredentials{Hostname: "splunk.example.com", Token: token}
	require.Empty(t, noPort.Validate())
	require.Equal(t, "https://splunk.example.com:8088/services/collector/event", noPort.CollectorURL())

	for hostname, message := range map[string]string{
		"https://splunk.example.com": "Hostname should not include protocol",
		"splunk.example.com:8088":    "Must be a valid hostname without port or path",
		"splunk.example.com/path":    "Must be a valid hostname without port or path",
	} {
		creds := models.SplunkCredentials{Hostname: hostname, Token: token}
		require.Equal(t, []string{message}, messages(creds.Validate()), hostname)
	}

	zero := 0
	badPort := models.SplunkCredentials{Hostname: "splunk.example.com", Port: &zero, Token: "nope"}
	require.Equal(t, []string{"Number must be greater than or equal to 1", "Invalid uuid"}, messages(badPort.Validate()))
}

func TestCredentials_ProviderRules(t *testing.T) {
	azure := models.AzureCredentials{
		TenantID: "6f9d3a52-3c1b-4f0e-9a64-0c8f1d2e3b4a", ClientID: "6f9d3a52-3c1b-4f0e-9a64-0c8f1d2e3b4b",
		ClientSecret: strings.Repeat("s", 40), DCEURL: "https://dce.monitor.azure.com", DCRID: "dcr-" + strings.Repeat("a", 32), CLTName: "Logs",
	}
	require.Empty(t, azure.Validate())
	azure.ClientSecret, azure.DCRID = "short", "dcr-nope"
	require.Equal(t, []string{"String must contain exactly 40 character(s)", "DCR ID must be in dcr-*** format"}, messages(azure.Validate()))

	datadog := models.DatadogCredentials{URL: "https://http-intake.logs.datadoghq.com/api/v2/logs", Token: strings.Repeat("a", 32)}
	require.Empty(t, datadog.Validate())
	datadog.Token = "not-hex"
	require.Equal(t, []string{"Invalid Datadog API key format"}, messages(datadog.Validate()))

	cribl := models.CriblCredentials{URL: "not a url", Token: "short"}
	require.Equal(t, []string{"Invalid url", "String must contain at least 21 character(s)"}, messages(cribl.Validate()))

	custom := models.CustomCredentials{URL: "https://logs.example.com", Headers: []models.CustomHeader{{Key: "X-Token", Value: "line\nbreak"}}}
	issues := custom.Validate()
	require.Equal(t, []string{"Header values cannot contain newlines or carriage returns"}, messages(issues))
	require.Equal(t, []any{"headers", 0, "value"}, issues[0].Field)
	missing := models.CustomCredentials{URL: "https://logs.example.com"}
	require.Equal(t, []string{"Required"}, messages(missing.Validate()))

	sumo := models.SumoLogicCredentials{URL: "https://collectors.sumologic.com/receiver/v1/http/abc", Token: "t"}
	require.Empty(t, sumo.Validate())
	require.Equal(t, "collectors.sumologic.com", models.HostOf(sumo.URL))
	require.Equal(t, "", models.HostOf("://bad"))
}
