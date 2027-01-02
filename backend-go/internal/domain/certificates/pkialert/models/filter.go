package models

import "regexp"

type FilterField string

const (
	FieldProfileName FilterField = "profile_name"
	FieldCommonName  FilterField = "common_name"
	FieldSAN         FilterField = "san"
	FieldIncludeCAs  FilterField = "include_cas"
)

func (f FilterField) Valid() bool {
	switch f {
	case FieldProfileName, FieldCommonName, FieldSAN, FieldIncludeCAs:
		return true
	}
	return false
}

type FilterOperator string

const (
	OpEquals     FilterOperator = "equals"
	OpMatches    FilterOperator = "matches"
	OpContains   FilterOperator = "contains"
	OpStartsWith FilterOperator = "starts_with"
	OpEndsWith   FilterOperator = "ends_with"
)

func (o FilterOperator) Valid() bool {
	switch o {
	case OpEquals, OpMatches, OpContains, OpStartsWith, OpEndsWith:
		return true
	}
	return false
}

// FilterValue is a filter rule's value: a string, a list of strings, or a boolean. Exactly one is set.
type FilterValue struct {
	Str  *string
	List []string
	Bool *bool
}

func (v FilterValue) IsList() bool { return v.List != nil }

// Strings returns the value as a list: the list itself, or the single string.
func (v FilterValue) Strings() []string {
	if v.List != nil {
		return v.List
	}
	if v.Str != nil {
		return []string{*v.Str}
	}
	return nil
}

// FilterRule narrows the certificates an alert matches.
type FilterRule struct {
	Field    FilterField
	Operator FilterOperator
	Value    FilterValue
}

// IncludesCAs reports whether the rules ask for the project's internal CAs to be matched too.
func IncludesCAs(rules []FilterRule) bool {
	for _, r := range rules {
		if r.Field == FieldIncludeCAs && r.Value.Bool != nil && *r.Value.Bool {
			return true
		}
	}
	return false
}

// NeedsProfile reports whether any rule filters on the certificate profile.
func NeedsProfile(rules []FilterRule) bool {
	for _, r := range rules {
		if r.Field == FieldProfileName {
			return true
		}
	}
	return false
}

var likeSafeRe = regexp.MustCompile(`^[a-zA-Z0-9\s\-_.@*]+$`)

// LikeSafe reports whether s may be used in a LIKE pattern: alphanumerics, spaces, hyphens, underscores,
// dots, @ and *.
func LikeSafe(s string) bool { return likeSafeRe.MatchString(s) }

// CertificateOrigin says how a matched certificate entered the project.
type CertificateOrigin string

const (
	OriginUnknown CertificateOrigin = "unknown"
	OriginProfile CertificateOrigin = "profile"
	OriginImport  CertificateOrigin = "import"
	OriginCA      CertificateOrigin = "ca"
)
