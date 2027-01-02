package config

import (
	"encoding/base64"
	"fmt"
)

// TelemetryConfig is what tracing and metrics setup needs, read before the rest of the app starts.
type TelemetryConfig struct {
	UseOtel                    bool
	UseDatadogTracer           bool
	DropHighCardinalityMeters  bool
	HTTPInstrumentationEnabled bool

	OTLPURL          string
	OTLPUser         string
	OTLPPassword     string
	OTLPPushInterval int
	ExportType       string
	LogLevel         string

	TracerProfiling bool
	TracerVersion   string
	TracerEnv       string
	TracerService   string
	TracerHostname  string
}

func (c *Config) Telemetry() TelemetryConfig {
	return TelemetryConfig{
		UseOtel:                    c.OTELTelemetryCollectionEnabled,
		UseDatadogTracer:           c.ShouldUseDatadogTracer,
		DropHighCardinalityMeters:  c.OTELDropHighCardinalityMeters,
		HTTPInstrumentationEnabled: c.OTELHTTPInstrumentationEnabled,
		OTLPURL:                    c.OTELExportOTLPEndpoint,
		OTLPUser:                   c.OTELCollectorBasicAuthUsername,
		OTLPPassword:               c.OTELCollectorBasicAuthPassword,
		OTLPPushInterval:           c.OTELOTLPPushInterval,
		ExportType:                 c.OTELExportType,
		LogLevel:                   c.OTELDiagLogLevel,
		TracerProfiling:            c.DatadogProfilingEnabled,
		TracerVersion:              c.InfisicalPlatformVersion,
		TracerEnv:                  c.DatadogEnv,
		TracerService:              c.DatadogService,
		TracerHostname:             c.DatadogHostname,
	}
}

type PoolSize struct {
	Min int
	Max int
}

type DatabaseCredentials struct {
	ConnectionURI string
	RootCert      string
	ReadReplicas  []DBReadReplica
	Pool          PoolSize
	ReplicaPool   PoolSize
}

func (c *Config) DatabaseCredentials() DatabaseCredentials {
	return DatabaseCredentials{
		ConnectionURI: c.DBConnectionURI,
		RootCert:      c.DBRootCert,
		ReadReplicas:  c.DBReadReplicas,
		Pool:          PoolSize{Min: c.DBPoolMin, Max: c.DBPoolMax},
		ReplicaPool:   PoolSize{Min: c.DBReplicaPoolMin, Max: c.DBReplicaPoolMax},
	}
}

type SMTPOAuthConfig struct {
	TokenURL     string
	ClientID     string
	ClientSecret string
	Scope        string
	RefreshToken string
}

// SMTPOAuth returns nil when SMTP signs in with a password.
func (c *Config) SMTPOAuth() *SMTPOAuthConfig {
	if c.SMTPOAuthTokenURL == "" || c.SMTPOAuthClientID == "" {
		return nil
	}
	return &SMTPOAuthConfig{
		TokenURL:     c.SMTPOAuthTokenURL,
		ClientID:     c.SMTPOAuthClientID,
		ClientSecret: c.SMTPOAuthClientSecret,
		Scope:        c.SMTPOAuthScope,
		RefreshToken: c.SMTPOAuthRefreshToken,
	}
}

type SMTPAuthType string

const (
	SMTPAuthNone     SMTPAuthType = ""
	SMTPAuthPassword SMTPAuthType = "password"
	// The access token is not here: the mail service attaches the token source.
	SMTPAuthOAuth2 SMTPAuthType = "OAuth2"
)

type SMTPConfig struct {
	Host     string
	Port     int
	HeloName string
	AuthType SMTPAuthType
	User     string
	Password string
	// Secure means implicit TLS from the first byte, which is what port 465 expects.
	Secure                bool
	From                  string
	IgnoreTLS             bool
	RequireTLS            bool
	TLSRejectUnauthorized bool
	// TLSCustomCA is the PEM decoded from SMTP_CUSTOM_CA_CERT.
	TLSCustomCA string
}

func (c *Config) SMTP() SMTPConfig {
	smtp := SMTPConfig{
		Host:                  c.SMTPHost,
		Port:                  c.SMTPPort,
		HeloName:              c.SMTPHeloHost,
		Secure:                c.SMTPPort == 465,
		From:                  fmt.Sprintf(`"%s" <%s>`, c.SMTPFromName, c.SMTPFromAddress), //nolint:gocritic // %q would escape the name; the TS backend interpolates it as is
		IgnoreTLS:             c.SMTPIgnoreTLS,
		RequireTLS:            c.SMTPRequireTLS && !c.SMTPIgnoreTLS,
		TLSRejectUnauthorized: c.SMTPTLSRejectUnauthorized,
	}

	if c.SMTPCustomCACert != "" {
		// Node's base64 decoder skips what it cannot read, so a malformed value yields no usable CA
		// there too.
		if pem, err := base64.StdEncoding.DecodeString(c.SMTPCustomCACert); err == nil {
			smtp.TLSCustomCA = string(pem)
		}
	}

	switch {
	case c.SMTPUsername == "":
	case c.SMTPOAuth() != nil:
		smtp.AuthType = SMTPAuthOAuth2
		smtp.User = c.SMTPUsername
	case c.SMTPPassword != "":
		smtp.AuthType = SMTPAuthPassword
		smtp.User = c.SMTPUsername
		smtp.Password = c.SMTPPassword
	}
	return smtp
}
