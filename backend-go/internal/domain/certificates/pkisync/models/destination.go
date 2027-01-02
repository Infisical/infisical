// Package models holds PKI sync destinations and stored syncs.
package models

import (
	"sort"
	"strings"
)

type Destination string

const (
	DestAzureKeyVault                 Destination = "azure-key-vault"
	DestAwsCertificateManager         Destination = "aws-certificate-manager"
	DestAwsSecretsManager             Destination = "aws-secrets-manager"
	DestAwsElasticLoadBalancer        Destination = "aws-elastic-load-balancer"
	DestChef                          Destination = "chef"
	DestGcpCertificateManager         Destination = "gcp-certificate-manager"
	DestCloudflareCustomCertificate   Destination = "cloudflare-custom-certificate"
	DestNetScaler                     Destination = "netscaler"
	DestPaloAltoNetworks              Destination = "palo-alto-networks"
	DestPaloAltoNetworksSslTlsProfile Destination = "palo-alto-networks-ssl-tls-profile"
	DestF5BigIp                       Destination = "f5-big-ip"
	DestKempLoadMaster                Destination = "kemp-loadmaster"
	DestImperva                       Destination = "imperva"
	DestLinuxServer                   Destination = "linux-server"
	DestWindowsServer                 Destination = "windows-server"
	DestWindowsCertificateStore       Destination = "windows-certificate-store"
	DestNutanixPrismCentral           Destination = "nutanix-prism-central"
)

// Naming is the certificate-name rule a destination enforces.
type Naming struct {
	DefaultSchema       string
	ForbiddenCharacters string
	AllowedPattern      string
	MaxLength           int
	MinLength           int
}

// Option describes what a destination supports, as listed to clients.
type Option struct {
	Name                     string
	Destination              Destination
	Connection               string
	AdditionalConnections    []string
	CanImportCertificates    bool
	CanRemoveCertificates    bool
	CanRunPostSyncCommand    bool
	CanRunHealthCheckCommand bool
	MaxCertificates          *int
	Naming                   *Naming
	UnsupportedExportFormats []string
}

func one() *int { n := 1; return &n }

const (
	winForbidden = "/\\\x00:*?\"<>|"
	winPattern   = "^[a-zA-Z0-9._-]{1,200}$"
)

var windowsNaming = &Naming{DefaultSchema: "{{commonName}}", ForbiddenCharacters: winForbidden, AllowedPattern: winPattern, MaxLength: 200, MinLength: 1}

var paloAltoNaming = &Naming{DefaultSchema: "INF-{{shortCertificateId}}", ForbiddenCharacters: "!@#$%^&*()+=[]{}|\\:;\"'<>,.?/~` ", AllowedPattern: "^[a-zA-Z0-9_-]{1,31}$", MaxLength: 31, MinLength: 1}

var options = []Option{
	{Name: "Azure Key Vault", Destination: DestAzureKeyVault, Connection: "azure-key-vault", CanRemoveCertificates: true,
		Naming: &Naming{DefaultSchema: "Infisical-PKI-Sync-{{certificateId}}", ForbiddenCharacters: "!@#$%^&*()+=[]{}|\\:;\"'<>,.?/~` _", AllowedPattern: "^[a-zA-Z0-9-]{1,127}$", MaxLength: 127, MinLength: 1}},
	{Name: "AWS Certificate Manager", Destination: DestAwsCertificateManager, Connection: "aws", CanRemoveCertificates: true,
		Naming: &Naming{DefaultSchema: "Infisical-{{certificateId}}", ForbiddenCharacters: "!@#$%^&*()+={}[]|\\:;\"'<>,.?/~`", AllowedPattern: "^[a-zA-Z0-9\\s\\-_]{1,256}$", MaxLength: 256, MinLength: 1}},
	{Name: "AWS Secrets Manager", Destination: DestAwsSecretsManager, Connection: "aws", CanRemoveCertificates: true,
		Naming: &Naming{DefaultSchema: "infisical-{{certificateId}}", ForbiddenCharacters: " @#$%^&*()+=[]{}|;':\"<>?,./", AllowedPattern: "^[\\w-]+$", MaxLength: 512, MinLength: 1}},
	{Name: "AWS Elastic Load Balancer", Destination: DestAwsElasticLoadBalancer, Connection: "aws", CanRemoveCertificates: true},
	{Name: "Chef", Destination: DestChef, Connection: "chef", CanRemoveCertificates: true},
	{Name: "GCP Certificate Manager", Destination: DestGcpCertificateManager, Connection: "gcp", CanRemoveCertificates: true,
		Naming: &Naming{DefaultSchema: "infisical-{{certificateId}}", ForbiddenCharacters: "!@#$%^&*()+=[]{}|\\:;\"'<>,.?/~`_ ", AllowedPattern: "^[a-z][a-z0-9-]{0,62}$", MaxLength: 63, MinLength: 1}},
	{Name: "Cloudflare Custom SSL Certificate", Destination: DestCloudflareCustomCertificate, Connection: "cloudflare", CanRemoveCertificates: true,
		Naming: &Naming{DefaultSchema: "Infisical-{{certificateId}}", ForbiddenCharacters: "!@#$%^&*()+=[]{}|\\:;\"'<>,.?/~` ", AllowedPattern: "^[a-zA-Z0-9-_]{1,255}$", MaxLength: 255, MinLength: 1}},
	{Name: "NetScaler", Destination: DestNetScaler, Connection: "netscaler", CanRemoveCertificates: true,
		Naming: &Naming{DefaultSchema: "Infisical-{{certificateId}}", ForbiddenCharacters: "!@#$%^&*()+=[]{}|\\:;\"'<>,?/~` ", AllowedPattern: "^[a-zA-Z0-9._-]{1,63}$", MaxLength: 63, MinLength: 1}},
	{Name: "Palo Alto Networks", Destination: DestPaloAltoNetworks, Connection: "palo-alto-networks", CanRemoveCertificates: true, Naming: paloAltoNaming},
	{Name: "Palo Alto Networks SSL/TLS Profile", Destination: DestPaloAltoNetworksSslTlsProfile, Connection: "palo-alto-networks", CanRemoveCertificates: true, Naming: paloAltoNaming, MaxCertificates: one()},
	{Name: "F5 BIG-IP", Destination: DestF5BigIp, Connection: "f5-big-ip", CanRemoveCertificates: true,
		Naming: &Naming{DefaultSchema: "Infisical-{{certificateId}}", ForbiddenCharacters: "!@#$%^&*()+=[]{}|\\:;\"'<>,?/~` ", AllowedPattern: "^[a-zA-Z0-9._-]{1,255}$", MaxLength: 255, MinLength: 1}},
	{Name: "Kemp LoadMaster", Destination: DestKempLoadMaster, Connection: "kemp-loadmaster", CanRemoveCertificates: true,
		Naming: &Naming{DefaultSchema: "Infisical-{{certificateId}}", ForbiddenCharacters: "!@#$%^&*()+=[]{}|\\:;\"'<>,?/~` ", AllowedPattern: "^[a-zA-Z0-9._-]{1,251}$", MaxLength: 251, MinLength: 1}},
	{Name: "Imperva", Destination: DestImperva, Connection: "imperva", CanRemoveCertificates: true, MaxCertificates: one()},
	{Name: "Linux Server", Destination: DestLinuxServer, Connection: "ssh", AdditionalConnections: []string{"ldap"}, CanRemoveCertificates: true,
		CanRunPostSyncCommand: true, CanRunHealthCheckCommand: true,
		Naming: &Naming{DefaultSchema: "{{commonName}}", ForbiddenCharacters: winForbidden, AllowedPattern: winPattern, MaxLength: 200, MinLength: 1}},
	{Name: "Windows Server", Destination: DestWindowsServer, Connection: "winrm", AdditionalConnections: []string{"ldap"}, CanRemoveCertificates: true,
		CanRunPostSyncCommand: true, CanRunHealthCheckCommand: true, Naming: windowsNaming},
	{Name: "Windows Server Certificate Store", Destination: DestWindowsCertificateStore, Connection: "winrm", AdditionalConnections: []string{"ldap"},
		CanRemoveCertificates: true, CanRunPostSyncCommand: true, CanRunHealthCheckCommand: true, Naming: windowsNaming},
	{Name: "Nutanix Prism Central", Destination: DestNutanixPrismCentral, Connection: "nutanix-prism-central", MaxCertificates: one()},
}

// Options lists every destination sorted by name. In FIPS mode the server destinations, which write
// keystores, report the Java KeyStore format as unsupported.
func Options(fips bool) []Option {
	out := make([]Option, len(options))
	copy(out, options)
	for i := range out {
		if fips && (out[i].Destination == DestLinuxServer || out[i].Destination == DestWindowsServer) {
			out[i].UnsupportedExportFormats = []string{"jks"}
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name) })
	return out
}

// OptionFor returns the capabilities of destination d.
func OptionFor(d Destination) (Option, bool) {
	for _, o := range options {
		if o.Destination == d {
			return o, true
		}
	}
	return Option{}, false
}

// Valid reports whether d is a known destination.
func (d Destination) Valid() bool {
	for _, o := range options {
		if o.Destination == d {
			return true
		}
	}
	return false
}

// Destinations lists every destination in registration order.
func Destinations() []Destination {
	out := make([]Destination, len(options))
	for i, o := range options {
		out[i] = o.Destination
	}
	return out
}
