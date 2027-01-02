package models

import (
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/infisical/api/internal/platform/errutil"
)

const (
	secretNameMaxLength      = 500
	keyExistsMaxEnvironments = 100
	environmentSlugMaxLength = 64
)

var environmentSlugPattern = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)

// ParseEnvironmentList splits the comma-separated environments of a key-exists check and validates
// each slug, in the order the TS route reports its Zod issues.
func ParseEnvironmentList(value string) ([]string, error) {
	var environments []string
	for _, slug := range strings.Split(value, ",") {
		if slug != "" {
			environments = append(environments, slug)
		}
	}
	var issues []errutil.Issue
	if len(environments) == 0 {
		issues = append(issues, errutil.Custom("Array must contain at least 1 element(s)", "environments"))
	}
	if len(environments) > keyExistsMaxEnvironments {
		issues = append(issues, errutil.Custom("Array must contain at most 100 element(s)", "environments"))
	}
	for i, slug := range environments {
		slug = strings.TrimSpace(slug)
		environments[i] = slug
		switch {
		case slug == "":
			issues = append(issues, errutil.Custom("Environment field must be at least 1 lowercase character", "environments", i))
		case len(slug) > environmentSlugMaxLength:
			issues = append(issues, errutil.Custom("Environment field must be at most 64 lowercase characters", "environments", i))
		case !environmentSlugPattern.MatchString(slug):
			issues = append(issues, errutil.Custom("Environment field can only contain lowercase letters, numbers, and hyphens", "environments", i))
		}
	}
	if err := errutil.Issues(issues...); err != nil {
		return nil, err
	}
	return environments, nil
}

// ValidateSecretName is SecretNameSchema of the TS backend.
func ValidateSecretName(name, field string) error {
	switch {
	case name == "":
		return errutil.Invalid("String must contain at least 1 character(s)", field)
	case utf8.RuneCountInString(name) > secretNameMaxLength:
		return errutil.Invalid("Secret name must be 500 or fewer characters", field)
	case strings.ContainsAny(name, ":/"):
		return errutil.Invalid("Secret name cannot contain colon or forward slash.", field)
	}
	return nil
}

// CanonicalSecretPath drops empty segments the way the folder lookup does, so permissions are
// checked against the path the lookup resolved.
func CanonicalSecretPath(path string) string {
	var segments []string
	for _, segment := range strings.Split(path, "/") {
		if segment != "" {
			segments = append(segments, segment)
		}
	}
	return "/" + strings.Join(segments, "/")
}
