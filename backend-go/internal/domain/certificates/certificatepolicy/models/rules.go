package models

import (
	"fmt"
	"slices"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

// ValueRule lists the values a certificate may carry, must carry, and must not carry for one attribute.
// A nil list is absent; an empty list is present and empty, which the rules treat differently.
type ValueRule struct {
	Allowed  []string
	Required []string
	Denied   []string
}

func (r ValueRule) isEmpty() bool { return r.Allowed == nil && r.Required == nil && r.Denied == nil }

func (r ValueRule) lists() []namedList {
	return []namedList{{"allowed", r.Allowed}, {"required", r.Required}, {"denied", r.Denied}}
}

// references reports whether any list of the rule names value.
func (r ValueRule) references(value string) bool {
	return slices.Contains(r.Allowed, value) || slices.Contains(r.Required, value) || slices.Contains(r.Denied, value)
}

type namedList struct {
	name   string
	values []string
}

type SubjectRule struct {
	Type SubjectAttributeType
	ValueRule
}

type SANRule struct {
	Type SANType
	ValueRule
}

type Algorithms struct {
	Signature    []string
	KeyAlgorithm []string
}

type Validity struct {
	Max *string
}

// PolicyState is whether a policy allows, requires or denies a certificate property.
type PolicyState string

const (
	StateAllowed  PolicyState = "allowed"
	StateRequired PolicyState = "required"
	StateDenied   PolicyState = "denied"
)

type BasicConstraints struct {
	IsCA          *PolicyState
	MaxPathLength *int
}

// Criticality constrains whether a custom extension is marked critical.
type Criticality string

const (
	Critical    Criticality = "critical"
	NotCritical Criticality = "not_critical"
)

type CustomExtensionRule struct {
	OID      string
	Label    *string
	Critical *Criticality
	ValueRule
}

func findDuplicates(values []string) []string {
	seen := map[string]bool{}
	var duplicates []string
	for _, v := range values {
		if seen[v] && !slices.Contains(duplicates, v) {
			duplicates = append(duplicates, v)
		}
		seen[v] = true
	}
	return duplicates
}

// uniqueTypes refuses a request that names one attribute type twice.
func uniqueTypes[T ~string](types []T) error {
	seen := map[T]bool{}
	for _, t := range types {
		if seen[t] {
			return errutil.Forbidden("Duplicate attribute type '%s' found in request. Each attribute type must appear only once.", t)
		}
		seen[t] = true
	}
	return nil
}

func validateSubjectRules(rules []SubjectRule) error {
	types := make([]SubjectAttributeType, len(rules))
	for i, r := range rules {
		types[i] = r.Type
	}
	if err := uniqueTypes(types); err != nil {
		return err
	}
	for _, r := range rules {
		if r.isEmpty() {
			return errutil.Forbidden("The subject rule for '%s' has no values. Add at least one allowed, required or denied value, or remove the rule.", r.Type)
		}
		for _, l := range r.lists() {
			if d := findDuplicates(l.values); len(d) > 0 {
				return errutil.Forbidden("The %s list of the subject rule for '%s' repeats %s. List each value once.", l.name, r.Type, strings.Join(d, ", "))
			}
		}
	}
	return nil
}

func validateSANRules(rules []SANRule) error {
	types := make([]SANType, len(rules))
	for i, r := range rules {
		types[i] = r.Type
	}
	if err := uniqueTypes(types); err != nil {
		return err
	}
	for _, r := range rules {
		if r.isEmpty() {
			return errutil.Forbidden("The SAN rule for '%s' has no values. Add at least one allowed, required or denied value, or remove the rule.", r.Type)
		}
		for _, l := range r.lists() {
			if d := findDuplicates(l.values); len(d) > 0 {
				return errutil.Forbidden("The %s list of the SAN rule for '%s' repeats %s. List each value once.", l.name, r.Type, strings.Join(d, ", "))
			}
		}
		var conflicting []string
		for _, v := range r.Required {
			if slices.Contains(r.Denied, v) {
				if v == CommonNameReference {
					v = fmt.Sprintf("%q (%s)", "Same as common name", v)
				}
				conflicting = append(conflicting, v)
			}
		}
		if len(conflicting) > 0 {
			return errutil.BadRequest("SAN rule for type '%s' both requires and denies %s, so no request could ever satisfy it.", r.Type, strings.Join(conflicting, ", "))
		}
	}
	return nil
}

// validateUsageRule checks a key usage or extended key usage rule; label is "key usage" or "extended key usage".
func validateUsageRule(rule *ValueRule, label string) error {
	if rule == nil {
		return nil
	}
	if rule.isEmpty() {
		return errutil.BadRequest("The %s rule has no values. Add at least one allowed, required or denied %s, or remove the rule.", label, label)
	}
	for _, l := range rule.lists() {
		if d := findDuplicates(l.values); len(d) > 0 {
			return errutil.BadRequest("The %s %ss list repeats %s. List each %s once.", l.name, label, strings.Join(d, ", "), label)
		}
	}
	return nil
}

func allowsCommonName(subject []SubjectRule, hasSubject bool) bool {
	if !hasSubject {
		return true
	}
	for _, r := range subject {
		if r.Type == SubjectCommonName {
			return r.Allowed != nil || r.Required != nil
		}
	}
	return false
}

func commonNameSANRuleError(subject []SubjectRule, hasSubject bool, sans []SANRule) error {
	references := slices.ContainsFunc(sans, func(r SANRule) bool { return r.references(CommonNameReference) })
	if !references || allowsCommonName(subject, hasSubject) {
		return nil
	}
	return errutil.BadRequest("To use %q (%s) in a SAN rule, allow a common name in the policy's subject rules.", "Same as common name", CommonNameReference)
}

func validateAlgorithms(algorithms *Algorithms, fipsEnabled bool) error {
	if algorithms == nil || !fipsEnabled {
		return nil
	}
	for _, a := range slices.Concat(algorithms.KeyAlgorithm, algorithms.Signature) {
		if usesEd25519(a) {
			return errutil.BadRequest("%s is not available because this instance runs in FIPS mode, which does not allow Ed25519. Choose a composite algorithm that uses ECDSA or RSA.", a)
		}
	}
	return nil
}

// keyUsagesIssuable refuses required key usages no allowed key can carry, when every allowed key can only sign.
func keyUsagesIssuable(algorithms *Algorithms, keyUsages *ValueRule) error {
	if algorithms == nil || keyUsages == nil || len(algorithms.KeyAlgorithm) == 0 {
		return nil
	}
	for _, a := range algorithms.KeyAlgorithm {
		if !isPQCAlgorithm(a) {
			return nil
		}
	}
	var required []string
	for _, u := range keyUsages.Required {
		if keyUsagesOnlyForEncryption[u] {
			required = append(required, u)
		}
	}
	if len(required) == 0 {
		return nil
	}
	usages, pronoun := required[0], "this usage"
	if len(required) > 1 {
		usages = strings.Join(required[:len(required)-1], ", ") + " and " + required[len(required)-1]
		pronoun = "these usages"
	}
	return errutil.BadRequest("%s can't be required here. This policy allows only post-quantum and composite keys, and those keys can only sign. Make %s optional, or allow an RSA or ECDSA key algorithm.", usages, pronoun)
}

func concat(lists ...[]string) []string { return slices.Concat(lists...) }

func contains(list []string, value string) bool { return slices.Contains(list, value) }

func joinComma(values []string) string { return strings.Join(values, ", ") }
