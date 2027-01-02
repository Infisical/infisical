package handler

import (
	"net/url"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

const returnPathField = "returnPath"

// normalizeReturnPath applies ReturnPathSchema: an optional path on this application, never a
// way to another origin. It returns the path as a URL parser reads it (dot segments resolved).
func normalizeReturnPath(raw *string) (string, error) {
	if raw == nil {
		return "", nil
	}
	path := strings.TrimSpace(*raw)
	switch {
	case len(path) > 2048:
		return "", errutil.Invalid("String must contain at most 2048 character(s)", returnPathField)
	case !strings.HasPrefix(path, "/"):
		return "", errutil.Invalid(`Invalid input: must start with "/"`, returnPathField)
	case strings.HasPrefix(path, "//") || strings.HasPrefix(path, `/\`):
		return "", errutil.Invalid("must be a relative path", returnPathField)
	}
	for _, character := range path {
		if character <= 31 || character == 127 || character == '\\' {
			return "", errutil.Invalid("must not contain control characters or backslashes", returnPathField)
		}
	}
	parsed, err := url.Parse(path)
	if err != nil {
		return "", errutil.Invalid("must be a relative path", returnPathField)
	}
	normalized := (&url.URL{Scheme: "https", Host: "infisical.invalid"}).ResolveReference(parsed)
	path = normalized.EscapedPath()
	if normalized.RawQuery != "" || normalized.ForceQuery {
		path += "?" + normalized.RawQuery
	}
	if normalized.Fragment != "" {
		path += "#" + normalized.EscapedFragment()
	}
	if strings.Contains(strings.FieldsFunc(path+" ", func(r rune) bool { return r == '?' || r == '#' })[0], "//") {
		return "", errutil.Invalid("must not contain repeated path separators", returnPathField)
	}
	return path, nil
}
