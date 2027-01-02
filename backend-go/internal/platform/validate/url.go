package validate

import (
	"net/url"
	"regexp"
	"strings"
	"unicode/utf16"
)

var (
	azureKeyVaultHostPattern         = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]*[a-z0-9])?\.vault\.azure\.net$`)
	azureAppConfigurationHostPattern = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.privatelink)?\.azconfig\.io$`)
)

// IsValidAzureKeyVaultURL accepts only a Key Vault data-plane base URL,
// https://<vault-name>.vault.azure.net, with nothing after an optional trailing slash.
func IsValidAzureKeyVaultURL(raw string) bool {
	// The WHATWG parser the TypeScript backend uses ignores surrounding spaces and control characters.
	parsed, err := url.Parse(strings.Trim(raw, "\x00\x01\x02\x03\x04\x05\x06\x07\x08\t\n\x0b\x0c\r\x0e\x0f\x10\x11\x12\x13\x14\x15\x16\x17\x18\x19\x1a\x1b\x1c\x1d\x1e\x1f "))
	if err != nil || !strings.EqualFold(parsed.Scheme, "https") || parsed.Opaque != "" {
		return false
	}
	if parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
		return false
	}
	// 443 is https's default port, which that parser drops.
	if port := parsed.Port(); port != "" && port != "443" {
		return false
	}
	if parsed.Path != "" && parsed.Path != "/" {
		return false
	}
	return azureKeyVaultHostPattern.MatchString(strings.ToLower(parsed.Hostname()))
}

// IsValidAzureAppConfigurationURL accepts only the bare origin https://<store>.azconfig.io (or its
// privatelink form): requests append paths to the raw string, so not even a trailing slash may follow.
func IsValidAzureAppConfigurationURL(raw string) bool {
	host, isHTTPS := strings.CutPrefix(strings.ToLower(raw), "https://")
	return isHTTPS && azureAppConfigurationHostPattern.MatchString(host)
}

// FQDNOptions loosen IsFQDN. The zero value is the strict default: a TLD is required, and
// underscores, a trailing dot, a numeric TLD, a leading wildcard and over-long labels are refused.
type FQDNOptions struct {
	AllowMissingTLD  bool
	AllowUnderscores bool
	AllowTrailingDot bool
	AllowNumericTLD  bool
	AllowWildcard    bool
	IgnoreMaxLength  bool
}

var (
	fqdnTLDPattern       = regexp.MustCompile(`(?i)^([a-z\x{00A1}-\x{00A8}\x{00AA}-\x{D7FF}\x{F900}-\x{FDCF}\x{FDF0}-\x{FFEF}]{2,}|xn[a-z0-9-]{2,})$`)
	fqdnNumericPattern   = regexp.MustCompile(`^\d+$`)
	fqdnPartPattern      = regexp.MustCompile(`(?i)^[a-z_\x{00a1}-\x{ffff}0-9-]+$`)
	fqdnFullWidthPattern = regexp.MustCompile(`[\x{ff01}-\x{ff5e}]`)
)

// IsFQDN follows validator.js's isFQDN, which the TypeScript backend vendors.
func IsFQDN(name string, opts FQDNOptions) bool {
	if opts.AllowTrailingDot {
		name = strings.TrimSuffix(name, ".")
	}
	if opts.AllowWildcard {
		name = strings.TrimPrefix(name, "*.")
	}

	parts := strings.Split(name, ".")
	tld := parts[len(parts)-1]

	if !opts.AllowMissingTLD {
		if len(parts) < 2 {
			return false
		}
		if !opts.AllowNumericTLD && !fqdnTLDPattern.MatchString(tld) {
			return false
		}
		if strings.ContainsAny(tld, "\t\n\f\r ") {
			return false
		}
	}
	if !opts.AllowNumericTLD && fqdnNumericPattern.MatchString(tld) {
		return false
	}

	for _, part := range parts {
		if !opts.IgnoreMaxLength && len(utf16.Encode([]rune(part))) > 63 {
			return false
		}
		if !fqdnPartPattern.MatchString(part) || fqdnFullWidthPattern.MatchString(part) {
			return false
		}
		if strings.HasPrefix(part, "-") || strings.HasSuffix(part, "-") {
			return false
		}
		if !opts.AllowUnderscores && strings.Contains(part, "_") {
			return false
		}
	}
	return true
}
