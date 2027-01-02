// Package models holds the proxied service, its credentials and the rules both must satisfy.
//
// A proxied service tells the agent proxy which hosts it brokers and which secrets it puts on the
// wire for them. It lives in a secret folder. Its credentials are replaced as a set, so they are
// plain values validated together rather than entities with a life of their own.
package models

import (
	"fmt"
	"net/netip"
	"regexp"
	"strconv"
	"strings"
)

var hostLabels = regexp.MustCompile(`(?i)^(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$`)

// HostPatternIssues lists what is wrong with a comma-separated host pattern, one message per bad
// entry. The matching grammar lives in the agent proxy CLI (packages/agentproxy/match.go).
func HostPatternIssues(pattern string) []string {
	var issues []string
	for _, entry := range strings.Split(pattern, ",") {
		if issue := hostEntryIssue(strings.TrimSpace(entry)); issue != "" {
			issues = append(issues, issue)
		}
	}
	return issues
}

func hostEntryIssue(entry string) string {
	if entry == "" {
		return "Host pattern has an empty entry"
	}
	if strings.Contains(entry, "://") {
		return fmt.Sprintf(`"%s" must not include a scheme (e.g. https://)`, entry)
	}
	hostPort, _, _ := strings.Cut(entry, "/")

	// Brackets tell the colons of an IPv6 address from the one before the port.
	if strings.HasPrefix(hostPort, "[") {
		address, afterBracket, closed := strings.Cut(hostPort[1:], "]")
		if !closed {
			return fmt.Sprintf(`"%s" has an unclosed IPv6 bracket`, entry)
		}
		if !isIPv6(address) {
			return fmt.Sprintf(`"%s" is not a valid IPv6 address`, entry)
		}
		if afterBracket != "" && (!strings.HasPrefix(afterBracket, ":") || !isPort(afterBracket[1:])) {
			return fmt.Sprintf(`"%s" has an invalid port`, entry)
		}
		return ""
	}

	host := hostPort
	if colon := strings.LastIndex(hostPort, ":"); colon != -1 {
		host = hostPort[:colon]
		if !isPort(hostPort[colon+1:]) {
			return fmt.Sprintf(`"%s" has an invalid port`, entry)
		}
	}
	if !hostLabels.MatchString(host) {
		return fmt.Sprintf(`"%s" is not a valid host pattern`, entry)
	}
	return ""
}

func isIPv6(s string) bool {
	if strings.Contains(s, "%") {
		return false
	}
	addr, err := netip.ParseAddr(s)
	return err == nil && addr.Is6()
}

func isPort(s string) bool {
	for _, c := range s {
		if c < '0' || c > '9' {
			return false
		}
	}
	port, err := strconv.Atoi(s)
	return err == nil && port >= 1 && port <= 65535
}
