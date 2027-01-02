package models

import (
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// Rules is what a certificate policy constrains. A nil slice or pointer is a rule the policy does not set,
// stored as null; an empty slice is stored and returned as [].
type Rules struct {
	Subject                   []SubjectRule
	SANs                      []SANRule
	KeyUsages                 *ValueRule
	ExtendedKeyUsages         *ValueRule
	Algorithms                *Algorithms
	Validity                  *Validity
	BasicConstraints          *BasicConstraints
	AllowWildcardCertificates bool
	CustomExtensions          []CustomExtensionRule
}

// Validate checks a complete rule set, in the order the create endpoint reports problems.
func (r Rules) Validate(fipsEnabled bool) error {
	if err := r.validateNames(); err != nil {
		return err
	}
	if err := commonNameSANRuleError(r.Subject, r.Subject != nil, r.SANs); err != nil {
		return err
	}
	if err := r.validateUsages(fipsEnabled); err != nil {
		return err
	}
	if err := keyUsagesIssuable(r.Algorithms, r.KeyUsages); err != nil {
		return err
	}
	return validateCustomExtensionRules(r.CustomExtensions)
}

func (r Rules) validateNames() error {
	if err := validateSubjectRules(r.Subject); err != nil {
		return err
	}
	return validateSANRules(r.SANs)
}

func (r Rules) validateUsages(fipsEnabled bool) error {
	if err := validateUsageRule(r.KeyUsages, "key usage"); err != nil {
		return err
	}
	if err := validateUsageRule(r.ExtendedKeyUsages, "extended key usage"); err != nil {
		return err
	}
	return validateAlgorithms(r.Algorithms, fipsEnabled)
}

// CustomExtensionOIDs lists the OIDs the policy has rules for, or nil when it sets no custom extension rules.
func (r Rules) CustomExtensionOIDs() []string {
	if r.CustomExtensions == nil {
		return nil
	}
	oids := make([]string, len(r.CustomExtensions))
	for i, rule := range r.CustomExtensions {
		oids[i] = rule.OID
	}
	return oids
}

// Policy is a certificate policy. Its name is the slug generated from the name the caller gave.
type Policy struct {
	id          uuid.UUID
	projectID   string
	name        string
	description *string
	rules       Rules
	createdAt   time.Time
	updatedAt   time.Time
}

type Record struct {
	ID          uuid.UUID
	ProjectID   string
	Name        string
	Description *string
	Rules       Rules
	CreatedAt   time.Time
	UpdatedAt   time.Time
}

func NewPolicy(projectID, slug string, description *string, rules Rules) *Policy {
	return &Policy{id: uuid.New(), projectID: projectID, name: slug, description: description, rules: rules}
}

func RestorePolicy(r Record) *Policy {
	return &Policy{
		id: r.ID, projectID: r.ProjectID, name: r.Name, description: r.Description, rules: r.Rules,
		createdAt: r.CreatedAt, updatedAt: r.UpdatedAt,
	}
}

func (p *Policy) ID() uuid.UUID        { return p.id }
func (p *Policy) ProjectID() string    { return p.projectID }
func (p *Policy) Name() string         { return p.name }
func (p *Policy) Description() *string { return p.description }
func (p *Policy) Rules() Rules         { return p.rules }
func (p *Policy) CreatedAt() time.Time { return p.createdAt }
func (p *Policy) UpdatedAt() time.Time { return p.updatedAt }

func (p *Policy) Record() Record {
	return Record{
		ID: p.id, ProjectID: p.projectID, Name: p.name, Description: p.description, Rules: p.rules,
		CreatedAt: p.createdAt, UpdatedAt: p.updatedAt,
	}
}

// Change is a partial update. A nil field is left as it is; a Set flag with a nil value clears the rule.
type Change struct {
	Description               *string
	Subject                   *[]SubjectRule
	SANs                      *[]SANRule
	KeyUsages                 **ValueRule
	ExtendedKeyUsages         **ValueRule
	Algorithms                **Algorithms
	Validity                  **Validity
	BasicConstraints          **BasicConstraints
	AllowWildcardCertificates *bool
	CustomExtensions          *[]CustomExtensionRule
}

// ChangesNames reports whether the change sets the subject or SAN rules.
func (c Change) ChangesNames() bool { return c.Subject != nil || c.SANs != nil }

// ValidateChange checks the parts of a rule set the change sets, against the policy they would produce.
func (p *Policy) ValidateChange(c Change, fipsEnabled bool) error {
	sent := Rules{}
	if c.Subject != nil {
		sent.Subject = *c.Subject
	}
	if c.SANs != nil {
		sent.SANs = *c.SANs
	}
	if c.KeyUsages != nil {
		sent.KeyUsages = *c.KeyUsages
	}
	if c.ExtendedKeyUsages != nil {
		sent.ExtendedKeyUsages = *c.ExtendedKeyUsages
	}
	if c.Algorithms != nil {
		sent.Algorithms = *c.Algorithms
	}
	if err := sent.validateNames(); err != nil {
		return err
	}
	if err := sent.validateUsages(fipsEnabled); err != nil {
		return err
	}
	after := p.applied(c)
	if c.Algorithms != nil || c.KeyUsages != nil {
		if err := keyUsagesIssuable(after.Algorithms, after.KeyUsages); err != nil {
			return err
		}
	}
	if c.CustomExtensions != nil {
		if err := validateCustomExtensionRules(*c.CustomExtensions); err != nil {
			return err
		}
	}
	if c.ChangesNames() {
		return commonNameSANRuleError(after.Subject, after.Subject != nil, after.SANs)
	}
	return nil
}

// Rename sets the slug the service generated and made unique.
func (p *Policy) Rename(slug string) { p.name = slug }

// Apply changes the rules. Call ValidateChange first.
func (p *Policy) Apply(c Change) {
	p.rules = p.applied(c)
	if c.Description != nil {
		p.description = c.Description
	}
}

func (p *Policy) applied(c Change) Rules {
	r := p.rules
	if c.Subject != nil {
		r.Subject = *c.Subject
	}
	if c.SANs != nil {
		r.SANs = *c.SANs
	}
	if c.KeyUsages != nil {
		r.KeyUsages = *c.KeyUsages
	}
	if c.ExtendedKeyUsages != nil {
		r.ExtendedKeyUsages = *c.ExtendedKeyUsages
	}
	if c.Algorithms != nil {
		r.Algorithms = *c.Algorithms
	}
	if c.Validity != nil {
		r.Validity = *c.Validity
	}
	if c.BasicConstraints != nil {
		r.BasicConstraints = *c.BasicConstraints
	}
	if c.AllowWildcardCertificates != nil {
		r.AllowWildcardCertificates = *c.AllowWildcardCertificates
	}
	if c.CustomExtensions != nil {
		r.CustomExtensions = *c.CustomExtensions
	}
	return r
}

// DefaultSAN is a SAN a certificate profile fills in when a request leaves it out.
type DefaultSAN struct {
	Type  SANType
	Value string
}

// DefaultSANsError explains why a profile's default SANs that copy the common name no longer fit the policy.
func (p *Policy) DefaultSANsError(defaults []DefaultSAN) error {
	var referenced []SANType
	for _, d := range defaults {
		if d.Value == CommonNameReference && !containsType(referenced, d.Type) {
			referenced = append(referenced, d.Type)
		}
	}
	if len(referenced) == 0 {
		return nil
	}
	if !allowsCommonName(p.rules.Subject, p.rules.Subject != nil) {
		return errutil.BadRequest("The default SAN %q (%s) needs a common name, but this profile's policy does not allow one. Allow a common name in the policy, or remove that default SAN.", "Same as common name", CommonNameReference)
	}
	var refused, denied []string
	for _, t := range referenced {
		rule, ok := p.sanRule(t)
		if p.rules.SANs != nil && !ok {
			refused = append(refused, string(t))
		}
		if ok && contains(rule.Denied, CommonNameReference) {
			denied = append(denied, string(t))
		}
	}
	if len(refused) > 0 {
		return errutil.BadRequest("The default SAN %q (%s) is set for %s, but this profile's policy does not allow that SAN type. Add a rule for it to the policy, or remove that default SAN.", "Same as common name", CommonNameReference, joinComma(refused))
	}
	if len(denied) > 0 {
		return errutil.BadRequest("The default SAN %q (%s) is set for %s, but this profile's policy denies a SAN equal to the common name for that type. Remove the default SAN, or the denied value from the policy.", "Same as common name", CommonNameReference, joinComma(denied))
	}
	return nil
}

func (p *Policy) sanRule(t SANType) (SANRule, bool) {
	for _, r := range p.rules.SANs {
		if r.Type == t {
			return r, true
		}
	}
	return SANRule{}, false
}

func containsType(types []SANType, t SANType) bool {
	for _, x := range types {
		if x == t {
			return true
		}
	}
	return false
}
