package models

import (
	"errors"
	"fmt"
	"math/big"
	"net/netip"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// HostnamesOrIPsMessage explains what a KMIP server's hostname list accepts.
const HostnamesOrIPsMessage = "Each hostname or IP must be a hostname (such as kmip.example.com or localhost) or an IP address"

// MaxHostnamesOrIPsLength is the width of the columns the list is stored in.
const MaxHostnamesOrIPsLength = 4096

var ErrHostnamesOrIPsTooLong = errors.New("Hostnames or IPs must be at most 4096 characters")

// AltNameType is the kind of subject alternative name a server certificate carries.
type AltNameType string

const (
	AltNameDNS AltNameType = "dns"
	AltNameIP  AltNameType = "ip"
)

var hostnameLabel = regexp.MustCompile(`^[a-zA-Z0-9\x{00a1}-\x{ffff}]([a-zA-Z0-9\x{00a1}-\x{ffff}-]{0,61}[a-zA-Z0-9\x{00a1}-\x{ffff}])?$`)

// AltNameTypeOf classifies a name a KMIP server is reached at: an IP address, or a hostname
// (a wildcard and a single label such as "localhost" both count). Anything else, an email
// address included, has no type.
func AltNameTypeOf(altName string) (AltNameType, bool) {
	if addr, err := netip.ParseAddr(altName); err == nil && addr.Zone() == "" {
		return AltNameIP, true
	}
	host := strings.TrimPrefix(altName, "*.")
	if host == "" {
		return "", false
	}
	labels := strings.Split(host, ".")
	for _, label := range labels {
		if !hostnameLabel.MatchString(label) {
			return "", false
		}
	}
	// A name whose last label is all digits is a malformed IP address, not a hostname.
	if _, err := strconv.Atoi(labels[len(labels)-1]); err == nil {
		return "", false
	}
	return AltNameDNS, true
}

// NormalizeHostnamesOrIPs trims a comma-separated list and rejoins it with ", ", refusing an entry a
// certificate cannot carry. The empty list is allowed.
func NormalizeHostnamesOrIPs(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", nil
	}
	names := strings.Split(raw, ",")
	for i := range names {
		names[i] = strings.TrimSpace(names[i])
		if _, ok := AltNameTypeOf(names[i]); !ok {
			return "", errors.New(HostnamesOrIPsMessage)
		}
	}
	joined := strings.Join(names, ", ")
	if len(joined) > MaxHostnamesOrIPsLength {
		return "", ErrHostnamesOrIPsTooLong
	}
	return joined, nil
}

// MinServerCertTTL is the shortest lifetime a KMIP server certificate may have. The floor catches
// "1m", which reads as one minute rather than one month.
const MinServerCertTTL = time.Hour

// DefaultServerCertTTL applies to a server with no TTL of its own.
const DefaultServerCertTTL = "1y"

var ttlPattern = regexp.MustCompile(`^(-?\d*\.?\d+) *([a-z]*)$`)

// ParseTTL reads a duration in the format of the npm `ms` package ("12h", "30d", "1y"); a bare
// number is milliseconds.
func ParseTTL(ttl string) (time.Duration, error) {
	if len(ttl) == 0 || len(ttl) > 100 {
		return 0, fmt.Errorf("%q is not a duration", ttl)
	}
	match := ttlPattern.FindStringSubmatch(strings.ToLower(ttl))
	if match == nil {
		return 0, fmt.Errorf("%q is not a duration", ttl)
	}
	amount, err := strconv.ParseFloat(match[1], 64)
	if err != nil {
		return 0, fmt.Errorf("%q is not a duration", ttl)
	}
	var unit time.Duration
	switch match[2] {
	case "", "ms", "msec", "msecs", "millisecond", "milliseconds":
		unit = time.Millisecond
	case "s", "sec", "secs", "second", "seconds":
		unit = time.Second
	case "m", "min", "mins", "minute", "minutes":
		unit = time.Minute
	case "h", "hr", "hrs", "hour", "hours":
		unit = time.Hour
	case "d", "day", "days":
		unit = 24 * time.Hour
	case "w", "week", "weeks":
		unit = 7 * 24 * time.Hour
	case "y", "yr", "yrs", "year", "years":
		unit = time.Duration(365.25 * 24 * float64(time.Hour))
	default:
		return 0, fmt.Errorf("%q is not a duration", ttl)
	}
	return time.Duration(amount * float64(unit)), nil
}

// TTLAtLeastFloor reports whether ttl parses and is no shorter than MinServerCertTTL.
func TTLAtLeastFloor(ttl string) bool {
	d, err := ParseTTL(ttl)
	return err == nil && d >= MinServerCertTTL
}

// SerialNumberLength is the hex length serial numbers are stored at (20 bytes).
const SerialNumberLength = 40

var (
	hexDigits     = regexp.MustCompile(`^[0-9a-fA-F]+$`)
	decimalDigits = regexp.MustCompile(`^[0-9]+$`)
)

// SerialNumberCandidates returns the stored spellings a presented serial number could have. TLS
// stacks report a serial as hex or as decimal, and an all-digit value is ambiguous, so both readings
// are returned, each as 40 lowercase hex characters.
func SerialNumberCandidates(raw string) []string {
	raw = strings.TrimSpace(raw)
	var candidates []string
	add := func(hexValue string) {
		hexValue = strings.ToLower(strings.TrimLeft(hexValue, "0"))
		padded := hexValue
		if len(hexValue) < SerialNumberLength {
			padded = strings.Repeat("0", SerialNumberLength-len(hexValue)) + hexValue
		}
		for _, existing := range candidates {
			if existing == padded {
				return
			}
		}
		candidates = append(candidates, padded)
	}
	if hexDigits.MatchString(raw) {
		add(raw)
	}
	if decimalDigits.MatchString(raw) {
		if n, ok := new(big.Int).SetString(raw, 10); ok {
			add(n.Text(16))
		}
	}
	return candidates
}
