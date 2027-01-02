package models

import (
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"
)

// CredentialIssue is one problem with a provider's credentials; Field is the key under "credentials".
type CredentialIssue struct {
	Code    string
	Field   []any
	Message string
}

// Spec: backend/src/domains/platform/audit-log-storage/ee/models/providers/*-credentials.ts. The
// messages are Zod's, which clients show as they are.
type credentialCheck struct{ issues []CredentialIssue }

func (c *credentialCheck) add(code, message string, field ...any) {
	c.issues = append(c.issues, CredentialIssue{Code: code, Field: field, Message: message})
}

func (c *credentialCheck) length(value string, minimum, maximum int, field ...any) {
	length := utf8.RuneCountInString(value)
	if length < minimum {
		c.add("too_small", fmt.Sprintf("String must contain at least %d character(s)", minimum), field...)
	}
	if maximum > 0 && length > maximum {
		c.add("too_big", fmt.Sprintf("String must contain at most %d character(s)", maximum), field...)
	}
}

func (c *credentialCheck) url(value string, field ...any) {
	parsed, err := url.Parse(value)
	if err != nil || parsed.Scheme == "" || (parsed.Host == "" && parsed.Opaque == "" && parsed.Path == "") {
		c.add("invalid_string", "Invalid url", field...)
	}
	c.length(value, 1, 255, field...)
}

func (c *credentialCheck) uuid(value string, field ...any) {
	if _, err := uuid.Parse(value); err != nil || len(value) != 36 {
		c.add("invalid_string", "Invalid uuid", field...)
	}
}

// HostOf is the host of a destination URL for audit events, or "" when it does not parse. Only the
// host is recorded, since a full URL (Sumo Logic's) can carry a token.
func HostOf(rawURL string) string {
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return ""
	}
	return parsed.Hostname()
}

var (
	azureDCRPattern   = regexp.MustCompile(`^dcr-[0-9a-f]{32}$`)
	datadogKeyPattern = regexp.MustCompile(`^[a-fA-F0-9]{32}$`)
)

type AzureCredentials struct {
	TenantID     string `json:"tenantId"`
	ClientID     string `json:"clientId"`
	ClientSecret string `json:"clientSecret"`
	// DCEURL is the Data Collection Endpoint URL, DCRID the Data Collection Rule immutable id and
	// CLTName the custom log table name.
	DCEURL  string `json:"dceUrl"`
	DCRID   string `json:"dcrId"`
	CLTName string `json:"cltName"`
}

func (c *AzureCredentials) Validate() []CredentialIssue {
	c.TenantID, c.ClientID, c.ClientSecret = strings.TrimSpace(c.TenantID), strings.TrimSpace(c.ClientID), strings.TrimSpace(c.ClientSecret)
	c.DCEURL, c.DCRID, c.CLTName = strings.TrimSpace(c.DCEURL), strings.TrimSpace(c.DCRID), strings.TrimSpace(c.CLTName)
	var check credentialCheck
	check.uuid(c.TenantID, "tenantId")
	check.uuid(c.ClientID, "clientId")
	if utf8.RuneCountInString(c.ClientSecret) != 40 {
		code := "too_small"
		if utf8.RuneCountInString(c.ClientSecret) > 40 {
			code = "too_big"
		}
		check.add(code, "String must contain exactly 40 character(s)", "clientSecret")
	}
	check.url(c.DCEURL, "dceUrl")
	if !azureDCRPattern.MatchString(c.DCRID) {
		check.add("custom", "DCR ID must be in dcr-*** format", "dcrId")
	}
	check.length(c.CLTName, 1, 255, "cltName")
	return check.issues
}

type CriblCredentials struct {
	URL   string `json:"url"`
	Token string `json:"token"`
}

func (c *CriblCredentials) Validate() []CredentialIssue {
	var check credentialCheck
	// Zod checks the URL before trimming it, so surrounding whitespace is refused rather than cut.
	check.url(c.URL, "url")
	c.URL, c.Token = strings.TrimSpace(c.URL), strings.TrimSpace(c.Token)
	check.length(c.Token, 21, 255, "token")
	return check.issues
}

type CustomHeader struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

type CustomCredentials struct {
	URL     string         `json:"url"`
	Headers []CustomHeader `json:"headers"`
}

func (c *CustomCredentials) Validate() []CredentialIssue {
	var check credentialCheck
	check.url(c.URL, "url")
	c.URL = strings.TrimSpace(c.URL)
	if c.Headers == nil {
		check.add("invalid_type", "Required", "headers")
	}
	for i, header := range c.Headers {
		check.length(header.Key, 1, 0, "headers", i, "key")
		if header.Key == "" || strings.ContainsAny(header.Key, "\n\r") {
			check.add("custom", "Header keys cannot contain newlines or carriage returns", "headers", i, "key")
		}
		check.length(header.Value, 1, 0, "headers", i, "value")
		if header.Value == "" || strings.ContainsAny(header.Value, "\n\r") {
			check.add("custom", "Header values cannot contain newlines or carriage returns", "headers", i, "value")
		}
	}
	return check.issues
}

type DatadogCredentials struct {
	URL   string `json:"url"`
	Token string `json:"token"`
}

func (c *DatadogCredentials) Validate() []CredentialIssue {
	var check credentialCheck
	check.url(c.URL, "url")
	c.URL, c.Token = strings.TrimSpace(c.URL), strings.TrimSpace(c.Token)
	if !datadogKeyPattern.MatchString(c.Token) {
		check.add("custom", "Invalid Datadog API key format", "token")
	}
	return check.issues
}

// SplunkDefaultHECPort is what credentials stored before the port existed resolve to.
const SplunkDefaultHECPort = 8088

type SplunkCredentials struct {
	Hostname string `json:"hostname"`
	Port     *int   `json:"port,omitempty"`
	Token    string `json:"token"`
}

func (c *SplunkCredentials) Validate() []CredentialIssue {
	var check credentialCheck
	c.Hostname = strings.TrimSpace(c.Hostname)
	check.length(c.Hostname, 1, 255, "hostname")
	switch parsed, err := url.Parse("https://" + c.Hostname); {
	case strings.Contains(c.Hostname, "://"):
		check.add("custom", "Hostname should not include protocol", "hostname")
	case err != nil || parsed.Hostname() == "":
		check.add("custom", "Invalid hostname", "hostname")
	case parsed.Hostname() != c.Hostname || parsed.Host != c.Hostname:
		check.add("custom", "Must be a valid hostname without port or path", "hostname")
	}
	if c.Port != nil && *c.Port < 1 {
		check.add("too_small", "Number must be greater than or equal to 1", "port")
	}
	if c.Port != nil && *c.Port > 65535 {
		check.add("too_big", "Number must be less than or equal to 65535", "port")
	}
	check.uuid(c.Token, "token")
	c.Token = strings.TrimSpace(c.Token)
	return check.issues
}

// CollectorURL is the HTTP Event Collector endpoint.
func (c *SplunkCredentials) CollectorURL() string {
	port := SplunkDefaultHECPort
	if c.Port != nil {
		port = *c.Port
	}
	return fmt.Sprintf("https://%s:%d/services/collector/event", c.Hostname, port)
}

type SumoLogicCredentials struct {
	URL   string `json:"url"`
	Token string `json:"token"`
}

func (c *SumoLogicCredentials) Validate() []CredentialIssue {
	var check credentialCheck
	check.url(c.URL, "url")
	c.URL, c.Token = strings.TrimSpace(c.URL), strings.TrimSpace(c.Token)
	check.length(c.Token, 1, 255, "token")
	return check.issues
}
