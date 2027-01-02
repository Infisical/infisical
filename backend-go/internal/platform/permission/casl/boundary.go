package casl

import (
	"strings"

	"github.com/infisical/api/internal/platform/permission/picomatch"
)

// MissingPermission is one thing a rule set grants that the parent rule set does not.
type MissingPermission struct {
	Action     string         `json:"action"`
	Subject    string         `json:"subject"`
	Conditions map[string]any `json:"conditions,omitempty"`
}

// Listing folders is granted implicitly with other secret permissions, so it never counts as an escalation.
var boundaryIgnoredPermissions = map[string]bool{permissionSetID("read", "secret-folders"): true}

func permissionSetID(action, subject string) string { return action + ":" + subject }

// conditionOperators is one field's condition as an operator object. A plain value means {$eq: value}.
// Lookups follow JavaScript truthiness where the TS boundary check does, because an empty string or an
// empty operator must behave as "not set" here exactly as it does there.
type conditionOperators map[string]any

func operatorsOf(condition any) conditionOperators {
	switch typed := normalizeValue(condition).(type) {
	case string:
		return conditionOperators{OpEq: typed}
	case map[string]any:
		return typed
	}
	return conditionOperators{}
}

func truthy(value any) bool {
	switch typed := value.(type) {
	case nil:
		return false
	case string:
		return typed != ""
	case bool:
		return typed
	case float64:
		return typed != 0
	}
	return true
}

func (o conditionOperators) list(operator string) ([]any, bool) {
	list, ok := o[operator].([]any)
	return list, ok
}

func globMatches(value, pattern any) bool {
	text, isText := value.(string)
	glob, isGlob := pattern.(string)
	return isText && isGlob && picomatch.IsMatch(text, glob)
}

func isOperatorsASubset(parent, subset conditionOperators) bool {
	if truthy(subset[OpEq]) || truthy(subset[OpNe]) {
		value := subset[OpEq]
		isInverted := !truthy(subset[OpEq])
		if isInverted {
			value = subset[OpNe]
		}
		parentIn, parentHasIn := parent.list(OpIn)

		if isInverted && (truthy(parent[OpEq]) || parentHasIn) {
			return false
		}
		if truthy(parent[OpEq]) && scalarEqual(parent[OpEq], value) == isInverted {
			return false
		}
		if truthy(parent[OpNe]) && scalarEqual(parent[OpNe], value) != isInverted {
			return false
		}
		if parentHasIn && includes(parentIn, value) == isInverted {
			return false
		}
		if truthy(parent[OpGlob]) && (isInverted || !globMatches(value, parent[OpGlob])) {
			return false
		}
	}

	if subsetIn, ok := subset.list(OpIn); ok {
		if truthy(parent[OpEq]) && (len(subsetIn) != 1 || !scalarEqual(subsetIn[0], parent[OpEq])) {
			return false
		}
		if truthy(parent[OpNe]) && includes(subsetIn, parent[OpNe]) {
			return false
		}
		if parentIn, parentHasIn := parent.list(OpIn); parentHasIn {
			for _, value := range subsetIn {
				if !includes(parentIn, value) {
					return false
				}
			}
		}
		if truthy(parent[OpGlob]) {
			for _, value := range subsetIn {
				if !globMatches(value, parent[OpGlob]) {
					return false
				}
			}
		}
	}

	if truthy(subset[OpGlob]) {
		subsetGlob, _ := subset[OpGlob].(string)
		if picomatch.IsGlob(subsetGlob) {
			for operator := range parent {
				if operator != OpGlob && operator != OpNe {
					return false
				}
			}
		}
		if truthy(parent[OpEq]) && !scalarEqual(parent[OpEq], subset[OpGlob]) {
			return false
		}
		if truthy(parent[OpNe]) && globMatches(parent[OpNe], subsetGlob) {
			return false
		}
		if parentIn, parentHasIn := parent.list(OpIn); parentHasIn && !includes(parentIn, subset[OpGlob]) {
			return false
		}
		if truthy(parent[OpGlob]) {
			parentGlob, _ := parent[OpGlob].(string)
			if !IsGlobSubsetOfGlob(parentGlob, subsetGlob) {
				return false
			}
		}
	}
	return true
}

// areOperatorsDisjoint reports whether two constraints provably share no value. False means
// "possibly overlapping", which callers treat as overlapping.
func areOperatorsDisjoint(a, b conditionOperators) bool {
	aEq, aHasEq := a[OpEq]
	aNe, aHasNe := a[OpNe]
	aIn, aHasIn := a.list(OpIn)
	aGlob, aHasGlob := a[OpGlob]
	bEq, bHasEq := b[OpEq]
	bNe, bHasNe := b[OpNe]
	bIn, bHasIn := b.list(OpIn)
	bGlob, bHasGlob := b[OpGlob]

	anyMatch := func(values []any, glob any) bool {
		for _, value := range values {
			if globMatches(value, glob) {
				return true
			}
		}
		return false
	}
	allEqual := func(values []any, wanted any) bool {
		for _, value := range values {
			if !scalarEqual(value, wanted) {
				return false
			}
		}
		return true
	}

	switch {
	case aHasEq && bHasEq:
		return !scalarEqual(aEq, bEq)
	case aHasEq && bHasNe:
		return scalarEqual(aEq, bNe)
	case bHasEq && aHasNe:
		return scalarEqual(bEq, aNe)
	case aHasEq && bHasIn:
		return !includes(bIn, aEq)
	case bHasEq && aHasIn:
		return !includes(aIn, bEq)
	case aHasEq && bHasGlob:
		return !globMatches(aEq, bGlob)
	case bHasEq && aHasGlob:
		return !globMatches(bEq, aGlob)
	case aHasIn && bHasIn:
		for _, value := range aIn {
			if includes(bIn, value) {
				return false
			}
		}
		return true
	case aHasIn && bHasGlob:
		return !anyMatch(aIn, bGlob)
	case bHasIn && aHasGlob:
		return !anyMatch(bIn, aGlob)
	case aHasIn && bHasNe:
		return allEqual(aIn, bNe)
	case bHasIn && aHasNe:
		return allEqual(bIn, aNe)
	case aHasGlob && bHasGlob:
		left, _ := aGlob.(string)
		right, _ := bGlob.(string)
		return HaveDisjointLiteralPrefixes(left, right)
	case aHasGlob && bHasNe:
		return scalarEqual(aGlob, bNe)
	case bHasGlob && aHasNe:
		return scalarEqual(bGlob, aNe)
	}
	return false
}

func isSubsetOfAllowRule(parentConditions, subsetConditions map[string]any) bool {
	if parentConditions == nil {
		return true
	}
	for field, parentCondition := range parentConditions {
		subsetCondition := normalizeValue(subsetConditions[field])
		if !truthy(subsetCondition) {
			return false
		}
		if !isOperatorsASubset(operatorsOf(parentCondition), operatorsOf(subsetCondition)) {
			return false
		}
	}
	return true
}

func overlapsDenyRule(denyConditions, subsetConditions map[string]any) bool {
	if denyConditions == nil {
		return true
	}
	for field, denyCondition := range denyConditions {
		subsetCondition := normalizeValue(subsetConditions[field])
		if truthy(subsetCondition) && areOperatorsDisjoint(operatorsOf(denyCondition), operatorsOf(subsetCondition)) {
			return false
		}
	}
	return true
}

func missingForSameActionAndSubject(parentRules, subsetRules []compiledRule) []map[string]any {
	onlyUnconditionalAllows := len(parentRules) > 0
	for _, parentRule := range parentRules {
		if parentRule.rule.Inverted || parentRule.rule.Conditions != nil {
			onlyUnconditionalAllows = false
		}
	}
	if onlyUnconditionalAllows {
		return nil
	}

	var missing []map[string]any
	for _, subsetRule := range subsetRules {
		withinAnAllowRule, inDeniedRegion := false, false
		for _, parentRule := range parentRules {
			if parentRule.rule.Inverted {
				inDeniedRegion = inDeniedRegion || overlapsDenyRule(parentRule.conditions, subsetRule.conditions)
			} else {
				withinAnAllowRule = withinAnAllowRule || isSubsetOfAllowRule(parentRule.conditions, subsetRule.conditions)
			}
		}
		if !withinAnAllowRule || inDeniedRegion {
			missing = append(missing, subsetRule.rule.Conditions)
			// The TS check stops at the first rule that escapes the parent.
			break
		}
	}
	return missing
}

// ValidatePermissionBoundary returns what subset grants beyond parent; an empty result means subset
// stays within parent. It is conservative: anything it cannot prove contained is reported.
func ValidatePermissionBoundary(parent, subset *Ability) []MissingPermission {
	checked := map[string]bool{}
	var missing []MissingPermission

	for _, subsetRule := range subset.rules {
		// A rule naming several subjects is compared as one joined subject, as the TS check does.
		subject := strings.Join(subsetRule.rule.Subject, ",")
		var actions []string
		for _, action := range subsetRule.rule.Action {
			id := permissionSetID(action, subject)
			if !checked[id] && !boundaryIgnoredPermissions[id] {
				actions = append(actions, action)
			}
		}

		for _, action := range actions {
			parentRules := parent.possibleRulesFor(action, subject)
			hasAllowRule := false
			for _, parentRule := range parentRules {
				hasAllowRule = hasAllowRule || !parentRule.rule.Inverted
			}
			if !hasAllowRule {
				missing = append(missing, MissingPermission{Action: action, Subject: subject})
				continue
			}
			for _, conditions := range missingForSameActionAndSubject(parentRules, subset.possibleRulesFor(action, subject)) {
				missing = append(missing, MissingPermission{Action: action, Subject: subject, Conditions: conditions})
			}
		}
		for _, action := range actions {
			checked[permissionSetID(action, subject)] = true
		}
	}
	return missing
}
