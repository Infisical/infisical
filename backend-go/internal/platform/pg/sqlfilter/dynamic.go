package sqlfilter

import (
	"github.com/infisical/api/internal/platform/errutil"
)

// Operator is a node kind of a dynamic filter tree.
type Operator string

const (
	OpEq         Operator = "eq"
	OpNe         Operator = "ne"
	OpStartsWith Operator = "startsWith"
	OpEndsWith   Operator = "endsWith"
	OpNotIn      Operator = "notIn"
	OpAnd        Operator = "and"
	OpOr         Operator = "or"
	OpNot        Operator = "not"
)

// Node is one node of a dynamic filter tree: a comparison on Field (Value for eq, ne, startsWith
// and endsWith; Values for notIn) or a group over Children (and, or, not).
type Node struct {
	Operator Operator
	Field    string
	Value    string
	Values   []string
	Children []Node
}

// Dynamic renders a filter tree. A "not" group negates each child and requires all of them.
// Any other operator, including "in", is refused the way the TypeScript builder refuses it.
func Dynamic(args *Args, node Node) (string, error) {
	switch node.Operator {
	case OpEq:
		return Column(node.Field) + " = " + args.Bind(node.Value), nil
	case OpNe:
		return "NOT " + Column(node.Field) + " = " + args.Bind(node.Value), nil
	case OpStartsWith:
		return Column(node.Field) + " ILIKE " + args.Bind(EscapeLike(node.Value)+"%"), nil
	case OpEndsWith:
		return Column(node.Field) + " ILIKE " + args.Bind("%"+EscapeLike(node.Value)), nil
	case OpNotIn:
		return "NOT " + Column(node.Field) + " = ANY(" + args.Bind(node.Values) + ")", nil
	case OpAnd, OpOr, OpNot:
		children := make([]string, 0, len(node.Children))
		for _, child := range node.Children {
			sql, err := Dynamic(args, child)
			if err != nil {
				return "", err
			}
			children = append(children, sql)
		}
		switch node.Operator {
		case OpOr:
			return joinGroups(children, " OR "), nil
		case OpNot:
			negated := joinGroups(children, " AND NOT ")
			if negated == "" {
				return "", nil
			}
			return "NOT " + negated, nil
		default:
			return joinGroups(children, " AND "), nil
		}
	default:
		return "", errutil.Unauthorized("Invalid knex dynamic operator: %s", node.Operator)
	}
}

// Find is the filter the generic find/update/delete helpers took. Columns are qualified with
// Table when it is set.
type Find struct {
	Table string
	// Equal compares columns to values; a nil value matches NULL.
	Equal map[string]any
	// In keeps rows whose column is one of the values; a nil slice is skipped.
	In map[string]any
	// NotEqual and Search skip nil and empty values.
	NotEqual map[string]any
	Search   map[string]string
	NotNull  []string
	Complex  *Node
}

// Where renders the filter. Map entries are visited in sorted column order so the SQL is stable.
func (f Find) Where(args *Args) (string, error) {
	column := func(name string) string {
		if f.Table != "" {
			return Column(f.Table + "." + name)
		}
		return Column(name)
	}

	var parts []string
	for _, name := range sortedKeys(f.Equal) {
		if f.Equal[name] == nil {
			parts = append(parts, column(name)+" IS NULL")
			continue
		}
		parts = append(parts, column(name)+" = "+args.Bind(f.Equal[name]))
	}
	for _, name := range sortedKeys(f.In) {
		if f.In[name] != nil {
			parts = append(parts, column(name)+" = ANY("+args.Bind(f.In[name])+")")
		}
	}
	for _, name := range sortedKeys(f.NotEqual) {
		if value := f.NotEqual[name]; value != nil && value != "" {
			parts = append(parts, "NOT "+column(name)+" = "+args.Bind(value))
		}
	}
	for _, name := range f.NotNull {
		parts = append(parts, column(name)+" IS NOT NULL")
	}
	for _, name := range sortedKeys(f.Search) {
		if f.Search[name] != "" {
			parts = append(parts, column(name)+" ILIKE "+args.Bind("%"+EscapeLike(f.Search[name])+"%"))
		}
	}
	if f.Complex != nil {
		sql, err := Dynamic(args, *f.Complex)
		if err != nil {
			return "", err
		}
		if sql != "" {
			parts = append(parts, "("+sql+")")
		}
	}
	return joinAll(parts), nil
}
