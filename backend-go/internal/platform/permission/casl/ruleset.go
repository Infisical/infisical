package casl

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
)

// MergeRules concatenates rule lists with every deny rule moved after every allow rule, keeping the
// order within each group. Denies go last so one role's allow cannot undo another role's deny.
func MergeRules(sets ...[]Rule) []Rule {
	var allows, denies []Rule
	for _, set := range sets {
		for _, rule := range set {
			if rule.Inverted {
				denies = append(denies, rule)
			} else {
				allows = append(allows, rule)
			}
		}
	}
	return append(allows, denies...)
}

// TemplateIdentity is who "{{identity.*}}" placeholders in custom roles and privileges refer to.
type TemplateIdentity struct {
	ID string
	// Username is a user's username or an identity's name; empty if unknown.
	Username string
	Metadata map[string]string
	// Auth holds the login claims of the identity making the request. Nil for anyone else.
	Auth map[string]any
}

func (i TemplateIdentity) context() map[string]any {
	metadata := make(map[string]any, len(i.Metadata))
	for key, value := range i.Metadata {
		metadata[key] = value
	}
	var auth any = map[string]any{}
	if i.Auth != nil {
		auth = missingAsPlaceholder{values: i.Auth, path: "identity.auth"}
	}
	return map[string]any{"identity": map[string]any{
		"id":       i.ID,
		"username": i.Username,
		"metadata": missingAsPlaceholder{values: metadata, path: "identity.metadata"},
		"auth":     auth,
	}}
}

// authTemplatePath marks rules that read the requester's login claims. Those only exist for the live
// requester; rendered without them the condition would collapse to an empty string, which a privilege
// boundary would read as a grant anyone outranks.
const authTemplatePath = "identity.auth"

// Interpolate fills the identity placeholders of the requester's own rules.
func Interpolate(rules []Rule, identity TemplateIdentity) ([]Rule, error) {
	return renderRules(rules, identity.context())
}

// InterpolateStored fills placeholders in rules read on behalf of someone other than the requester
// (privilege boundaries, member listings). Rules that read identity.auth keep their placeholders and
// so stay unsatisfiable.
func InterpolateStored(rules []Rule, identity TemplateIdentity) ([]Rule, error) {
	serialized, err := marshalRules(rules)
	if err != nil {
		return nil, err
	}
	if !bytes.Contains(serialized, []byte("{{")) {
		return rules, nil
	}
	context := identity.context()
	if !bytes.Contains(serialized, []byte(authTemplatePath)) {
		return renderRules(rules, context)
	}

	rendered := make([]Rule, len(rules))
	for i, rule := range rules {
		one, err := marshalRules([]Rule{rule})
		if err != nil {
			return nil, err
		}
		if bytes.Contains(one, []byte(authTemplatePath)) {
			rendered[i] = rule
			continue
		}
		result, err := renderRules([]Rule{rule}, context)
		if err != nil {
			return nil, err
		}
		rendered[i] = result[0]
	}
	return rendered, nil
}

func marshalRules(rules []Rule) ([]byte, error) {
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	// "<", ">" and "&" must stay literal: the JSON text is the template source.
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(rules); err != nil {
		return nil, fmt.Errorf("serialize permission rules: %w", err)
	}
	return bytes.TrimRight(buffer.Bytes(), "\n"), nil
}

func renderRules(rules []Rule, context any) ([]Rule, error) {
	serialized, err := marshalRules(rules)
	if err != nil {
		return nil, err
	}
	if !bytes.Contains(serialized, []byte("{{")) {
		return rules, nil
	}
	rendered, err := renderTemplate(string(serialized), context)
	if err != nil {
		return nil, fmt.Errorf("render permission rules: %w", err)
	}
	var result []Rule
	if err := json.Unmarshal([]byte(rendered), &result); err != nil {
		return nil, fmt.Errorf("render permission rules: result is not valid JSON: %w", err)
	}
	return result, nil
}

// SubjectActions lists the actions allowed on one subject.
type SubjectActions struct {
	Subject string
	Actions []string
}

// NarrowRules limits rules to an allowlist, such as the scopes of a delegated OAuth token. It only ever
// subtracts: allow rules are cut down to the listed subjects and actions ("manage" and "all" expand to
// what is listed), and deny rules are kept because they only restrict.
func NarrowRules(rules []Rule, allowlist []SubjectActions) []Rule {
	var order []string
	allowed := map[string][]string{}
	for _, entry := range allowlist {
		if _, seen := allowed[entry.Subject]; !seen {
			order = append(order, entry.Subject)
		}
		for _, action := range entry.Actions {
			if !contains(allowed[entry.Subject], action) {
				allowed[entry.Subject] = append(allowed[entry.Subject], action)
			}
		}
	}

	var narrowed []Rule
	for _, rule := range rules {
		if rule.Inverted {
			narrowed = append(narrowed, rule)
			continue
		}
		grantsManage := contains(rule.Action, ActionManage)
		for _, ruleSubject := range rule.Subject {
			var targets []string
			if ruleSubject == SubjectAll {
				targets = order
			} else if _, ok := allowed[ruleSubject]; ok {
				targets = []string{ruleSubject}
			}
			for _, subject := range targets {
				var actions []string
				if grantsManage {
					actions = append(actions, allowed[subject]...)
				} else {
					for _, action := range rule.Action {
						if contains(allowed[subject], action) {
							actions = append(actions, action)
						}
					}
				}
				if len(actions) == 0 {
					continue
				}
				scoped := rule
				scoped.Subject, scoped.SubjectIsList = StringList{subject}, false
				scoped.Action, scoped.ActionIsList = actions, true
				narrowed = append(narrowed, scoped)
			}
		}
	}
	return narrowed
}

// RulesMentionTemplates reports whether any rule holds a "{{" placeholder.
func RulesMentionTemplates(rules []Rule) bool {
	serialized, err := marshalRules(rules)
	return err == nil && strings.Contains(string(serialized), "{{")
}
