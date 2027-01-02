// Package sqlfilter turns the filter shapes the TypeScript data-access helpers accepted (find
// filters, dynamic operator trees, permission rules, SCIM filters) into SQL fragments with named
// arguments, for stores that write raw SQL.
//
// Every function returns a boolean SQL expression, or "" when the filter adds no condition; the
// caller joins it into its WHERE clause. Column names come from code, never from request input:
// they are quoted as identifiers, not bound.
package sqlfilter

import (
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"
)

// Args collects the values a fragment refers to. Use one per statement and pass Named() to the
// query so fragments never reuse an argument name.
type Args struct {
	named pgx.NamedArgs
}

// NewArgs starts from the arguments the statement already has; nil starts empty.
func NewArgs(existing pgx.NamedArgs) *Args {
	if existing == nil {
		existing = pgx.NamedArgs{}
	}
	return &Args{named: existing}
}

// Bind stores value and returns the placeholder ("@f3") that refers to it.
func (a *Args) Bind(value any) string {
	name := fmt.Sprintf("f%d", len(a.named))
	for {
		if _, taken := a.named[name]; !taken {
			break
		}
		name += "_"
	}
	a.named[name] = value
	return "@" + name
}

// Named returns every argument bound so far.
func (a *Args) Named() pgx.NamedArgs { return a.named }

// Column quotes a column reference: `name` becomes "name" and `table.name` becomes "table"."name".
func Column(ref string) string {
	parts := strings.Split(ref, ".")
	for i, part := range parts {
		parts[i] = `"` + strings.ReplaceAll(part, `"`, `""`) + `"`
	}
	return strings.Join(parts, ".")
}

// EscapeLike escapes the LIKE wildcards in text a user typed, so it matches literally.
func EscapeLike(value string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(value)
}

func joinGroups(parts []string, separator string) string {
	kept := make([]string, 0, len(parts))
	for _, part := range parts {
		if part != "" {
			kept = append(kept, "("+part+")")
		}
	}
	return strings.Join(kept, separator)
}

func joinAll(parts []string) string {
	kept := make([]string, 0, len(parts))
	for _, part := range parts {
		if part != "" {
			kept = append(kept, part)
		}
	}
	return strings.Join(kept, " AND ")
}
