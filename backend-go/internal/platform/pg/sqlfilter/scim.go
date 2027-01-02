package sqlfilter

import (
	"fmt"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

// maxScimDepth is how deep a filter may nest; deeper parts add no condition.
const maxScimDepth = 20

// usersEmailColumn is stored lowercased, so values compared with it are lowercased too.
const usersEmailColumn = "users.email"

// ScimAttribute says how one SCIM attribute path is filtered: a plain Column, or Condition for an
// attribute that needs its own SQL (a subquery, several columns). The zero value ignores the
// attribute, which is what an unknown attribute gets.
type ScimAttribute struct {
	Column    string
	Condition func(args *Args, op string, value any) (string, error)
}

// ScimResolver maps an attribute path such as "userName" or "emails.value" to its SQL.
type ScimResolver func(attrPath string) ScimAttribute

// Scim parses a SCIM filter and renders it.
func Scim(args *Args, filter string, resolve ScimResolver) (string, error) {
	parsed, err := ParseScimFilter(filter)
	if err != nil {
		return "", err
	}
	return scimFilter(args, parsed, resolve, 0)
}

func scimFilter(args *Args, filter ScimFilter, resolve ScimResolver, depth int) (string, error) {
	if depth > maxScimDepth {
		return "", nil
	}

	if filter.isComparison() {
		attribute := resolve(filter.AttrPath)
		if attribute.Condition != nil {
			return attribute.Condition(args, filter.Op, filter.Value)
		}
		if attribute.Column == "" {
			return "", nil
		}
		return ScimComparison(args, attribute.Column, filter.Op, filter.Value)
	}

	children := make([]string, 0, len(filter.Children))
	for _, child := range filter.Children {
		if filter.Op == "[]" && child.isComparison() {
			child.AttrPath = filter.AttrPath + "." + child.AttrPath
		}
		sql, err := scimFilter(args, child, resolve, depth+1)
		if err != nil {
			return "", err
		}
		children = append(children, sql)
	}

	switch filter.Op {
	case "or":
		return joinGroups(children, " OR "), nil
	case "not":
		inner := joinGroups(children, " AND ")
		if inner == "" {
			return "", nil
		}
		return "NOT " + inner, nil
	default:
		return joinGroups(children, " AND "), nil
	}
}

// ScimComparison renders one comparison on a column. "ew" and "co" with an empty value add no
// condition; "sw" with an empty value is refused.
func ScimComparison(args *Args, column, op string, value any) (string, error) {
	if text, ok := value.(string); ok && column == usersEmailColumn {
		value = strings.ToLower(text)
	}
	quoted := Column(column)
	isEmpty := value == nil || value == "" || value == false || value == float64(0)

	switch op {
	case "eq":
		if value == nil {
			return quoted + " IS NULL", nil
		}
		return quoted + " = " + args.Bind(value), nil
	case "ne":
		return "NOT " + quoted + " = " + args.Bind(value), nil
	case "pr":
		return quoted + " IS NOT NULL", nil
	case "gt", "ge", "lt", "le":
		operator := map[string]string{"gt": ">", "ge": ">=", "lt": "<", "le": "<="}[op]
		return quoted + " " + operator + " " + args.Bind(value), nil
	case "sw":
		if isEmpty {
			return "", errutil.BadRequest("compValue is required for sw filter")
		}
		return quoted + " ILIKE " + args.Bind(EscapeLike(fmt.Sprint(value))+"%"), nil
	case "ew":
		if isEmpty {
			return "", nil
		}
		return quoted + " ILIKE " + args.Bind("%"+EscapeLike(fmt.Sprint(value))), nil
	case "co":
		if isEmpty {
			return "", nil
		}
		return quoted + " ILIKE " + args.Bind("%"+EscapeLike(fmt.Sprint(value))+"%"), nil
	default:
		return "", nil
	}
}
