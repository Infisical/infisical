package models

import (
	"fmt"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// Built-in auto-approval subjects: checks Infisical answers itself, with no App Connection behind them.
const (
	AutoApprovalSubjectRequester     = "requester"
	AutoApprovalSubjectAI            = "ai"
	AutoApprovalSubjectDevicePosture = "device-posture"

	autoApprovalRequesterConstraint     = "is-one-of"
	autoApprovalDevicePostureConstraint = "passes"
)

// AutoApprovalInput is a request form field a policy's rules read, linked to an App Connection.
type AutoApprovalInput struct {
	ID           string
	ConnectionID string
	Subject      string
}

// AutoApprovalCondition is one check of a rule.
type AutoApprovalCondition struct {
	ID                   string
	InputID              *string
	ConnectionID         *string
	Subject              string
	Constraint           string
	Values               []string
	Prompt               *string
	ContextConnectionIDs []string
}

// AutoApprovalRule approves a request when every one of its conditions passes.
type AutoApprovalRule struct {
	ID         string
	Name       string
	Conditions []AutoApprovalCondition
}

// AutoApprovalConfig is a policy's request form fields and auto-approval rules.
type AutoApprovalConfig struct {
	Inputs []AutoApprovalInput
	Rules  []AutoApprovalRule
}

// HasRules reports whether any rule can approve a request.
func (c *AutoApprovalConfig) HasRules() bool { return c != nil && len(c.Rules) > 0 }

// IsEmpty reports whether the config stores nothing.
func (c *AutoApprovalConfig) IsEmpty() bool {
	return c == nil || (len(c.Inputs) == 0 && len(c.Rules) == 0)
}

// AutoApprovalFeatures is what a policy type lets its rules use.
type AutoApprovalFeatures struct {
	Enabled       bool
	DevicePosture bool
}

// NewAutoApprovalConfig validates the rules a caller sent and returns them as they will be stored. Only the
// built-in requester and device posture checks are available in this version: checks that read an App
// Connection (Jira, Linear, incident.io) and AI checks are refused.
func NewAutoApprovalConfig(policyType string, features AutoApprovalFeatures, in *AutoApprovalConfig) (*AutoApprovalConfig, error) {
	if in == nil {
		return nil, nil
	}
	if !in.IsEmpty() && !features.Enabled {
		return nil, errutil.BadRequest("Auto-approval rules aren't available for %s policies", policyType)
	}
	for i := range in.Rules {
		for j := range in.Rules[i].Conditions {
			if in.Rules[i].Conditions[j].Subject == AutoApprovalSubjectDevicePosture && !features.DevicePosture {
				return nil, errutil.BadRequest("Device posture checks aren't available for %s policies", policyType)
			}
		}
	}
	if len(in.Inputs) > 0 {
		return nil, errutil.BadRequest("Auto-approval checks on App Connections are not supported in this version")
	}
	out := &AutoApprovalConfig{Inputs: []AutoApprovalInput{}, Rules: make([]AutoApprovalRule, 0, len(in.Rules))}
	for i := range in.Rules {
		rule, err := newAutoApprovalRule(&in.Rules[i])
		if err != nil {
			return nil, err
		}
		out.Rules = append(out.Rules, rule)
	}
	return out, nil
}

func newAutoApprovalRule(in *AutoApprovalRule) (AutoApprovalRule, error) {
	name := strings.TrimSpace(in.Name)
	devices, ais := 0, 0
	for i := range in.Conditions {
		switch in.Conditions[i].Subject {
		case AutoApprovalSubjectDevicePosture:
			devices++
		case AutoApprovalSubjectAI:
			ais++
		}
	}
	if devices > 1 {
		return AutoApprovalRule{}, errutil.BadRequest("Rule '%s' has more than one device posture check", name)
	}
	if ais > 1 {
		return AutoApprovalRule{}, errutil.BadRequest("Rule '%s' has more than one AI check. Combine their instructions into one.", name)
	}
	rule := AutoApprovalRule{ID: uuid.NewString(), Name: name, Conditions: make([]AutoApprovalCondition, 0, len(in.Conditions))}
	for i := range in.Conditions {
		condition, err := newAutoApprovalCondition(name, &in.Conditions[i])
		if err != nil {
			return AutoApprovalRule{}, err
		}
		rule.Conditions = append(rule.Conditions, condition)
	}
	return rule, nil
}

func newAutoApprovalCondition(rule string, in *AutoApprovalCondition) (AutoApprovalCondition, error) {
	if in.Subject == AutoApprovalSubjectAI {
		return AutoApprovalCondition{}, errutil.BadRequest("Rule '%s': AI checks are not supported in this version", rule)
	}
	if in.Prompt != nil || len(in.ContextConnectionIDs) > 0 {
		return AutoApprovalCondition{}, errutil.BadRequest("Rule '%s': only AI checks take instructions and context connections", rule)
	}
	built := AutoApprovalCondition{ID: uuid.NewString(), Subject: in.Subject, Constraint: in.Constraint, Values: []string{}, ContextConnectionIDs: []string{}}
	switch {
	case in.Subject == AutoApprovalSubjectDevicePosture:
		check := "Device passes the posture checks"
		if in.ConnectionID != nil || len(in.Values) > 0 {
			return built, errutil.BadRequest("Rule '%s': '%s' takes no connection or values. It uses the account template's device posture checks.", rule, check)
		}
		if in.Constraint != autoApprovalDevicePostureConstraint {
			return built, errutil.BadRequest("Rule '%s' uses '%s', which is not a device check. Use: %s", rule, in.Constraint, autoApprovalDevicePostureConstraint)
		}
		return built, nil
	case in.Subject == AutoApprovalSubjectRequester && in.ConnectionID == nil:
		if in.Constraint != autoApprovalRequesterConstraint {
			return built, errutil.BadRequest("Rule '%s' uses '%s', which is not a check on the requester's Infisical user or groups. Use one of: %s", rule, in.Constraint, autoApprovalRequesterConstraint)
		}
		check := "Requester is"
		built.Values = dedupeTrimmed(in.Values)
		if len(built.Values) == 0 {
			return built, errutil.BadRequest("Rule '%s': '%s' needs at least one value", rule, check)
		}
		for _, value := range built.Values {
			if _, _, ok := ParseRequesterCheckValue(value); !ok {
				return built, errutil.BadRequest("Rule '%s': '%s' takes users as 'user:<id>' and groups as 'group:<id>', and '%s' is neither", rule, check, value)
			}
		}
		return built, nil
	case in.ConnectionID == nil:
		return built, errutil.BadRequest("Rule '%s' checks '%s' without saying which connection to read it from", rule, in.Subject)
	}
	return built, errutil.BadRequest("Auto-approval checks on App Connections are not supported in this version")
}

func dedupeTrimmed(values []string) []string {
	out := []string{}
	seen := map[string]bool{}
	for _, v := range values {
		v = strings.TrimSpace(v)
		if v != "" && !seen[v] {
			seen[v] = true
			out = append(out, v)
		}
	}
	return out
}

// ParseRequesterCheckValue reads a requester check value, `user:<id>` or `group:<id>`.
func ParseRequesterCheckValue(value string) (kind ApproverType, id string, ok bool) {
	for _, candidate := range []ApproverType{ApproverTypeUser, ApproverTypeGroup} {
		prefix := fmt.Sprintf("%s:", candidate)
		if rest, found := strings.CutPrefix(value, prefix); found {
			parsed, err := uuid.Parse(rest)
			return candidate, rest, err == nil && parsed.Version() == 4 && len(rest) == 36
		}
	}
	return "", "", false
}

// RequesterCheckMembers lists the users and groups the config's requester checks name, each with the first
// rule naming it, so the caller can check they belong to the policy's project.
func (c *AutoApprovalConfig) RequesterCheckMembers() (users, groups map[string]string) {
	users, groups = map[string]string{}, map[string]string{}
	for i := range c.Rules {
		for j := range c.Rules[i].Conditions {
			condition := &c.Rules[i].Conditions[j]
			if condition.Subject != AutoApprovalSubjectRequester || condition.ConnectionID != nil {
				continue
			}
			for _, value := range condition.Values {
				kind, id, ok := ParseRequesterCheckValue(value)
				if !ok {
					continue
				}
				target := users
				if kind == ApproverTypeGroup {
					target = groups
				}
				if _, named := target[id]; !named {
					target[id] = c.Rules[i].Name
				}
			}
		}
	}
	return users, groups
}
