package sqlfilter

import (
	"fmt"
	"strings"
)

// PermissionFilter is one condition a permission rule puts on a column. A nil Value adds nothing.
type PermissionFilter struct {
	// Operator is one of = != LIKE "NOT LIKE" IN "NOT IN" > >= < <=; anything else compares with =.
	Operator string
	Value    any
	// IsPattern marks a LIKE value written with * wildcards.
	IsPattern bool
}

// PermissionRule maps a column name to the conditions on it; all of them must hold.
type PermissionRule map[string][]PermissionFilter

// PermissionRules are the row conditions derived from an actor's permissions: a row must satisfy
// at least one allow rule and every condition of every forbid rule (forbid rules arrive already
// inverted).
type PermissionRules struct {
	Allow  []PermissionRule
	Forbid []PermissionRule
}

// Where renders the rules for columns of table.
func (r PermissionRules) Where(args *Args, table string) string {
	allowed := make([]string, 0, len(r.Allow))
	for _, rule := range r.Allow {
		allowed = append(allowed, permissionRule(args, table, rule))
	}
	parts := []string{}
	if allow := joinGroups(allowed, " OR "); allow != "" {
		parts = append(parts, "("+allow+")")
	}
	for _, rule := range r.Forbid {
		parts = append(parts, permissionRule(args, table, rule))
	}
	return joinAll(parts)
}

func permissionRule(args *Args, table string, rule PermissionRule) string {
	var parts []string
	for _, key := range sortedKeys(rule) {
		for _, filter := range rule[key] {
			if filter.Value != nil {
				parts = append(parts, permissionFilter(args, Column(table+"."+key), filter))
			}
		}
	}
	return joinAll(parts)
}

func permissionFilter(args *Args, column string, filter PermissionFilter) string {
	switch filter.Operator {
	case "!=", ">", ">=", "<", "<=":
		return column + " " + filter.Operator + " " + args.Bind(filter.Value)
	case "LIKE", "NOT LIKE":
		pattern := fmt.Sprint(filter.Value)
		if filter.IsPattern {
			pattern = strings.ReplaceAll(pattern, "*", "%")
		}
		return column + " " + filter.Operator + " " + args.Bind(pattern)
	case "IN":
		return column + " = ANY(" + args.Bind(asList(filter.Value)) + ")"
	case "NOT IN":
		return "NOT " + column + " = ANY(" + args.Bind(asList(filter.Value)) + ")"
	default:
		return column + " = " + args.Bind(filter.Value)
	}
}

func asList(value any) any {
	switch value.(type) {
	case []string, []int, []int64, []any:
		return value
	default:
		return []any{value}
	}
}
