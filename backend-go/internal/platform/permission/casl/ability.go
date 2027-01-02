// Package casl evaluates permission rules the way the TS backend does with @casl/ability and its
// MongoDB-style conditions: rules are ordered, the last rule that matches decides, "manage" stands for
// every action and "all" for every subject.
package casl

import (
	"encoding/json"
	"fmt"
	"slices"
)

const (
	ActionManage = "manage"
	SubjectAll   = "all"
)

// Rule is one raw CASL rule, in the JSON shape roles and privileges are stored in.
type Rule struct {
	Action     StringList     `json:"action"`
	Subject    StringList     `json:"subject,omitempty"`
	Fields     StringList     `json:"fields,omitempty"`
	Conditions map[string]any `json:"conditions,omitempty"`
	Inverted   bool           `json:"inverted,omitempty"`
	Reason     string         `json:"reason,omitempty"`
}

// StringList is a JSON value that is either one string or a list of strings. It is written back as a
// single string when it holds one item and was read as one, so stored rules round-trip unchanged.
type StringList []string

func (l *StringList) UnmarshalJSON(data []byte) error {
	var single string
	if err := json.Unmarshal(data, &single); err == nil {
		*l = StringList{single}
		return nil
	}
	var list []string
	if err := json.Unmarshal(data, &list); err != nil {
		return fmt.Errorf("expected a string or a list of strings: %w", err)
	}
	*l = list
	return nil
}

func (l StringList) MarshalJSON() ([]byte, error) {
	if len(l) == 1 {
		return json.Marshal(l[0])
	}
	return json.Marshal([]string(l))
}

type compiledRule struct {
	rule       Rule
	conditions map[string]any
}

// Ability answers permission checks against an ordered rule list.
type Ability struct {
	rules            []compiledRule
	hasPerFieldRules bool
}

// NewAbility validates the rules' conditions and builds an Ability. It fails on a condition operator
// the matcher does not know, where CASL would throw when the rule is first evaluated.
func NewAbility(rules []Rule) (*Ability, error) {
	ability := &Ability{rules: make([]compiledRule, 0, len(rules))}
	for i, rule := range rules {
		conditions := rule.Conditions
		if secretPath, ok := conditions["secretPath"]; ok {
			conditions = copyMap(conditions)
			conditions["secretPath"] = CanonicalizeSecretPathCondition(secretPath)
		}
		if err := validateConditions(conditions); err != nil {
			return nil, fmt.Errorf("rule %d: %w", i, err)
		}
		if len(rule.Fields) > 0 {
			ability.hasPerFieldRules = true
		}
		ability.rules = append(ability.rules, compiledRule{rule: rule, conditions: conditions})
	}
	return ability, nil
}

// MustAbility is NewAbility for rule tables defined in code.
func MustAbility(rules []Rule) *Ability {
	ability, err := NewAbility(rules)
	if err != nil {
		panic(err)
	}
	return ability
}

// Rules returns the rules in the order they were given.
func (a *Ability) Rules() []Rule {
	rules := make([]Rule, len(a.rules))
	for i, compiled := range a.rules {
		rules[i] = compiled.rule
	}
	return rules
}

// Can reports whether action is allowed on subject. With nil fields the check is about the subject
// type alone: a rule with conditions then counts when it allows and is skipped when it forbids, as in
// CASL. With fields, the conditions of each rule are matched against them.
func (a *Ability) Can(action, subject string, fields map[string]any) bool {
	var object map[string]any
	if fields != nil {
		object = normalizeObject(fields)
		if secretPath, ok := object["secretPath"].(string); ok {
			object["secretPath"] = CanonicalizeSecretPath(secretPath)
		}
	}
	for _, compiled := range a.relevantRules(action, subject) {
		if compiled.matchesConditions(object) {
			return !compiled.rule.Inverted
		}
	}
	return false
}

func (a *Ability) Cannot(action, subject string, fields map[string]any) bool {
	return !a.Can(action, subject, fields)
}

// RulesFor returns the rules that apply to action on subject, highest priority (last defined) first.
func (a *Ability) RulesFor(action, subject string) []Rule {
	relevant := a.relevantRules(action, subject)
	rules := make([]Rule, len(relevant))
	for i, compiled := range relevant {
		rules[i] = compiled.rule
	}
	return rules
}

// possibleRulesFor returns every rule naming the action (or "manage") and the subject (or "all"),
// last defined first.
func (a *Ability) possibleRulesFor(action, subject string) []compiledRule {
	var possible []compiledRule
	for i := len(a.rules) - 1; i >= 0; i-- {
		rule := a.rules[i].rule
		if !slices.Contains(rule.Action, action) && !slices.Contains(rule.Action, ActionManage) {
			continue
		}
		if !slices.Contains(rule.Subject, subject) && !slices.Contains(rule.Subject, SubjectAll) {
			continue
		}
		possible = append(possible, a.rules[i])
	}
	return possible
}

func (a *Ability) relevantRules(action, subject string) []compiledRule {
	possible := a.possibleRulesFor(action, subject)
	if !a.hasPerFieldRules {
		return possible
	}
	// A check never names a field, so a rule limited to some fields only counts when it allows.
	var relevant []compiledRule
	for _, compiled := range possible {
		if len(compiled.rule.Fields) == 0 || !compiled.rule.Inverted {
			relevant = append(relevant, compiled)
		}
	}
	return relevant
}

func (r compiledRule) matchesConditions(object map[string]any) bool {
	if r.conditions == nil {
		return true
	}
	if object == nil {
		return !r.rule.Inverted
	}
	return matchConditions(r.conditions, object)
}

func copyMap(source map[string]any) map[string]any {
	copied := make(map[string]any, len(source))
	for key, value := range source {
		copied[key] = value
	}
	return copied
}
