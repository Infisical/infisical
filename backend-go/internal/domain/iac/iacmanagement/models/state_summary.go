package models

import (
	"encoding/json"
	"regexp"
)

const (
	StateSummaryMaxResources   = 10_000
	StateSummaryMaxOutputs     = 500
	StateSummaryMaxOutputChars = 8 * 1024
	// Names, addresses and ids are cut or hidden past this, and resources stop being listed once their text passes
	// the budget, so a crafted state cannot make the summary, and every read of it, approach the state's own size.
	StateSummaryMaxFieldChars      = 1024
	StateSummaryResourceBudgetChar = 4 * 1024 * 1024
	// SensitiveOutputPlaceholder replaces every sensitive value shown.
	SensitiveOutputPlaceholder = "(sensitive)"
)

// StateResource is one resource instance as the State page lists it. Attributes holds at most the id.
type StateResource struct {
	Address    string            `json:"address"`
	Type       string            `json:"type"`
	Name       string            `json:"name"`
	Provider   string            `json:"provider"`
	Module     string            `json:"module"`
	Attributes map[string]string `json:"attributes"`
}

// StateOutput is one root output as the State page lists it.
type StateOutput struct {
	Name      string `json:"name"`
	Type      string `json:"type"`
	Value     string `json:"value"`
	Sensitive bool   `json:"sensitive"`
}

var (
	primitiveTypeKind  = regexp.MustCompile(`^[a-z]+$`)
	compositeTypeKind  = regexp.MustCompile(`^\[\s*"([a-z]+)"`)
)

// SensitiveOutputTypeKind keeps only a sensitive output's type's kind: an object type's attribute names are the
// output's keys, which can be the secret itself, and the engine writes the type out whether or not the output is
// sensitive.
func SensitiveOutputTypeKind(typ string) string {
	if primitiveTypeKind.MatchString(typ) {
		return typ
	}
	if m := compositeTypeKind.FindStringSubmatch(typ); m != nil {
		return m[1]
	}
	return "dynamic"
}

// StateSummary is what the State page shows of one state version, built once when the state is written and stored
// beside it, so a read never parses the state itself. It never holds a sensitive output's value or any attribute
// but the id. Sensitive variable values are masked when it is built and again on every read.
type StateSummary struct {
	Resources []StateResource `json:"resources"`
	Outputs   []StateOutput   `json:"outputs"`
}

// NewStateSummary bounds the lists to the summary's limits.
func NewStateSummary(resources []StateResource, outputs []StateOutput) *StateSummary {
	if len(resources) > StateSummaryMaxResources {
		resources = resources[:StateSummaryMaxResources]
	}
	if len(outputs) > StateSummaryMaxOutputs {
		outputs = outputs[:StateSummaryMaxOutputs]
	}
	if resources == nil {
		resources = []StateResource{}
	}
	if outputs == nil {
		outputs = []StateOutput{}
	}
	return &StateSummary{Resources: resources, Outputs: outputs}
}

// ParseStateSummary reads a stored summary.
func ParseStateSummary(raw []byte) (*StateSummary, error) {
	var s StateSummary
	if err := json.Unmarshal(raw, &s); err != nil {
		return nil, err
	}
	return NewStateSummary(s.Resources, s.Outputs), nil
}

// Serialize encodes the summary for storage.
func (s *StateSummary) Serialize() []byte {
	resources := make([]any, len(s.Resources))
	for i, r := range s.Resources {
		attributes := NewJSONObject()
		if id, ok := r.Attributes["id"]; ok {
			attributes.Set("id", id)
		}
		o := NewJSONObject()
		o.Set("address", r.Address)
		o.Set("type", r.Type)
		o.Set("name", r.Name)
		o.Set("provider", r.Provider)
		o.Set("module", r.Module)
		o.Set("attributes", attributes)
		resources[i] = o
	}
	outputs := make([]any, len(s.Outputs))
	for i, out := range s.Outputs {
		o := NewJSONObject()
		o.Set("name", out.Name)
		o.Set("type", out.Type)
		o.Set("value", out.Value)
		o.Set("sensitive", out.Sensitive)
		outputs[i] = o
	}
	doc := NewJSONObject()
	doc.Set("resources", resources)
	doc.Set("outputs", outputs)
	return StringifyJSON(doc)
}

// ListResources masks secrets, the project's sensitive variable values, again on read: a value injected from a
// sensitive variable reaches an id, a for_each key in an address, or an output the engine never marked sensitive in
// clear text, and masking on read also hides a value whose variable was marked sensitive after the state was written.
func (s *StateSummary) ListResources(secrets []string) []StateResource {
	mask := NewEscapedTextMasker(secrets, SensitiveOutputPlaceholder)
	out := make([]StateResource, len(s.Resources))
	for i, r := range s.Resources {
		attributes := make(map[string]string, len(r.Attributes))
		for k, v := range r.Attributes {
			attributes[k] = mask(v)
		}
		r.Address, r.Module, r.Attributes = mask(r.Address), mask(r.Module), attributes
		out[i] = r
	}
	return out
}

// ListOutputs masks the outputs the same way.
func (s *StateSummary) ListOutputs(secrets []string) []StateOutput {
	mask := NewEscapedTextMasker(secrets, SensitiveOutputPlaceholder)
	out := make([]StateOutput, len(s.Outputs))
	for i, o := range s.Outputs {
		if o.Sensitive {
			o.Type = SensitiveOutputTypeKind(o.Type)
		} else {
			o.Type, o.Value = mask(o.Type), mask(o.Value)
		}
		out[i] = o
	}
	return out
}
