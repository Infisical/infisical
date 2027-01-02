package template

import (
	"slices"

	"github.com/infisical/api/internal/platform/errutil"
)

// ValidateOptions decide which expressions a user-supplied template may contain.
type ValidateOptions struct {
	// AllowedExpressions accepts a path as written, e.g. "identity.id".
	AllowedExpressions func(expression string) bool
	// AllowedHelpers defaults to replace, truncate, random, uppercase and lowercase when nil.
	AllowedHelpers []string
	// RejectUnescaped refuses {{{expr}}} and {{&expr}}. Callers that render with NoEscape leave it off.
	RejectUnescaped bool
}

var defaultAllowedHelpers = []string{"replace", "truncate", "random", "uppercase", "lowercase"}

// IsValid reports whether source holds only text and allowed {{expressions}} at its top level; blocks,
// comments and partials are refused. A template that does not parse is an error.
func IsValid(source string, opts ValidateOptions) (bool, error) {
	tmpl, err := Parse(source)
	if err != nil {
		return false, err
	}
	allowedHelpers := opts.AllowedHelpers
	if allowedHelpers == nil {
		allowedHelpers = defaultAllowedHelpers
	}
	for _, stmt := range tmpl.root.body {
		switch node := stmt.(type) {
		case *contentStatement:
		case *mustacheStatement:
			path, isPath := node.expr.callee.(*pathExpr)
			if !isPath || (opts.RejectUnescaped && !node.escaped) {
				return false, nil
			}
			allowed := slices.Contains(allowedHelpers, path.original) ||
				(opts.AllowedExpressions != nil && opts.AllowedExpressions(path.original))
			if !allowed {
				return false, nil
			}
		default:
			return false, nil
		}
	}
	return true, nil
}

// Validate is IsValid as an error: 400 "Template sanitization failed: <name>" for a refused template.
func Validate(name, source string, opts ValidateOptions) error {
	valid, err := IsValid(source, opts)
	if err != nil {
		return err
	}
	if !valid {
		return errutil.BadRequest("Template sanitization failed: %s", name)
	}
	return nil
}
