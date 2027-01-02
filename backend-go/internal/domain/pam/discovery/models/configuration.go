package models

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"net/netip"
	"strconv"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/validate"
)

const (
	// MaxTargetHosts bounds how many hosts a Unix source's CIDR ranges may expand to.
	MaxTargetHosts           = 65536
	maxTargets               = 50
	maxCredentialAccounts    = 50
	maxWinRMCACertificateLen = 262_144
	defaultWinRMPort         = 5985
)

// ActiveDirectoryConfig is the configuration of an Active Directory source.
type ActiveDirectoryConfig struct {
	ScanLocalAccounts       bool    `json:"scanLocalAccounts"`
	DiscoverDependencies    bool    `json:"discoverDependencies"`
	WinRMPort               int     `json:"winrmPort"`
	UseWinRMHTTPS           bool    `json:"useWinrmHttps"`
	WinRMRejectUnauthorized bool    `json:"winrmRejectUnauthorized"`
	WinRMCACert             *string `json:"winrmCaCert,omitempty"`
}

// UnixConfig is the configuration of a Unix source: targets may be IPv4 addresses, IPv4 CIDR ranges or hostnames.
type UnixConfig struct {
	CIDRRanges           []string    `json:"cidrRanges"`
	CredentialAccountIDs []uuid.UUID `json:"credentialAccountIds"`
}

// DatabaseConfig is the configuration of a Postgres or SQL Server source: targets name instances outright.
type DatabaseConfig struct {
	Hosts                []string    `json:"hosts"`
	CredentialAccountIDs []uuid.UUID `json:"credentialAccountIds"`
}

// Configuration is a source's validated, default-filled configuration as stored.
type Configuration struct {
	raw                  json.RawMessage
	credentialAccountIDs []uuid.UUID
}

// RestoreConfiguration trusts a stored configuration.
func RestoreConfiguration(raw json.RawMessage) Configuration {
	var ids struct {
		CredentialAccountIDs []uuid.UUID `json:"credentialAccountIds"`
	}
	_ = json.Unmarshal(raw, &ids)
	return Configuration{raw: raw, credentialAccountIDs: ids.CredentialAccountIDs}
}

func (c Configuration) JSON() json.RawMessage { return c.raw }

// CredentialAccountIDs lists the primary credential account followed by the configuration's extra ones, deduplicated.
func (c Configuration) CredentialAccountIDs(primary uuid.UUID) []uuid.UUID {
	ids := []uuid.UUID{primary}
	seen := map[uuid.UUID]bool{primary: true}
	for _, id := range c.credentialAccountIDs {
		if !seen[id] {
			seen[id] = true
			ids = append(ids, id)
		}
	}
	return ids
}

// ParseConfiguration validates a configuration for the discovery type and fills its defaults.
// An absent or null configuration is treated as an empty object.
func ParseConfiguration(t Type, raw json.RawMessage) (Configuration, error) {
	fields, err := objectFields(raw)
	if err != nil {
		return Configuration{}, err
	}
	var value any
	var ids []uuid.UUID
	var issues []errutil.Issue
	switch t {
	case TypeActiveDirectory:
		value, issues = parseActiveDirectory(fields)
	case TypeUnix:
		var c UnixConfig
		c.CIDRRanges, issues = parseTargets(fields, "cidrRanges", true)
		c.CredentialAccountIDs, issues = appendIDs(fields, issues)
		value, ids = c, c.CredentialAccountIDs
	case TypePostgres, TypeMsSQL:
		var c DatabaseConfig
		c.Hosts, issues = parseTargets(fields, "hosts", false)
		c.CredentialAccountIDs, issues = appendIDs(fields, issues)
		value, ids = c, c.CredentialAccountIDs
	default:
		return Configuration{}, fmt.Errorf("discovery type '%s' is not supported", t)
	}
	if len(issues) > 0 {
		return Configuration{}, errutil.Issues(issues...)
	}
	out, err := json.Marshal(value)
	if err != nil {
		return Configuration{}, fmt.Errorf("encode discovery configuration: %w", err)
	}
	return Configuration{raw: out, credentialAccountIDs: ids}, nil
}

func objectFields(raw json.RawMessage) (map[string]json.RawMessage, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || string(trimmed) == "null" {
		return map[string]json.RawMessage{}, nil
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &fields); err != nil {
		return nil, errutil.Issues(errutil.InvalidType("object", jsonKind(trimmed)))
	}
	return fields, nil
}

func jsonKind(raw json.RawMessage) string {
	if len(raw) == 0 || string(raw) == "null" {
		return "undefined"
	}
	switch raw[0] {
	case '[':
		return "array"
	case '"':
		return "string"
	case 't', 'f':
		return "boolean"
	case '{':
		return "object"
	}
	return "number"
}

func present(fields map[string]json.RawMessage, key string) (json.RawMessage, bool) {
	v, ok := fields[key]
	if !ok || string(bytes.TrimSpace(v)) == "null" {
		return nil, false
	}
	return v, true
}

func parseBool(fields map[string]json.RawMessage, key string, fallback bool, issues []errutil.Issue) (bool, []errutil.Issue) {
	v, ok := present(fields, key)
	if !ok {
		return fallback, issues
	}
	var b bool
	if err := json.Unmarshal(v, &b); err != nil {
		return fallback, append(issues, errutil.InvalidType("boolean", jsonKind(v), key))
	}
	return b, issues
}

func parseActiveDirectory(fields map[string]json.RawMessage) (ActiveDirectoryConfig, []errutil.Issue) {
	c := ActiveDirectoryConfig{WinRMPort: defaultWinRMPort}
	var issues []errutil.Issue
	c.ScanLocalAccounts, issues = parseBool(fields, "scanLocalAccounts", true, issues)
	c.DiscoverDependencies, issues = parseBool(fields, "discoverDependencies", false, issues)
	c.UseWinRMHTTPS, issues = parseBool(fields, "useWinrmHttps", false, issues)
	c.WinRMRejectUnauthorized, issues = parseBool(fields, "winrmRejectUnauthorized", true, issues)
	if v, ok := present(fields, "winrmPort"); ok {
		port, issue := coercePort(v)
		if issue != nil {
			issues = append(issues, *issue)
		} else {
			c.WinRMPort = port
		}
	}
	if v, ok := present(fields, "winrmCaCert"); ok {
		var cert string
		if err := json.Unmarshal(v, &cert); err != nil {
			issues = append(issues, errutil.InvalidType("string", jsonKind(v), "winrmCaCert"))
		} else {
			cert = strings.TrimSpace(cert)
			if len([]rune(cert)) > maxWinRMCACertificateLen {
				issues = append(issues, errutil.TooBig(errutil.SizeString, maxWinRMCACertificateLen, "", "winrmCaCert"))
			}
			c.WinRMCACert = &cert
		}
	}
	return c, issues
}

// coercePort mirrors z.coerce.number().int().min(1).max(65535): numeric strings and booleans are coerced.
func coercePort(v json.RawMessage) (int, *errutil.Issue) {
	var n float64
	var s string
	var b bool
	switch {
	case json.Unmarshal(v, &n) == nil:
	case json.Unmarshal(v, &s) == nil:
		trimmed := strings.TrimSpace(s)
		if trimmed == "" {
			n = 0
		} else if parsed, err := strconv.ParseFloat(trimmed, 64); err == nil {
			n = parsed
		} else {
			issue := errutil.InvalidType("number", "nan", "winrmPort")
			return 0, &issue
		}
	case json.Unmarshal(v, &b) == nil:
		if b {
			n = 1
		}
	default:
		issue := errutil.InvalidType("number", jsonKind(v), "winrmPort")
		return 0, &issue
	}
	if n != math.Trunc(n) {
		issue := errutil.InvalidType("integer", "float", "winrmPort")
		return 0, &issue
	}
	if n < 1 {
		issue := errutil.TooSmall(errutil.SizeNumber, 1, "", "winrmPort")
		return 0, &issue
	}
	if n > 65535 {
		issue := errutil.TooBig(errutil.SizeNumber, 65535, "", "winrmPort")
		return 0, &issue
	}
	return int(n), nil
}

func parseTargets(fields map[string]json.RawMessage, key string, allowCIDR bool) ([]string, []errutil.Issue) {
	v, ok := present(fields, key)
	if !ok {
		return nil, []errutil.Issue{errutil.Required("array", key)}
	}
	var items []json.RawMessage
	if err := json.Unmarshal(v, &items); err != nil {
		return nil, []errutil.Issue{errutil.InvalidType("array", jsonKind(v), key)}
	}
	var issues []errutil.Issue
	targets := make([]string, 0, len(items))
	for i, item := range items {
		var s string
		if err := json.Unmarshal(item, &s); err != nil {
			issues = append(issues, errutil.InvalidType("string", jsonKind(item), key, i))
			continue
		}
		s = strings.TrimSpace(s)
		if s == "" {
			issues = append(issues, errutil.TooSmall(errutil.SizeString, 1, "", key, i))
		}
		targets = append(targets, s)
	}
	if len(items) < 1 {
		issues = append(issues, errutil.TooSmall(errutil.SizeArray, 1, "", key))
	}
	if len(items) > maxTargets {
		issues = append(issues, errutil.TooBig(errutil.SizeArray, maxTargets, "", key))
	}
	if len(issues) > 0 {
		return nil, issues
	}
	if !allowCIDR {
		for _, t := range targets {
			if !isValidHost(t) {
				return nil, []errutil.Issue{errutil.Custom("Each target must be a valid IPv4 address or hostname. CIDR ranges are not supported.", key)}
			}
		}
		return targets, nil
	}
	for _, t := range targets {
		if !isValidTarget(t) {
			return nil, []errutil.Issue{errutil.Custom("Each target must be a valid IPv4 address, IPv4 CIDR range, or hostname", key)}
		}
	}
	if _, err := ExpandTargets(targets); err != nil {
		return nil, []errutil.Issue{errutil.Custom(err.Error(), key)}
	}
	return targets, nil
}

func appendIDs(fields map[string]json.RawMessage, issues []errutil.Issue) ([]uuid.UUID, []errutil.Issue) {
	const key = "credentialAccountIds"
	v, ok := present(fields, key)
	if !ok {
		return nil, append(issues, errutil.Required("array", key))
	}
	var items []json.RawMessage
	if err := json.Unmarshal(v, &items); err != nil {
		return nil, append(issues, errutil.InvalidType("array", jsonKind(v), key))
	}
	ids := make([]uuid.UUID, 0, len(items))
	for i, item := range items {
		var s string
		if err := json.Unmarshal(item, &s); err != nil {
			issues = append(issues, errutil.InvalidType("string", jsonKind(item), key, i))
			continue
		}
		if !validate.IsUUID(s) {
			issues = append(issues, errutil.InvalidString("uuid", key, i))
			continue
		}
		ids = append(ids, uuid.MustParse(s))
	}
	if len(items) < 1 {
		issues = append(issues, errutil.TooSmall(errutil.SizeArray, 1, "", key))
	}
	if len(items) > maxCredentialAccounts {
		issues = append(issues, errutil.TooBig(errutil.SizeArray, maxCredentialAccounts, "", key))
	}
	return ids, issues
}

func parseIPv4(s string) (netip.Addr, bool) {
	addr, err := netip.ParseAddr(s)
	return addr, err == nil && addr.Is4()
}

// leadingInt mirrors parseInt: the leading decimal digits, or false when there are none.
func leadingInt(s string) (int, bool) {
	end := 0
	for end < len(s) && s[end] >= '0' && s[end] <= '9' {
		end++
	}
	if end == 0 || end > 3 {
		return 0, false
	}
	n, _ := strconv.Atoi(s[:end])
	return n, true
}

func isValidIPv4CIDR(s string) (netip.Addr, int, bool) {
	base, prefix, _ := strings.Cut(s, "/")
	addr, ok := parseIPv4(base)
	if !ok {
		return netip.Addr{}, 0, false
	}
	bits, ok := leadingInt(prefix)
	if !ok || bits > 32 {
		return netip.Addr{}, 0, false
	}
	return addr, bits, true
}

func isValidTarget(s string) bool {
	if strings.Contains(s, "/") {
		_, _, ok := isValidIPv4CIDR(s)
		return ok || validate.IsValidHostname(s)
	}
	_, ok := parseIPv4(s)
	return ok || validate.IsValidHostname(s)
}

func isValidHost(s string) bool {
	_, ok := parseIPv4(s)
	return ok || validate.IsValidHostname(s)
}

// ExpandTargets turns IPv4 CIDR ranges, bare addresses and hostnames into the deduplicated hosts to scan, in order.
// A range yields its usable hosts: the network and broadcast addresses are skipped for prefixes of /30 and wider.
func ExpandTargets(ranges []string) ([]string, error) {
	hosts := []string{}
	seen := map[string]bool{}
	add := func(h string) {
		if !seen[h] {
			seen[h] = true
			hosts = append(hosts, h)
		}
	}
	for _, r := range ranges {
		trimmed := strings.TrimSpace(r)
		if trimmed == "" {
			continue
		}
		if !strings.Contains(trimmed, "/") {
			add(trimmed)
			if len(hosts) > MaxTargetHosts {
				return nil, errutil.BadRequest("Targets expand to more than %d hosts", MaxTargetHosts)
			}
			continue
		}
		base, _, _ := strings.Cut(trimmed, "/")
		if _, ok := parseIPv4(base); !ok {
			return nil, errutil.BadRequest("Only IPv4 CIDR ranges are supported: %s", trimmed)
		}
		addr, bits, ok := isValidIPv4CIDR(trimmed)
		if !ok {
			return nil, errutil.BadRequest("Invalid CIDR range: %s", trimmed)
		}
		size := uint64(1) << (32 - bits)
		if uint64(len(hosts))+size > MaxTargetHosts {
			return nil, errutil.BadRequest("Targets expand to more than %d hosts", MaxTargetHosts)
		}
		network := netip.PrefixFrom(addr, bits).Masked().Addr().As4()
		start := uint32(network[0])<<24 | uint32(network[1])<<16 | uint32(network[2])<<8 | uint32(network[3])
		first, last := start, start+uint32(size-1)
		if bits <= 30 {
			first, last = start+1, last-1
		}
		for ip := first; ; ip++ {
			add(netip.AddrFrom4([4]byte{byte(ip >> 24), byte(ip >> 16), byte(ip >> 8), byte(ip)}).String())
			if ip == last {
				break
			}
		}
	}
	return hosts, nil
}
