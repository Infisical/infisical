// Package searchresource implements the search filter the list endpoints accept:
//
//	{"name": "alice", "role": {"$in": ["admin", "member"]}, "$or": [{"email": {"$contains": "@acme"}}]}
//
// A Condition applies to one attribute; a Filter maps attributes to conditions, all of which must
// hold, plus up to five alternatives of which one must hold. The same filter can be turned into SQL
// (SQL) or checked in memory (Condition.Matches).
package searchresource

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
)

// MaxAlternatives is how many $or entries a filter may carry.
const MaxAlternatives = 5

type operator string

const (
	opEq       operator = "$eq"
	opNeq      operator = "$neq"
	opIn       operator = "$in"
	opContains operator = "$contains"
)

type clause struct {
	op operator
	// value is a string for $eq, $neq and $contains and a []string for $in. It is any because the
	// wire schema is looser than the operators: a wrongly typed operand is refused when used.
	value any
}

// Condition is what one attribute must satisfy: every clause, in the order the client wrote them.
// A bare JSON string or number means equality.
type Condition struct {
	clauses []clause
	bare    bool
}

// Equals is the condition a bare value stands for.
func Equals(value string) Condition {
	return Condition{clauses: []clause{{op: opEq, value: value}}}
}

// Contains is a case-insensitive substring match.
func Contains(value string) Condition {
	return Condition{clauses: []clause{{op: opContains, value: value}}}
}

// In matches any of values.
func In(values ...string) Condition {
	return Condition{clauses: []clause{{op: opIn, value: values}}}
}

// UnmarshalJSON accepts a string, a number, or an object of operators.
func (c *Condition) UnmarshalJSON(data []byte) error {
	data = bytes.TrimSpace(data)
	if len(data) == 0 {
		return errors.New("searchresource: empty condition")
	}
	if data[0] != '{' {
		value, err := scalar(data)
		if err != nil {
			return err
		}
		*c = Equals(value)
		c.bare = true
		return nil
	}

	decoder := json.NewDecoder(bytes.NewReader(data))
	if _, err := decoder.Token(); err != nil {
		return err
	}
	var clauses []clause
	for decoder.More() {
		token, err := decoder.Token()
		if err != nil {
			return err
		}
		name, _ := token.(string)
		var raw json.RawMessage
		if err := decoder.Decode(&raw); err != nil {
			return err
		}
		op := operator(name)
		if !slices.Contains([]operator{opEq, opNeq, opIn, opContains}, op) {
			continue // unknown keys are stripped, as the request schema does
		}
		var value any
		switch {
		case raw[0] == '[':
			var list []string
			if err := json.Unmarshal(raw, &list); err != nil {
				return fmt.Errorf("searchresource: %s: %w", op, err)
			}
			value = list
		default:
			text, err := scalar(raw)
			if err != nil {
				return fmt.Errorf("searchresource: %s: %w", op, err)
			}
			value = text
		}
		clauses = append(clauses, clause{op: op, value: value})
	}
	*c = Condition{clauses: clauses}
	return nil
}

// scalar reads a JSON string or number as text: a number compares as its decimal form.
func scalar(data []byte) (string, error) {
	var text string
	if err := json.Unmarshal(data, &text); err == nil {
		return text, nil
	}
	var number json.Number
	if err := json.Unmarshal(data, &number); err != nil {
		return "", errors.New("searchresource: expected a string or a number")
	}
	return number.String(), nil
}

func (cl clause) text() (string, error) {
	text, ok := cl.value.(string)
	if !ok {
		return "", fmt.Errorf("Invalid value type for %s operator", cl.op) //nolint:staticcheck // TS message
	}
	return text, nil
}

func (cl clause) list() ([]string, error) {
	list, ok := cl.value.([]string)
	if !ok {
		return nil, fmt.Errorf("Invalid value type for %s operator", cl.op) //nolint:staticcheck // TS message
	}
	return list, nil
}

// Matches checks the condition against an attribute's values (an attribute may map to several
// columns; nil is a NULL column). Every clause must be satisfied by at least one non-null value,
// so a null column never matches, not even $neq.
func (c Condition) Matches(values []*string) (bool, error) {
	anyValue := func(accept func(string) bool) bool {
		return slices.ContainsFunc(values, func(value *string) bool { return value != nil && accept(*value) })
	}
	for _, cl := range c.clauses {
		var satisfied bool
		switch cl.op {
		case opEq, opNeq:
			operand, err := cl.text()
			if err != nil {
				return false, err
			}
			satisfied = anyValue(func(value string) bool { return (value == operand) == (cl.op == opEq) })
		case opIn:
			wanted, err := cl.list()
			if err != nil {
				return false, err
			}
			satisfied = anyValue(func(value string) bool { return slices.Contains(wanted, value) })
		case opContains:
			operand, err := cl.text()
			if err != nil {
				return false, err
			}
			needle := strings.ToLower(operand)
			satisfied = anyValue(func(value string) bool { return strings.Contains(strings.ToLower(value), needle) })
		}
		if !satisfied {
			return false, nil
		}
	}
	return true, nil
}

// Filter is a set of conditions by attribute name. Attributes keeps the client's order.
type Filter struct {
	Attributes []Attribute
	// Or holds alternatives: when present, at least one must hold as well.
	Or []Filter
}

// Attribute is one named condition of a Filter.
type Attribute struct {
	Name      string
	Condition Condition
}

// UnmarshalJSON reads the wire object, keeping key order; "$or" is the list of alternatives.
func (f *Filter) UnmarshalJSON(data []byte) error {
	decoder := json.NewDecoder(bytes.NewReader(data))
	if token, err := decoder.Token(); err != nil || token != json.Delim('{') {
		return &json.UnmarshalTypeError{Value: jsonKind(data), Type: reflect.TypeFor[Filter]()}
	}
	var filter Filter
	for decoder.More() {
		token, err := decoder.Token()
		if err != nil {
			return err
		}
		name, _ := token.(string)
		if name == "$or" {
			if err := decoder.Decode(&filter.Or); err != nil {
				return err
			}
			if len(filter.Or) > MaxAlternatives {
				return fmt.Errorf("searchresource: $or may hold at most %d filters", MaxAlternatives)
			}
			continue
		}
		var condition Condition
		if err := decoder.Decode(&condition); err != nil {
			return err
		}
		filter.Attributes = append(filter.Attributes, Attribute{Name: name, Condition: condition})
	}
	*f = filter
	return nil
}

// Columns maps an attribute name to the SQL column expressions it searches (already quoted), or
// nil for an attribute this endpoint does not know.
type Columns func(attribute string) []string

// escapeLike makes %, _ and \ literal inside a LIKE pattern.
func escapeLike(value string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(value)
}

type sqlBuilder struct {
	columns Columns
	args    pgx.NamedArgs
}

func (b *sqlBuilder) arg(value any) string {
	name := fmt.Sprintf("search%d", len(b.args))
	b.args[name] = value
	return "@" + name
}

func (b *sqlBuilder) clause(columns []string, cl clause) (string, error) {
	var comparison string
	switch cl.op {
	case opEq, opNeq:
		operand, err := cl.text()
		if err != nil {
			return "", err
		}
		comparison = " = "
		if cl.op == opNeq {
			comparison = " <> "
		}
		comparison += b.arg(operand)
	case opIn:
		operand, err := cl.list()
		if err != nil {
			return "", err
		}
		comparison = "::text = ANY(" + b.arg(operand) + "::text[])"
	case opContains:
		operand, err := cl.text()
		if err != nil {
			return "", err
		}
		comparison = " ILIKE " + b.arg("%"+escapeLike(operand)+"%")
	default:
		return "", fmt.Errorf("Unsupported operator: %s", cl.op) //nolint:staticcheck // TS message
	}
	parts := make([]string, len(columns))
	for i, column := range columns {
		parts[i] = column + comparison
	}
	if len(parts) == 1 {
		return parts[0], nil
	}
	return "(" + strings.Join(parts, " OR ") + ")", nil
}

func (b *sqlBuilder) attributes(attributes []Attribute) ([]string, error) {
	var conditions []string
	for _, attribute := range attributes {
		columns := b.columns(attribute.Name)
		if len(columns) == 0 {
			return nil, fmt.Errorf("DB field not found for %s", attribute.Name) //nolint:staticcheck // TS message
		}
		for _, cl := range attribute.Condition.clauses {
			condition, err := b.clause(columns, cl)
			if err != nil {
				return nil, err
			}
			conditions = append(conditions, condition)
		}
	}
	return conditions, nil
}

// SQL returns the filter as a WHERE condition, adding its values to args. An empty filter is "TRUE".
func (f Filter) SQL(columns Columns, args pgx.NamedArgs) (string, error) {
	b := &sqlBuilder{columns: columns, args: args}
	conditions, err := b.attributes(f.Attributes)
	if err != nil {
		return "", err
	}
	var alternatives []string
	for _, alternative := range f.Or {
		parts, err := b.attributes(alternative.Attributes)
		if err != nil {
			return "", err
		}
		if len(parts) > 0 {
			alternatives = append(alternatives, "("+strings.Join(parts, " AND ")+")")
		}
	}
	if len(alternatives) > 0 {
		conditions = append(conditions, "("+strings.Join(alternatives, " OR ")+")")
	}
	if len(conditions) == 0 {
		return "TRUE", nil
	}
	return strings.Join(conditions, " AND "), nil
}

func jsonKind(data []byte) string {
	switch trimmed := bytes.TrimSpace(data); {
	case len(trimmed) == 0:
		return "undefined"
	case trimmed[0] == '"':
		return "string"
	case trimmed[0] == '[':
		return "array"
	case trimmed[0] == 't', trimmed[0] == 'f':
		return "boolean"
	case trimmed[0] == 'n':
		return "null"
	default:
		return "number"
	}
}
