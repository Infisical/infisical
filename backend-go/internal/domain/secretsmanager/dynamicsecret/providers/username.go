package providers

import (
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/template"
)

// usernameOptions shape the random part of a generated username ({{randomUsername}}).
type usernameOptions struct {
	Prefix    string
	Lowercase bool
	// Uppercase also upper-cases a compiled template, for Oracle, which folds unquoted names to upper case.
	Uppercase bool
	Charset   string
	// Length defaults to 32.
	Length int
}

var (
	unsafeUsernameChars = regexp.MustCompile(`[^a-zA-Z0-9_-]`)
	safeUsernamePattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
)

// SafeUsername folds a name to a plain database identifier, capped at Postgres' 63 characters.
func SafeUsername(raw string) string {
	name := unsafeUsernameChars.ReplaceAllString(raw, "_")
	if len(name) > 63 {
		name = name[:63]
	}
	if name == "" {
		return "inf_user"
	}
	return name
}

// generateUsername returns a random username, or the dynamic secret's username template rendered with
// randomUsername, unixTimestamp, dynamicSecret.{name,type} and identity.name.
func generateUsername(req CreateRequest, opts usernameOptions) (string, error) {
	length := opts.Length
	if length == 0 {
		length = 32
	}
	charset := opts.Charset
	if charset == "" {
		charset = alphaNumeric
	}
	random := randomString(charset, length)
	if opts.Uppercase {
		random = strings.ToUpper(random)
	}
	random = opts.Prefix + random
	if opts.Lowercase {
		random = strings.ToLower(random)
	}
	if req.UsernameTemplate == "" {
		return random, nil
	}

	data := map[string]any{
		"randomUsername": random,
		"unixTimestamp":  time.Now().Unix(),
		"dynamicSecret":  map[string]any{"name": SafeUsername(req.DynamicSecret.Name), "type": string(req.DynamicSecret.Type)},
	}
	if req.Identity.Name != "" {
		data["identity"] = map[string]any{"name": req.Identity.Name}
	}
	compiled, err := template.Render(req.UsernameTemplate, data, template.Options{Helpers: usernameHelpers})
	if err != nil {
		return "", errutil.BadRequest("%s", err.Error())
	}
	if opts.Uppercase {
		compiled = strings.ToUpper(compiled)
	}
	if !safeUsernamePattern.MatchString(compiled) {
		return "", errutil.BadRequest("Generated username contains unsupported characters; only letters, digits, underscore and hyphen are allowed")
	}
	return compiled, nil
}

var usernameHelpers = map[string]template.Helper{
	"random": func(c *template.HelperCall) (any, error) {
		n, ok := helperInt(c, 0)
		if !ok || n <= 0 || n > 100 {
			return "", nil
		}
		return randomString(alphaNumeric, n), nil
	},
	"replace": func(c *template.HelperCall) (any, error) {
		text := helperText(c, 0)
		if text == "" {
			return text, nil
		}
		pattern, err := regexp.Compile(helperText(c, 1))
		if err != nil {
			return text, nil
		}
		return pattern.ReplaceAllString(text, helperText(c, 2)), nil
	},
	"truncate": func(c *template.HelperCall) (any, error) {
		text := helperText(c, 0)
		n, ok := helperInt(c, 1)
		if !ok || n <= 0 || n >= len(text) {
			return text, nil
		}
		return text[:n], nil
	},
	"uppercase": func(c *template.HelperCall) (any, error) { return strings.ToUpper(helperText(c, 0)), nil },
	"lowercase": func(c *template.HelperCall) (any, error) { return strings.ToLower(helperText(c, 0)), nil },
}

func helperText(c *template.HelperCall, i int) string {
	if i >= len(c.Args) || c.Args[i] == nil {
		return ""
	}
	switch v := c.Args[i].(type) {
	case string:
		return v
	case template.SafeString:
		return string(v)
	default:
		return fmt.Sprint(v)
	}
}

func helperInt(c *template.HelperCall, i int) (int, bool) {
	if i >= len(c.Args) {
		return 0, false
	}
	switch v := c.Args[i].(type) {
	case float64:
		return int(v), true
	case int:
		return v, true
	case int64:
		return int(v), true
	default:
		return 0, false
	}
}
