package models

import (
	"regexp"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

const (
	maxNameLength         = 64
	maxDescriptionLength  = 256
	NoControlCharsMessage = "This can't contain line breaks or other control characters. Check for a stray newline if you pasted it."
)

var (
	namePattern  = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)
	controlChars = regexp.MustCompile(`[\x00-\x1f\x7f]`)
)

// NormalizeName is slugSchema({ max: 64, field: "Name" }): trimmed, then a lowercase slug.
func NormalizeName(raw string) (string, error) {
	name := strings.TrimSpace(raw)
	switch {
	case len(name) < 1:
		return "", errutil.Invalid("Name field must be at least 1 lowercase character", "name")
	case len(name) > maxNameLength:
		return "", errutil.Invalid("Name field must be at most 64 lowercase characters", "name")
	case !namePattern.MatchString(name):
		return "", errutil.Invalid("Name field can only contain lowercase letters, numbers, and hyphens", "name")
	}
	return name, nil
}

// NormalizeDescription trims a description; blank and absent read the same, so blank becomes nil.
func NormalizeDescription(raw *string) (*string, error) {
	if raw == nil {
		return nil, nil
	}
	description := strings.TrimSpace(*raw)
	if len([]rune(description)) > maxDescriptionLength {
		return nil, errutil.Invalid("A description can be at most 256 characters", "description")
	}
	if controlChars.MatchString(description) {
		return nil, errutil.Invalid(NoControlCharsMessage, "description")
	}
	if description == "" {
		return nil, nil
	}
	return &description, nil
}

// ValidateSearch is the list search term: trimmed, at most 255 characters, no control characters.
func ValidateSearch(raw string) (string, error) {
	search := strings.TrimSpace(raw)
	if len([]rune(search)) > 255 {
		return "", errutil.Invalid("String must contain at most 255 character(s)", "search")
	}
	if controlChars.MatchString(search) {
		return "", errutil.Invalid(NoControlCharsMessage, "search")
	}
	return search, nil
}

// NormalizeAllowedHosts trims the host exception list and reports every problem in it, as one issue each.
func NormalizeAllowedHosts(raw *string) (*string, error) {
	if raw == nil {
		return nil, nil
	}
	hosts := strings.TrimSpace(*raw)
	if len([]rune(hosts)) > MaxHostPatternLength {
		return nil, errutil.Invalid("String must contain at most 1024 character(s)", "allowedHosts")
	}
	if _, problems := ParseHostPatterns(hosts, AllowedHostsSubject); len(problems) > 0 {
		issues := make([]errutil.Issue, len(problems))
		for i, problem := range problems {
			issues[i] = errutil.Custom(problem, "allowedHosts")
		}
		return nil, &errutil.ValidationError{Issues: issues}
	}
	return &hosts, nil
}
