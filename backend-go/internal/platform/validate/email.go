package validate

import (
	_ "embed"
	"strings"
	"sync"

	"github.com/infisical/api/internal/platform/errutil"
)

//go:embed disposable_emails.txt
var disposableEmailList string

// disposableDomains is parsed on first use: the list is large and most processes never need it.
var disposableDomains = sync.OnceValue(func() map[string]struct{} {
	domains := make(map[string]struct{}, 40_000)
	for domain := range strings.SplitSeq(disposableEmailList, "\n") {
		if domain != "" {
			domains[domain] = struct{}{}
		}
	}
	return domains
})

// IsDisposableEmail reports whether any of the addresses uses a known throwaway mail domain.
func IsDisposableEmail(emails ...string) bool {
	domains := disposableDomains()
	for _, email := range emails {
		parts := strings.Split(email, "@")
		if len(parts) < 2 {
			continue
		}
		if _, listed := domains[strings.ToLower(strings.TrimSpace(parts[1]))]; listed {
			return true
		}
	}
	return false
}

var (
	isDomainLabel = Characters(AlphaNumeric, Hyphen)
	isTLD         = Characters(AlphaNumeric)
)

// IsValidEmailDomain requires at least two labels of letters, digits and inner hyphens, each at
// most 63 characters, and a top-level domain of at least two characters.
func IsValidEmailDomain(domain string) bool {
	labels := strings.Split(domain, ".")
	if len(labels) < 2 {
		return false
	}
	for _, label := range labels {
		if label == "" || len(label) > 63 {
			return false
		}
		if strings.HasPrefix(label, "-") || strings.HasSuffix(label, "-") || !isDomainLabel(label) {
			return false
		}
	}
	tld := labels[len(labels)-1]
	return len(tld) >= 2 && isTLD(tld)
}

func SanitizeEmail(email string) string {
	return strings.TrimSpace(strings.ToLower(email))
}

// CheckEmail returns a 400 naming what is wrong with an address a user typed.
func CheckEmail(email string) error {
	at := strings.Index(email, "@")
	// An address without "@" has no user part and is all domain, as in the TypeScript backend.
	userIdentifier, domain := "", email
	if at >= 0 {
		userIdentifier, domain = email[:at], email[at+1:]
	}

	switch {
	case domain == "":
		return errutil.BadRequest("Missing email domain")
	case !IsValidEmailDomain(domain):
		return errutil.BadRequest("Invalid email domain")
	case userIdentifier == "":
		return errutil.BadRequest("Missing user identifier in email")
	case SanitizeEmail(email) != email:
		return errutil.BadRequest("Email contains uppercase characters or leading/trailing whitespace")
	}
	return nil
}

// Gmail ignores dots in the local part, and googlemail.com is the same mailbox as gmail.com.
var dotlessLocalPartDomains = map[string]string{
	"gmail.com":      "gmail.com",
	"googlemail.com": "gmail.com",
}

// NormalizeEmail maps the spellings of one mailbox (sub-addressing, Gmail dots) onto one string, so
// rate limits keyed on it cannot be bypassed by changing a character. Malformed input comes back
// sanitized but otherwise untouched.
func NormalizeEmail(email string) string {
	sanitized := SanitizeEmail(email)

	// Domains never contain "@", so the last one is the separator even for a quoted local part.
	separator := strings.LastIndex(sanitized, "@")
	if separator <= 0 || separator == len(sanitized)-1 {
		return sanitized
	}
	localPart, domain := sanitized[:separator], sanitized[separator+1:]

	localPart, _, _ = strings.Cut(localPart, "+")
	canonicalDomain, isDotless := dotlessLocalPartDomains[domain]
	if isDotless {
		localPart = strings.ReplaceAll(localPart, ".", "")
		domain = canonicalDomain
	}

	// A local part made only of separators would collapse every such address onto one bucket and
	// throttle unrelated senders together.
	if localPart == "" {
		return sanitized
	}
	return localPart + "@" + domain
}

func IsAliasedEmail(email string) bool {
	return NormalizeEmail(email) != SanitizeEmail(email)
}
