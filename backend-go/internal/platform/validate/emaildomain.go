package validate

import (
	"fmt"
	"regexp"
	"strings"
)

const maxAllowedEmailDomainsLength = 255

func emailDomainEntries(allowedDomains string) []string {
	var entries []string
	for entry := range strings.SplitSeq(allowedDomains, ",") {
		if entry = strings.TrimSpace(entry); entry != "" {
			entries = append(entries, entry)
		}
	}
	return entries
}

// normalizeEmailDomain drops the legacy "@" prefix older configurations carry.
func normalizeEmailDomain(domain string) string {
	return strings.ToLower(strings.TrimSpace(strings.TrimPrefix(domain, "@")))
}

// NormalizeAllowedEmailDomains rewrites a comma-separated allow list as lowercase, de-duplicated
// domains joined by ", ".
func NormalizeAllowedEmailDomains(allowedDomains string) string {
	var normalized []string
	seen := map[string]struct{}{}
	for _, entry := range emailDomainEntries(allowedDomains) {
		domain := normalizeEmailDomain(entry)
		if _, duplicate := seen[domain]; duplicate {
			continue
		}
		seen[domain] = struct{}{}
		normalized = append(normalized, domain)
	}
	return strings.Join(normalized, ", ")
}

// ParseAllowedEmailDomains validates an allow list a user typed and returns its normalized form.
// problems holds one message per rule broken, in the order the TypeScript schema reports them.
func ParseAllowedEmailDomains(value string) (normalized string, problems []string) {
	entries := emailDomainEntries(value)
	var invalid []string
	for _, entry := range entries {
		if !IsValidEmailDomain(normalizeEmailDomain(entry)) {
			invalid = append(invalid, entry)
		}
	}

	if strings.TrimSpace(value) != "" && len(entries) == 0 {
		problems = append(problems, "Enter at least one valid email domain")
	}
	if len(invalid) > 0 {
		plural := ""
		if len(invalid) > 1 {
			plural = "s"
		}
		problems = append(problems, fmt.Sprintf("Invalid email domain%s: %s", plural, strings.Join(invalid, ", ")))
	}
	normalized = NormalizeAllowedEmailDomains(value)
	if len(normalized) > maxAllowedEmailDomainsLength {
		problems = append(problems, fmt.Sprintf("Email domains must be %d characters or fewer", maxAllowedEmailDomainsLength))
	}
	if len(problems) > 0 {
		return "", problems
	}
	return normalized, nil
}

var emailDomainSeparator = regexp.MustCompile(`,\s*`)

// MatchesAllowedEmailDomain reports whether the email's domain is on the allow list. An empty list
// allows every domain. A "*.example.com" entry matches example.com and its subdomains, and never
// a domain that merely starts with it (example.com.evil). Matching is case-insensitive.
func MatchesAllowedEmailDomain(email, allowedDomains string) bool {
	if strings.TrimSpace(allowedDomains) == "" {
		return true
	}

	parts := strings.Split(email, "@")
	if len(parts) != 2 || strings.TrimSpace(parts[1]) == "" {
		return false
	}
	emailDomain := strings.ToLower(strings.TrimSpace(parts[1]))

	for _, pattern := range emailDomainSeparator.Split(allowedDomains, -1) {
		pattern = normalizeEmailDomain(pattern)
		if pattern == "" {
			continue
		}
		if suffix, isWildcard := strings.CutPrefix(pattern, "*."); isWildcard {
			suffix = strings.TrimSpace(suffix)
			if suffix != "" && (emailDomain == suffix || strings.HasSuffix(emailDomain, "."+suffix)) {
				return true
			}
		} else if emailDomain == pattern {
			return true
		}
	}
	return false
}
