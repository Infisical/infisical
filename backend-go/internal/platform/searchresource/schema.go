package searchresource

import "slices"

// Operand is one value a condition compares against: Path is where it sat in the request (nil for
// a bare value, the operator, then the index for $in), as a request schema reports it.
type Operand struct {
	Path  []any
	Value string
}

// Operands lists the condition's string values in the order the client wrote them. An operand that
// is not text for its operator is left out; using it is refused later.
func (c Condition) Operands() []Operand {
	var out []Operand
	for _, cl := range c.clauses {
		switch value := cl.value.(type) {
		case string:
			var path []any
			if !c.bare {
				path = []any{string(cl.op)}
			}
			out = append(out, Operand{Path: path, Value: value})
		case []string:
			for i, v := range value {
				out = append(out, Operand{Path: []any{string(cl.op), i}, Value: v})
			}
		}
	}
	return out
}

// Schema names the attributes an endpoint accepts and, for each, the operators it accepts. Keep drops
// everything else, as a request schema that strips unknown keys does; a bare value is $eq.
type Schema map[string][]string

func (s Schema) keepCondition(allowed []string, c Condition) Condition {
	out := Condition{bare: c.bare}
	for _, cl := range c.clauses {
		if slices.Contains(allowed, string(cl.op)) {
			out.clauses = append(out.clauses, cl)
		}
	}
	return out
}

func (s Schema) keepAttributes(attributes []Attribute) []Attribute {
	var out []Attribute
	for _, a := range attributes {
		if allowed, ok := s[a.Name]; ok {
			out = append(out, Attribute{Name: a.Name, Condition: s.keepCondition(allowed, a.Condition)})
		}
	}
	return out
}

func (s Schema) Keep(f Filter) Filter {
	out := Filter{Attributes: s.keepAttributes(f.Attributes)}
	for _, alternative := range f.Or {
		out.Or = append(out.Or, Filter{Attributes: s.keepAttributes(alternative.Attributes)})
	}
	return out
}
