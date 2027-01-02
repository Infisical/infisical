package casl

import (
	"fmt"
	"strings"
)

// FieldFilter is one rule condition expressed as a SQL comparison, for queries that filter rows by
// what the actor may see instead of checking each row after loading it.
type FieldFilter struct {
	Operator   string
	Value      any
	IsPattern  bool
	IsInverted bool
}

// FieldFilters maps a condition field to the comparisons a rule puts on it.
type FieldFilters map[string][]FieldFilter

// RuleFilters are the conditional rules for one action and subject, split into allow and forbid.
type RuleFilters struct {
	Allow  []FieldFilters
	Forbid []FieldFilters
}

var invertedSQLOperator = map[string]string{
	"=": "!=", "!=": "=", "LIKE": "NOT LIKE", "NOT LIKE": "LIKE", "IN": "NOT IN", "NOT IN": "IN",
}

// FiltersFor returns the filters of every rule that names action and subject exactly and has
// conditions. Rules reaching the subject through "manage" or "all" are not included, as in the TS helper.
func (a *Ability) FiltersFor(action, subject string) RuleFilters {
	var filters RuleFilters
	for _, compiled := range a.rules {
		rule := compiled.rule
		if rule.Conditions == nil || !contains(rule.Action, action) || !contains(rule.Subject, subject) {
			continue
		}
		fieldFilters := filtersFromConditions(rule.Conditions, rule.Inverted)
		if rule.Inverted {
			filters.Forbid = append(filters.Forbid, fieldFilters)
		} else {
			filters.Allow = append(filters.Allow, fieldFilters)
		}
	}
	return filters
}

func contains(list []string, wanted string) bool {
	for _, item := range list {
		if item == wanted {
			return true
		}
	}
	return false
}

func filtersFromConditions(conditions map[string]any, inverted bool) FieldFilters {
	filters := FieldFilters{}
	add := func(field, operator string, value any, isPattern bool) {
		if inverted {
			if flipped, ok := invertedSQLOperator[operator]; ok {
				operator = flipped
			}
		}
		filters[field] = append(filters[field], FieldFilter{Operator: operator, Value: value, IsPattern: isPattern, IsInverted: inverted})
	}
	addNotEqual := func(field string, value any) {
		text := fmt.Sprint(value)
		hasWildcards := strings.ContainsAny(text, "*?")
		if hasWildcards {
			add(field, "NOT LIKE", value, true)
		} else {
			add(field, "!=", value, false)
		}
	}

	var walk func(conditions map[string]any)
	walk = func(conditions map[string]any) {
		if alternatives, ok := normalizeValue(conditions["$or"]).([]any); ok {
			for _, alternative := range alternatives {
				if nested, ok := alternative.(map[string]any); ok {
					walk(nested)
				}
			}
			return
		}
		for field, condition := range conditions {
			if strings.HasPrefix(field, "$") {
				continue
			}
			operators, isObject := normalizeValue(condition).(map[string]any)
			if !isObject {
				add(field, "=", condition, false)
				continue
			}
			// With one operator the TS helper picks the first of $eq, $in, $glob, $ne; with several it
			// emits them in the order $eq, $glob, $ne, $in. Both orders give the same filters per operator.
			if value, ok := operators[OpEq]; ok {
				add(field, "=", value, false)
			}
			if value, ok := operators[OpGlob]; ok {
				add(field, "LIKE", value, true)
			}
			if value, ok := operators[OpNe]; ok {
				addNotEqual(field, value)
			}
			if value, ok := operators[OpIn]; ok {
				add(field, "IN", value, false)
			}
		}
	}
	walk(conditions)
	return filters
}
