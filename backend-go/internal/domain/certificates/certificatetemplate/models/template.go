// Package models holds the legacy certificate template: a CA plus the name patterns, lifetime and key
// usages certificates issued from it must follow. The v1 (/api/v1/pki/certificate-templates) and v2
// (/api/v2/pki/certificate-templates) routes share the certificate_templates table.
package models

import (
	"regexp"
	"regexp/syntax"
	"strings"
	"time"

	kmipmodels "github.com/infisical/api/internal/domain/kms/kmip/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/validate"
)

var KeyUsages = []string{
	"digitalSignature", "keyEncipherment", "nonRepudiation", "dataEncipherment", "keyAgreement",
	"keyCertSign", "cRLSign", "encipherOnly", "decipherOnly",
}

var ExtendedKeyUsages = []string{
	"clientAuth", "serverAuth", "codeSigning", "emailProtection", "timeStamping", "ocspSigning",
	"smartCardLogon", "kdcAuth", "anyExtendedKeyUsage",
}

// DefaultKeyUsages applies when a create (or a v2 update) names none.
var DefaultKeyUsages = []string{"digitalSignature", "keyEncipherment"}

const (
	patternMaxLength   = 100
	patternMessage     = "Invalid pattern: only alphanumeric characters, spaces, *, ., @, -, and \\ are allowed."
	maxPatternRepeats  = 25
	nameMaxLength      = 64
	unsafePatternError = "Unsafe REGEX pattern"
)

var (
	slugPattern       = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)
	patternCharacters = validate.Characters(validate.UnicodeLettersAndDigits, validate.Spaces, validate.Asterisk, validate.At, validate.Hyphen, validate.Period, validate.Backslash)
)

type Template struct {
	id                     string
	caID                   string
	pkiCollectionID        *string
	name                   string
	commonName             string
	subjectAlternativeName string
	ttl                    string
	keyUsages              []string
	extendedKeyUsages      []string
	createdAt              time.Time
	updatedAt              time.Time
	projectID              string
	caName                 string
}

// Record is the stored form. ProjectID and CAName come from the template's CA.
type Record struct {
	ID                     string
	CAID                   string
	PkiCollectionID        *string
	Name                   string
	CommonName             string
	SubjectAlternativeName string
	TTL                    string
	KeyUsages              []string
	ExtendedKeyUsages      []string
	CreatedAt              time.Time
	UpdatedAt              time.Time
	ProjectID              string
	CAName                 string
}

type Draft struct {
	CAID                   string
	PkiCollectionID        *string
	Name                   string
	CommonName             string
	SubjectAlternativeName string
	TTL                    string
	KeyUsages              []string
	ExtendedKeyUsages      []string
}

// Changes leaves a field alone when it is nil; a non-nil empty slice clears the usages.
type Changes struct {
	CAID                   *string
	PkiCollectionID        *string
	Name                   *string
	CommonName             *string
	SubjectAlternativeName *string
	TTL                    *string
	KeyUsages              []string
	ExtendedKeyUsages      []string
}

func NewTemplate(d Draft) (*Template, error) {
	if err := d.validate(); err != nil {
		return nil, err
	}
	keyUsages := d.KeyUsages
	if keyUsages == nil {
		keyUsages = DefaultKeyUsages
	}
	extendedKeyUsages := d.ExtendedKeyUsages
	if extendedKeyUsages == nil {
		extendedKeyUsages = []string{}
	}
	return &Template{
		caID: d.CAID, pkiCollectionID: d.PkiCollectionID, name: strings.TrimSpace(d.Name), commonName: d.CommonName,
		subjectAlternativeName: d.SubjectAlternativeName, ttl: d.TTL, keyUsages: keyUsages, extendedKeyUsages: extendedKeyUsages,
	}, nil
}

func (d Draft) validate() error {
	var issues []errutil.Issue
	issues = append(issues, nameIssues(strings.TrimSpace(d.Name), "name")...)
	issues = append(issues, patternIssues(d.CommonName, "commonName")...)
	issues = append(issues, patternIssues(d.SubjectAlternativeName, "subjectAlternativeName")...)
	issues = append(issues, ttlIssues(d.TTL)...)
	issues = append(issues, enumIssues(d.KeyUsages, KeyUsages, "keyUsages")...)
	issues = append(issues, enumIssues(d.ExtendedKeyUsages, ExtendedKeyUsages, "extendedKeyUsages")...)
	return asError(issues)
}

// Validate checks the fields a change sets, in the order the TS body schema declares them.
func (c Changes) Validate() error {
	var issues []errutil.Issue
	if c.Name != nil {
		issues = append(issues, nameIssues(strings.TrimSpace(*c.Name), "name")...)
	}
	if c.CommonName != nil {
		issues = append(issues, patternIssues(*c.CommonName, "commonName")...)
	}
	if c.SubjectAlternativeName != nil {
		issues = append(issues, patternIssues(*c.SubjectAlternativeName, "subjectAlternativeName")...)
	}
	if c.TTL != nil {
		issues = append(issues, ttlIssues(*c.TTL)...)
	}
	issues = append(issues, enumIssues(c.KeyUsages, KeyUsages, "keyUsages")...)
	issues = append(issues, enumIssues(c.ExtendedKeyUsages, ExtendedKeyUsages, "extendedKeyUsages")...)
	return asError(issues)
}

func asError(issues []errutil.Issue) error {
	if len(issues) == 0 {
		return nil
	}
	return &errutil.ValidationError{Issues: issues}
}

// ValidateName is slugSchema() of the TS route, used for the template name in a path too.
func ValidateName(name, field string) error {
	return asError(nameIssues(strings.TrimSpace(name), field))
}

func nameIssues(name, field string) []errutil.Issue {
	switch {
	case len(name) < 1:
		return []errutil.Issue{errutil.Custom("Slug field must be at least 1 lowercase character", field)}
	case len(name) > nameMaxLength:
		return []errutil.Issue{errutil.Custom("Slug field must be at most 64 lowercase characters", field)}
	case !slugPattern.MatchString(name):
		return []errutil.Issue{errutil.Custom("Slug field can only contain lowercase letters, numbers, and hyphens", field)}
	}
	return nil
}

func patternIssues(value, field string) []errutil.Issue {
	var issues []errutil.Issue
	length := len([]rune(value))
	if length < 1 {
		issues = append(issues, errutil.Custom("String must contain at least 1 character(s)", field))
	}
	if length > patternMaxLength {
		issues = append(issues, errutil.Custom("String must contain at most 100 character(s)", field))
	}
	if len(issues) > 0 {
		return issues
	}
	if !patternCharacters(value) {
		issues = append(issues, errutil.Custom(patternMessage, field))
	}
	if !IsSafePattern(value) {
		issues = append(issues, errutil.Custom(unsafePatternError, field))
	}
	return issues
}

func ttlIssues(ttl string) []errutil.Issue {
	if d, err := kmipmodels.ParseTTL(ttl); err != nil || d <= 0 {
		return []errutil.Issue{errutil.Custom("TTL must be a positive number", "ttl")}
	}
	return nil
}

func enumIssues(values, options []string, field string) []errutil.Issue {
	var issues []errutil.Issue
	for i, v := range values {
		known := false
		for _, o := range options {
			if v == o {
				known = true
				break
			}
		}
		if !known {
			issues = append(issues, errutil.InvalidEnum(options, v, field, i))
		}
	}
	return issues
}

// IsSafePattern mirrors the safe-regex package: a pattern that fails to parse, nests a repetition
// inside another, or repeats more than 25 times is refused.
func IsSafePattern(pattern string) bool {
	re, err := syntax.Parse(pattern, syntax.Perl)
	if err != nil {
		return false
	}
	repeats := 0
	var walk func(node *syntax.Regexp, height int) bool
	walk = func(node *syntax.Regexp, height int) bool {
		switch node.Op {
		case syntax.OpStar, syntax.OpPlus, syntax.OpQuest, syntax.OpRepeat:
			repeats++
			height++
			if height > 1 || repeats > maxPatternRepeats {
				return false
			}
		}
		for _, sub := range node.Sub {
			if !walk(sub, height) {
				return false
			}
		}
		return true
	}
	return walk(re, 0)
}

func RestoreTemplate(r Record) *Template {
	return &Template{
		id: r.ID, caID: r.CAID, pkiCollectionID: r.PkiCollectionID, name: r.Name, commonName: r.CommonName,
		subjectAlternativeName: r.SubjectAlternativeName, ttl: r.TTL, keyUsages: r.KeyUsages,
		extendedKeyUsages: r.ExtendedKeyUsages, createdAt: r.CreatedAt, updatedAt: r.UpdatedAt,
		projectID: r.ProjectID, caName: r.CAName,
	}
}

// Edit applies a validated change set.
func (t *Template) Edit(c Changes) {
	if c.CAID != nil {
		t.caID = *c.CAID
	}
	if c.PkiCollectionID != nil {
		t.pkiCollectionID = c.PkiCollectionID
	}
	if c.Name != nil {
		t.name = strings.TrimSpace(*c.Name)
	}
	if c.CommonName != nil {
		t.commonName = *c.CommonName
	}
	if c.SubjectAlternativeName != nil {
		t.subjectAlternativeName = *c.SubjectAlternativeName
	}
	if c.TTL != nil {
		t.ttl = *c.TTL
	}
	if c.KeyUsages != nil {
		t.keyUsages = c.KeyUsages
	}
	if c.ExtendedKeyUsages != nil {
		t.extendedKeyUsages = c.ExtendedKeyUsages
	}
}

func (t *Template) Record() Record {
	return Record{
		ID: t.id, CAID: t.caID, PkiCollectionID: t.pkiCollectionID, Name: t.name, CommonName: t.commonName,
		SubjectAlternativeName: t.subjectAlternativeName, TTL: t.ttl, KeyUsages: t.keyUsages,
		ExtendedKeyUsages: t.extendedKeyUsages, CreatedAt: t.createdAt, UpdatedAt: t.updatedAt,
		ProjectID: t.projectID, CAName: t.caName,
	}
}

func (t *Template) ID() string        { return t.id }
func (t *Template) Name() string      { return t.name }
func (t *Template) ProjectID() string { return t.projectID }
