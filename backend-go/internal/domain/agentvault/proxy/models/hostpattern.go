package models

import (
	"fmt"
	"net/netip"
	"regexp"
	"strconv"
	"strings"
)

// The host grammar is mirrored in the CLI (packages/agentvault/match.go), which does the matching at runtime.
// Spec: backend/src/ee/services/agent-vault/agent-vault-host-pattern-fns.ts.
// TODO(port): agent-vault-core — move to the shared Agent Vault package once it exists; services use it too.

const (
	DefaultHostPatternPort   = "443"
	MaxHostPatternLength     = 1024
	emptyHostPatternEntry    = "Host pattern has an empty entry"
	requiredHostPatternError = "Host pattern is required"
)

var hostLabelsRE = regexp.MustCompile(`(?i)^(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$`)

// HostPattern is one entry of a comma-separated host list.
type HostPattern struct {
	Host       string
	Port       string
	IsWildcard bool
	Key        string
}

// A leading zero is refused: the CLI compares ports as text, so ":0443" would never match ":443".
func isValidPort(port string) bool {
	if port == "" {
		return false
	}
	for _, c := range port {
		if c < '0' || c > '9' {
			return false
		}
	}
	n, err := strconv.Atoi(port)
	return err == nil && strconv.Itoa(n) == port && n >= 1 && n <= 65535
}

func parseHostSegment(segment, subject string) (*HostPattern, string) {
	raw := strings.TrimSpace(segment)
	if raw == "" {
		return nil, emptyHostPatternEntry
	}
	if strings.Contains(raw, "://") {
		return nil, fmt.Sprintf("\"%s\" must not include a scheme (e.g. https://)", raw)
	}
	if strings.Contains(raw, "/") {
		return nil, fmt.Sprintf("\"%s\" must not include a path. A %s covers a whole host, so remove everything from the first \"/\".", raw, subject)
	}
	invalidPort := fmt.Sprintf("\"%s\" has an invalid port. A port is 1 to 65535, with no leading zeros.", raw)

	var host, port string
	isIPv6 := false
	if strings.HasPrefix(raw, "[") {
		closing := strings.Index(raw, "]")
		if closing == -1 {
			return nil, fmt.Sprintf("\"%s\" has an unclosed IPv6 bracket", raw)
		}
		addr, err := netip.ParseAddr(raw[1:closing])
		if err != nil || !addr.Is6() || addr.Zone() != "" {
			return nil, fmt.Sprintf("\"%s\" is not a valid IPv6 address", raw)
		}
		if addr.Is4In6() {
			host = addr.Unmap().String()
		} else {
			host = addr.StringExpanded()
			isIPv6 = true
		}
		if after := raw[closing+1:]; after != "" {
			if !strings.HasPrefix(after, ":") || !isValidPort(after[1:]) {
				return nil, invalidPort
			}
			port = after[1:]
		}
	} else {
		host = raw
		if i := strings.LastIndex(raw, ":"); i != -1 {
			host = raw[:i]
			if !isValidPort(raw[i+1:]) {
				return nil, invalidPort
			}
			port = raw[i+1:]
		}
		host = strings.TrimSuffix(host, ".")
		if host == "*" {
			return nil, fmt.Sprintf("\"%s\" is too broad. A %s must name specific hosts.", raw, subject)
		}
		if !hostLabelsRE.MatchString(host) {
			return nil, fmt.Sprintf("\"%s\" is not a valid host pattern", raw)
		}
		host = strings.ToLower(host)
	}

	if port == "" {
		port = DefaultHostPatternPort
	}
	key := host + ":" + port
	if isIPv6 {
		key = "[" + host + "]:" + port
	}
	return &HostPattern{Host: host, Port: port, IsWildcard: strings.HasPrefix(host, "*."), Key: key}, ""
}

// ParseHostPatterns parses a comma-separated list and returns every problem found, in order.
func ParseHostPatterns(raw, subject string) ([]HostPattern, []string) {
	var patterns []HostPattern
	var problems []string
	for _, segment := range strings.Split(raw, ",") {
		pattern, problem := parseHostSegment(segment, subject)
		if problem != "" {
			problems = append(problems, problem)
			continue
		}
		duplicate := false
		for _, existing := range patterns {
			if existing.Key == pattern.Key {
				duplicate = true
				break
			}
		}
		if duplicate {
			problems = append(problems, fmt.Sprintf("\"%s\" is listed more than once", pattern.Key))
			continue
		}
		patterns = append(patterns, *pattern)
	}
	if len(patterns) == 0 {
		allEmpty := true
		for _, p := range problems {
			if p != emptyHostPatternEntry {
				allEmpty = false
			}
		}
		if allEmpty {
			return nil, []string{requiredHostPatternError}
		}
	}
	return patterns, problems
}
