package models

import (
	"fmt"
	"net/netip"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/infisical/api/internal/platform/errutil"
)

// Limits on what a hook holds (agent-vault-hook-fns.ts).
const (
	MaxNameLength        = 64
	MaxDescriptionLength = 256
	MaxURLLength         = 2048
	MinSecretLength      = 32
	MaxSecretLength      = 512
)

// NotOnPlanMessage refuses a hook change the org's plan doesn't include.
const NotOnPlanMessage = "Hooks aren't included in your plan, so they can't be added or changed. Existing hooks keep working. Upgrade to add one."

const (
	noControlCharsMessage = "This can't contain line breaks or other control characters. Check for a stray newline if you pasted it."
	urlExample            = "https://hooks.example.com/agent-vault"
	urlStrayMessage       = "Enter a URL without backslashes or stray % signs, as in " + urlExample + "."
	urlInvalidMessage     = "The hook URL isn't a valid URL. Enter the full address, as in " + urlExample + "."
)

var (
	slugPattern        = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)
	controlChars       = regexp.MustCompile(`[\x00-\x1f\x7f]`)
	urlScheme          = regexp.MustCompile(`(?i)^https?://`)
	percentEscape      = regexp.MustCompile(`(?i)%[0-9a-f]{2}`)
	secretPattern      = regexp.MustCompile(`^[\x21-\x7e]+$`)
	forbiddenHostRunes = "\x00\t\n\r #/:<>?@[\\]^|%"
	ipv4NumberPattern  = regexp.MustCompile(`^(0[xX][0-9a-fA-F]*|[0-9]+)$`)
)

// Fields are a hook's checked, normalized inputs.
type Fields struct {
	Name        string
	Description *string
	URL         string
	Secret      string
}

// CheckName trims name and returns it with the issues the slug schema reports for it.
func CheckName(name string, path ...any) (string, []errutil.Issue) {
	name = strings.TrimSpace(name)
	var issues []errutil.Issue
	if name == "" {
		issues = append(issues, errutil.TooSmall(errutil.SizeString, 1, "Name field must be at least 1 lowercase character", path...))
	}
	if utf16Len(name) > MaxNameLength {
		issues = append(issues, errutil.TooBig(errutil.SizeString, MaxNameLength, fmt.Sprintf("Name field must be at most %d lowercase characters", MaxNameLength), path...))
	}
	if name != "" && !slugPattern.MatchString(name) {
		issues = append(issues, errutil.Custom("Name field can only contain lowercase letters, numbers, and hyphens", path...))
	}
	return name, issues
}

// CheckDescription trims description; a blank one is stored as null.
func CheckDescription(description string, path ...any) (*string, []errutil.Issue) {
	description = strings.TrimSpace(description)
	var issues []errutil.Issue
	if utf16Len(description) > MaxDescriptionLength {
		issues = append(issues, errutil.TooBig(errutil.SizeString, MaxDescriptionLength, "A description can be at most 256 characters", path...))
	}
	if controlChars.MatchString(description) {
		issue := errutil.InvalidString("regex", path...)
		issue.Message = noControlCharsMessage
		issues = append(issues, issue)
	}
	if description == "" {
		return nil, issues
	}
	return &description, issues
}

// CheckURL trims url and returns it with the issues the hook URL schema reports.
func CheckURL(url string, path ...any) (string, []errutil.Issue) {
	url = strings.TrimSpace(url)
	var issues []errutil.Issue
	if url == "" {
		return url, append(issues, errutil.TooSmall(errutil.SizeString, 1, "Enter the hook URL.", path...))
	}
	if utf16Len(url) > MaxURLLength {
		issues = append(issues, errutil.TooBig(errutil.SizeString, MaxURLLength, fmt.Sprintf("The hook URL can be at most %d characters.", MaxURLLength), path...))
	}
	if problem := URLProblem(url); problem != "" {
		issues = append(issues, errutil.Custom(problem, path...))
	}
	return url, issues
}

// CheckSecret returns at most one issue, so an empty field doesn't show three. The secret is never trimmed: the
// proxy signs with it as typed.
func CheckSecret(secret string, path ...any) []errutil.Issue {
	var message string
	switch {
	case secret == "":
		message = "Enter a secret for the hook."
	case !secretPattern.MatchString(secret):
		message = "The hook secret can only use letters, numbers and symbols, with no spaces."
	case len(secret) < MinSecretLength:
		message = fmt.Sprintf("The hook secret must be at least %d characters.", MinSecretLength)
	case len(secret) > MaxSecretLength:
		message = fmt.Sprintf("The hook secret can be at most %d characters.", MaxSecretLength)
	default:
		return nil
	}
	return []errutil.Issue{errutil.Custom(message, path...)}
}

// URLProblem is describeHookUrlProblem: the first thing wrong with a trimmed, non-empty hook URL, or "". The URL
// is shown in reads, audit logs and session details, so it must not carry credentials.
func URLProblem(raw string) string {
	if controlChars.MatchString(raw) {
		return noControlCharsMessage
	}
	if !utf8.ValidString(raw) {
		return "The hook URL contains invalid text. Copy the URL and try again."
	}
	for _, r := range raw {
		if unicode.IsSpace(r) || r == '\uFEFF' {
			return "The hook URL can't contain spaces."
		}
	}
	if strings.Contains(raw, "{{") {
		return "Variables aren't supported in the hook URL. Enter the URL itself."
	}
	// Checked on the raw text because URL parsers accept "https:host" and backslashes as if they were "https://".
	if !urlScheme.MatchString(raw) {
		return "The hook URL must start with https:// or http://, as in " + urlExample + "."
	}
	if strings.Contains(raw, `\`) || strings.Contains(percentEscape.ReplaceAllString(raw, ""), "%") {
		return urlStrayMessage
	}
	afterScheme := raw[strings.Index(raw, "//")+2:]
	authority := afterScheme
	if end := strings.IndexAny(afterScheme, "/?#"); end != -1 {
		authority = afterScheme[:end]
	}
	if authority == "" {
		return urlInvalidMessage
	}
	userinfo, hostPort := "", authority
	if at := strings.LastIndex(authority, "@"); at != -1 {
		userinfo, hostPort = authority[:at], authority[at+1:]
	}
	if strings.Contains(hostPort, "%") {
		return urlStrayMessage
	}
	if !validHostPort(hostPort) {
		return urlInvalidMessage
	}
	if userinfo != "" && userinfo != ":" {
		return "The hook URL can't contain a username or password."
	}
	if strings.Contains(raw, "#") {
		return "The hook URL can't contain a fragment (the part after #)."
	}
	if strings.Contains(raw, "?") {
		return "Hook URLs can't include a query string."
	}
	return ""
}

// validHostPort approximates the WHATWG URL parser's host and port rules, which decide whether `new URL` throws.
func validHostPort(hostPort string) bool {
	host, port := hostPort, ""
	if strings.HasPrefix(hostPort, "[") {
		end := strings.Index(hostPort, "]")
		if end == -1 {
			return false
		}
		host, port = hostPort[:end+1], hostPort[end+1:]
		if port != "" && !strings.HasPrefix(port, ":") {
			return false
		}
		port = strings.TrimPrefix(port, ":")
		if !validIPv6(host[1:end]) {
			return false
		}
	} else if colon := strings.LastIndex(hostPort, ":"); colon != -1 {
		host, port = hostPort[:colon], hostPort[colon+1:]
	}
	if port != "" {
		n := 0
		for _, r := range port {
			if r < '0' || r > '9' {
				return false
			}
			n = n*10 + int(r-'0')
			if n > 65535 {
				return false
			}
		}
	}
	if host == "" {
		return false
	}
	if strings.HasPrefix(host, "[") {
		return true
	}
	if strings.ContainsAny(host, forbiddenHostRunes) {
		return false
	}
	return validIPv4IfNumeric(host)
}

func validIPv6(s string) bool {
	addr, err := netip.ParseAddr(s)
	return err == nil && addr.Is6() && addr.Zone() == ""
}

// validIPv4IfNumeric applies the WHATWG rule that a host whose last label is a number must be a valid IPv4 address.
func validIPv4IfNumeric(host string) bool {
	labels := strings.Split(strings.TrimSuffix(host, "."), ".")
	if !ipv4NumberPattern.MatchString(labels[len(labels)-1]) {
		return true
	}
	if len(labels) > 4 {
		return false
	}
	values := make([]uint64, len(labels))
	for i, label := range labels {
		v, ok := parseIPv4Number(label)
		if !ok {
			return false
		}
		values[i] = v
	}
	for _, v := range values[:len(values)-1] {
		if v > 255 {
			return false
		}
	}
	return values[len(values)-1] < uint64(1)<<(8*(5-len(values)))
}

func parseIPv4Number(label string) (uint64, bool) {
	if label == "" {
		return 0, false
	}
	base, digits := uint64(10), label
	switch {
	case strings.HasPrefix(label, "0x") || strings.HasPrefix(label, "0X"):
		base, digits = 16, label[2:]
	case len(label) > 1 && label[0] == '0':
		base, digits = 8, label[1:]
	}
	var v uint64
	for _, r := range strings.ToLower(digits) {
		var d uint64
		switch {
		case r >= '0' && r <= '9':
			d = uint64(r - '0')
		case r >= 'a' && r <= 'f':
			d = uint64(r-'a') + 10
		default:
			return 0, false
		}
		if d >= base {
			return 0, false
		}
		v = v*base + d
		if v > 1<<32 {
			return v, true
		}
	}
	return v, true
}

// utf16Len is a string's JavaScript length, which Zod's min and max count.
func utf16Len(s string) int {
	n := 0
	for _, r := range s {
		if r >= 0x10000 {
			n += 2
		} else {
			n++
		}
	}
	return n
}
