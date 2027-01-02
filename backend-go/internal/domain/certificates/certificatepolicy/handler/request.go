package handler

import (
	"bytes"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"

	"github.com/infisical/api/internal/domain/certificates/certificatepolicy/models"
	accesscontrolmodels "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/errutil"
)

// policyBody is the create and update body. A rule field is raw JSON so an absent field (nil) differs from null.
type policyBody struct {
	ProjectID                 *string         `json:"projectId"`
	Name                      *string         `json:"name"`
	Description               *string         `json:"description"`
	Subject                   json.RawMessage `json:"subject"`
	SANs                      json.RawMessage `json:"sans"`
	KeyUsages                 json.RawMessage `json:"keyUsages"`
	ExtendedKeyUsages         json.RawMessage `json:"extendedKeyUsages"`
	Algorithms                json.RawMessage `json:"algorithms"`
	Validity                  json.RawMessage `json:"validity"`
	BasicConstraints          json.RawMessage `json:"basicConstraints"`
	AllowWildcardCertificates *bool           `json:"allowWildcardCertificates"`
	CustomExtensions          json.RawMessage `json:"customExtensions"`
}

const (
	maxRuleValues       = 100
	maxSequences        = 25
	maxDomainComponents = 50
	maxTextLength       = 255
	maxExtensionValue   = 4096
	maxLabelLength      = 64
)

type valueRuleJSON struct {
	Type     *string   `json:"type"`
	OID      *string   `json:"oid"`
	Label    *string   `json:"label"`
	Critical *string   `json:"critical"`
	Allowed  *[]string `json:"allowed"`
	Required *[]string `json:"required"`
	Denied   *[]string `json:"denied"`
}

func (v valueRuleJSON) lists() []struct {
	name   string
	values *[]string
} {
	return []struct {
		name   string
		values *[]string
	}{{"allowed", v.Allowed}, {"required", v.Required}, {"denied", v.Denied}}
}

func (v valueRuleJSON) model() models.ValueRule {
	deref := func(p *[]string) []string {
		if p == nil {
			return nil
		}
		return *p
	}
	return models.ValueRule{Allowed: deref(v.Allowed), Required: deref(v.Required), Denied: deref(v.Denied)}
}

func (v valueRuleJSON) empty() bool { return v.Allowed == nil && v.Required == nil && v.Denied == nil }

func isNull(raw json.RawMessage) bool { return bytes.Equal(bytes.TrimSpace(raw), []byte("null")) }

func decode(raw json.RawMessage, dst any, path ...any) error {
	if err := json.Unmarshal(raw, dst); err != nil {
		return errutil.Invalid("Invalid input", path...)
	}
	return nil
}

func join(path []any, more ...any) []any { return append(slices.Clone(path), more...) }

// checkList validates each list of a rule with check and trims the values the way the Zod schema does.
func checkList(rule *valueRuleJSON, path []any, trim bool, check func(value string, path []any) error) error {
	for _, list := range rule.lists() {
		if list.values == nil {
			continue
		}
		if len(*list.values) > maxRuleValues {
			return errutil.Invalid(fmt.Sprintf("Array must contain at most %d element(s)", maxRuleValues), join(path, list.name)...)
		}
		for i, value := range *list.values {
			if trim {
				value = strings.TrimSpace(value)
				(*list.values)[i] = value
			}
			if err := check(value, join(path, list.name, i)); err != nil {
				return err
			}
		}
	}
	return nil
}

func checkRequestReference(value string, path []any) error {
	if strings.Contains(value, "{{") && value != models.CommonNameReference {
		return errutil.Invalid(fmt.Sprintf(`'%s' is not a supported reference. Use %s as the whole value, or a value without "{{".`, value, models.CommonNameReference), path...)
	}
	return nil
}

func checkText(max int, tooLong string) func(string, []any) error {
	return func(value string, path []any) error {
		if value == "" {
			return errutil.Invalid("Value cannot be empty", path...)
		}
		if len([]rune(value)) > max {
			return errutil.Invalid(tooLong, path...)
		}
		return nil
	}
}

func checkDomainComponentSequence(value string, path []any) error {
	if err := checkText(maxTextLength, fmt.Sprintf("Value cannot exceed %d characters", maxTextLength))(value, path); err != nil {
		return err
	}
	components := strings.Split(value, ",")
	for _, c := range components {
		c = strings.TrimSpace(c)
		if c == "" || len(c) > 255 {
			return errutil.Invalid("A domain component sequence must be comma-separated components, most specific first", path...)
		}
	}
	if len(components) > maxDomainComponents {
		return errutil.Invalid(fmt.Sprintf("A domain component sequence cannot exceed %d components", maxDomainComponents), path...)
	}
	return nil
}

func parseSubject(raw json.RawMessage) ([]models.SubjectRule, error) {
	var rules []valueRuleJSON
	if err := decode(raw, &rules, "subject"); err != nil {
		return nil, err
	}
	if len(rules) > maxRuleValues {
		return nil, errutil.Invalid(fmt.Sprintf("Array must contain at most %d element(s)", maxRuleValues), "subject")
	}
	out := make([]models.SubjectRule, len(rules))
	for i := range rules {
		path := []any{"subject", i}
		r := &rules[i]
		if r.Type == nil || !slices.Contains(models.SubjectAttributeTypes, models.SubjectAttributeType(*r.Type)) {
			return nil, errutil.Invalid("Invalid discriminator value. Expected 'common_name' | 'organization' | 'country' | 'state' | 'locality' | 'organizational_unit' | 'domain_component'", join(path, "type")...)
		}
		var err error
		if models.SubjectAttributeType(*r.Type) == models.SubjectDomainComponent {
			for _, list := range r.lists() {
				if list.values != nil && len(*list.values) > maxSequences {
					return nil, errutil.Invalid(fmt.Sprintf("Array must contain at most %d element(s)", maxSequences), join(path, list.name)...)
				}
			}
			err = checkList(r, path, true, checkDomainComponentSequence)
		} else {
			err = checkList(r, path, true, checkText(maxTextLength, fmt.Sprintf("Value cannot exceed %d characters", maxTextLength)))
		}
		if err != nil {
			return nil, err
		}
		if r.empty() {
			return nil, errutil.Invalid("Subject attribute must have at least one allowed, required, or denied value", path...)
		}
		out[i] = models.SubjectRule{Type: models.SubjectAttributeType(*r.Type), ValueRule: r.model()}
	}
	return out, nil
}

func parseSANs(raw json.RawMessage) ([]models.SANRule, error) {
	var rules []valueRuleJSON
	if err := decode(raw, &rules, "sans"); err != nil {
		return nil, err
	}
	if len(rules) > maxRuleValues {
		return nil, errutil.Invalid(fmt.Sprintf("Array must contain at most %d element(s)", maxRuleValues), "sans")
	}
	out := make([]models.SANRule, len(rules))
	for i := range rules {
		path := []any{"sans", i}
		r := &rules[i]
		if r.Type == nil || !slices.Contains(models.SANTypes, models.SANType(*r.Type)) {
			return nil, errutil.Invalid("Invalid enum value. Expected 'dns_name' | 'ip_address' | 'email' | 'uri' | 'upn'", join(path, "type")...)
		}
		err := checkList(r, path, false, func(value string, path []any) error {
			if len([]rune(value)) > maxTextLength {
				return errutil.Invalid(fmt.Sprintf("String must contain at most %d character(s)", maxTextLength), path...)
			}
			return checkRequestReference(value, path)
		})
		if err != nil {
			return nil, err
		}
		if r.empty() {
			return nil, errutil.Invalid("SAN must have at least one allowed, required, or denied value", path...)
		}
		if models.SANType(*r.Type) == models.SANIPAddress {
			for _, list := range r.lists() {
				if list.values == nil {
					continue
				}
				for _, v := range *list.values {
					if strings.Contains(v, "/") {
						return nil, errutil.Invalid(fmt.Sprintf("IP address rules don't support CIDR notation ('%s'). Use an address or a wildcard pattern such as '10.0.0.*'.", v), path...)
					}
				}
			}
		}
		out[i] = models.SANRule{Type: models.SANType(*r.Type), ValueRule: r.model()}
	}
	return out, nil
}

func parseUsages(raw json.RawMessage, field string, allowed []string, label, article string) (*models.ValueRule, error) {
	var r valueRuleJSON
	if err := decode(raw, &r, field); err != nil {
		return nil, err
	}
	path := []any{field}
	err := checkList(&r, path, false, func(value string, path []any) error {
		if !slices.Contains(allowed, value) {
			return errutil.Invalid(fmt.Sprintf("Invalid enum value. Expected '%s', received '%s'", strings.Join(allowed, "' | '"), value), path...)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if r.empty() {
		return nil, errutil.Invalid(fmt.Sprintf("%s must have at least one allowed, required, or denied value", label), path...)
	}
	if r.Denied != nil {
		for _, d := range *r.Denied {
			if (r.Allowed != nil && slices.Contains(*r.Allowed, d)) || (r.Required != nil && slices.Contains(*r.Required, d)) {
				return nil, errutil.Invalid(fmt.Sprintf("%s cannot be both denied and present in the allowed or required arrays.", article), path...)
			}
		}
	}
	rule := r.model()
	return &rule, nil
}

func parseAlgorithmList(raw json.RawMessage, kind models.AlgorithmKind, path []any) ([]string, error) {
	var items []json.RawMessage
	if err := decode(raw, &items, path...); err != nil {
		return nil, err
	}
	values, documented := kind.Values(), strings.Join(kind.Documented(), ", ")
	if len(items) > len(values) {
		items = items[:len(values)+1]
	}
	out := make([]string, 0, len(items))
	for i, item := range items {
		var value string
		if err := json.Unmarshal(item, &value); err != nil {
			return nil, errutil.Invalid(fmt.Sprintf("Each %s algorithm must be a string. Use one of: %s.", kind, documented), join(path, i)...)
		}
		if !slices.Contains(values, value) {
			shown := value
			if len(shown) > 64 {
				shown = shown[:64] + "..."
			}
			return nil, errutil.Invalid(fmt.Sprintf("Unsupported %s algorithm '%s'. Use one of: %s.", kind, shown, documented), join(path, i)...)
		}
		out = append(out, value)
	}
	if len(out) == 0 {
		return nil, errutil.Invalid(fmt.Sprintf("At least one %s algorithm must be provided", kind), path...)
	}
	if len(out) > len(values) {
		return nil, errutil.Invalid(fmt.Sprintf("List at most %d %s algorithms, each once.", len(values), kind), path...)
	}
	return out, nil
}

func parseAlgorithms(raw json.RawMessage) (*models.Algorithms, error) {
	var a struct {
		Signature    json.RawMessage `json:"signature"`
		KeyAlgorithm json.RawMessage `json:"keyAlgorithm"`
	}
	if err := decode(raw, &a, "algorithms"); err != nil {
		return nil, err
	}
	out := &models.Algorithms{}
	var err error
	if a.Signature != nil {
		if out.Signature, err = parseAlgorithmList(a.Signature, models.AlgorithmSignature, []any{"algorithms", "signature"}); err != nil {
			return nil, err
		}
	}
	if a.KeyAlgorithm != nil {
		if out.KeyAlgorithm, err = parseAlgorithmList(a.KeyAlgorithm, models.AlgorithmKey, []any{"algorithms", "keyAlgorithm"}); err != nil {
			return nil, err
		}
	}
	return out, nil
}

var validityMax = regexp.MustCompile(`^\d+[dhmy]$`)

func parseValidity(raw json.RawMessage) (*models.Validity, error) {
	var v struct {
		Max *string `json:"max"`
	}
	if err := decode(raw, &v, "validity"); err != nil {
		return nil, err
	}
	if v.Max != nil && *v.Max != "" && !validityMax.MatchString(*v.Max) {
		return nil, errutil.Invalid("Max validity must be in format like '365d', '12m', '1y', or '24h'", "validity", "max")
	}
	return &models.Validity{Max: v.Max}, nil
}

func parseBasicConstraints(raw json.RawMessage) (*models.BasicConstraints, error) {
	var b struct {
		IsCA          *string  `json:"isCA"`
		MaxPathLength *float64 `json:"maxPathLength"`
	}
	if err := decode(raw, &b, "basicConstraints"); err != nil {
		return nil, err
	}
	out := &models.BasicConstraints{}
	if b.IsCA != nil {
		state := models.PolicyState(*b.IsCA)
		if state != models.StateAllowed && state != models.StateRequired && state != models.StateDenied {
			return nil, errutil.Invalid(fmt.Sprintf("Invalid enum value. Expected 'allowed' | 'required' | 'denied', received '%s'", *b.IsCA), "basicConstraints", "isCA")
		}
		out.IsCA = &state
	}
	if b.MaxPathLength != nil {
		n := *b.MaxPathLength
		if n != float64(int(n)) {
			return nil, errutil.Invalid("Path length must be an integer", "basicConstraints", "maxPathLength")
		}
		if n < -1 {
			return nil, errutil.Invalid("Path length must be -1 (unlimited) or a non-negative integer", "basicConstraints", "maxPathLength")
		}
		length := int(n)
		out.MaxPathLength = &length
	}
	return out, nil
}

func parseCustomExtensions(raw json.RawMessage) ([]models.CustomExtensionRule, error) {
	var rules []valueRuleJSON
	if err := decode(raw, &rules, "customExtensions"); err != nil {
		return nil, err
	}
	if len(rules) > maxRuleValues {
		return nil, errutil.Invalid(fmt.Sprintf("Array must contain at most %d element(s)", maxRuleValues), "customExtensions")
	}
	out := make([]models.CustomExtensionRule, len(rules))
	for i := range rules {
		path := []any{"customExtensions", i}
		r := &rules[i]
		if r.OID == nil {
			return nil, errutil.Invalid("Required", join(path, "oid")...)
		}
		oid := strings.TrimSpace(*r.OID)
		if msg := models.ValidateExtensionOID(oid); msg != "" {
			return nil, errutil.Invalid(msg, join(path, "oid")...)
		}
		rule := models.CustomExtensionRule{OID: oid}
		if r.Label != nil {
			label := strings.TrimSpace(*r.Label)
			if label == "" {
				return nil, errutil.Invalid("Name cannot be empty", join(path, "label")...)
			}
			if len([]rune(label)) > maxLabelLength {
				return nil, errutil.Invalid("Name cannot exceed 64 characters", join(path, "label")...)
			}
			rule.Label = &label
		}
		if r.Critical != nil {
			c := models.Criticality(*r.Critical)
			if c != models.Critical && c != models.NotCritical {
				return nil, errutil.Invalid(fmt.Sprintf("Invalid enum value. Expected 'critical' | 'not_critical', received '%s'", *r.Critical), join(path, "critical")...)
			}
			rule.Critical = &c
		}
		if err := checkList(r, path, true, checkText(maxExtensionValue, "Value is too large")); err != nil {
			return nil, err
		}
		if (r.Allowed == nil || len(*r.Allowed) == 0) && (r.Required == nil || len(*r.Required) == 0) && (r.Denied == nil || len(*r.Denied) == 0) {
			return nil, errutil.Invalid("Custom extension rule must have at least one allowed, required, or denied value", path...)
		}
		rule.ValueRule = r.model()
		out[i] = rule
	}
	return out, nil
}

func checkSlugName(name string) error {
	if name == "" {
		return errutil.Invalid("Name field must be at least 1 lowercase character", "name")
	}
	if len([]rune(name)) > 255 {
		return errutil.Invalid("Name field must be at most 255 lowercase characters", "name")
	}
	if accesscontrolmodels.Slugify(name) != name {
		return errutil.Invalid("Name field can only contain lowercase letters, numbers, and hyphens", "name")
	}
	return nil
}

func checkDescription(description *string) error {
	if description == nil {
		return nil
	}
	*description = strings.TrimSpace(*description)
	if len([]rune(*description)) > maxTextLength {
		return errutil.Invalid(fmt.Sprintf("Description cannot exceed %d characters", maxTextLength), "description")
	}
	return nil
}

// change parses the rule fields of the body. A field left out stays nil; null clears the rule.
func (b *policyBody) change() (models.Change, error) {
	var c models.Change
	c.Description = b.Description
	c.AllowWildcardCertificates = b.AllowWildcardCertificates
	if b.Subject != nil {
		var v []models.SubjectRule
		if !isNull(b.Subject) {
			parsed, err := parseSubject(b.Subject)
			if err != nil {
				return c, err
			}
			v = parsed
		}
		c.Subject = &v
	}
	if b.SANs != nil {
		var v []models.SANRule
		if !isNull(b.SANs) {
			parsed, err := parseSANs(b.SANs)
			if err != nil {
				return c, err
			}
			v = parsed
		}
		c.SANs = &v
	}
	var err error
	if c.KeyUsages, err = optionalRule(b.KeyUsages, func(raw json.RawMessage) (*models.ValueRule, error) {
		return parseUsages(raw, "keyUsages", models.KeyUsages, "Key usages", "A key usage")
	}); err != nil {
		return c, err
	}
	if c.ExtendedKeyUsages, err = optionalRule(b.ExtendedKeyUsages, func(raw json.RawMessage) (*models.ValueRule, error) {
		return parseUsages(raw, "extendedKeyUsages", models.ExtendedKeyUsages, "Extended key usages", "An extended key usage")
	}); err != nil {
		return c, err
	}
	if b.Algorithms != nil {
		var v *models.Algorithms
		if !isNull(b.Algorithms) {
			if v, err = parseAlgorithms(b.Algorithms); err != nil {
				return c, err
			}
		}
		c.Algorithms = &v
	}
	if b.Validity != nil {
		var v *models.Validity
		if !isNull(b.Validity) {
			if v, err = parseValidity(b.Validity); err != nil {
				return c, err
			}
		}
		c.Validity = &v
	}
	if b.BasicConstraints != nil {
		var v *models.BasicConstraints
		if !isNull(b.BasicConstraints) {
			if v, err = parseBasicConstraints(b.BasicConstraints); err != nil {
				return c, err
			}
		}
		c.BasicConstraints = &v
	}
	if b.CustomExtensions != nil {
		var v []models.CustomExtensionRule
		if !isNull(b.CustomExtensions) {
			if v, err = parseCustomExtensions(b.CustomExtensions); err != nil {
				return c, err
			}
		}
		c.CustomExtensions = &v
	}
	return c, nil
}

func optionalRule(raw json.RawMessage, parse func(json.RawMessage) (*models.ValueRule, error)) (**models.ValueRule, error) {
	if raw == nil {
		return nil, nil
	}
	var v *models.ValueRule
	if !isNull(raw) {
		parsed, err := parse(raw)
		if err != nil {
			return nil, err
		}
		v = parsed
	}
	return &v, nil
}

// rules builds the rule set of a new policy from a parsed change.
func rulesOf(c models.Change) models.Rules {
	r := models.Rules{AllowWildcardCertificates: true}
	p := models.RestorePolicy(models.Record{Rules: r})
	p.Apply(c)
	return p.Rules()
}

func trimSpace(s string) string { return strings.TrimSpace(s) }
