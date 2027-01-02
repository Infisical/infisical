package store

import (
	"encoding/json"

	"github.com/infisical/api/internal/domain/certificates/certificatepolicy/models"
)

// The JSON columns hold the rules exactly as the API accepts and returns them. List fields are pointers so an
// empty list is kept as [] while an absent one is left out.

type valueRuleJSON struct {
	Allowed  *[]string `json:"allowed,omitempty"`
	Required *[]string `json:"required,omitempty"`
	Denied   *[]string `json:"denied,omitempty"`
}

type subjectRuleJSON struct {
	Type string `json:"type"`
	valueRuleJSON
}

type sanRuleJSON struct {
	Type string `json:"type"`
	valueRuleJSON
}

type algorithmsJSON struct {
	Signature    *[]string `json:"signature,omitempty"`
	KeyAlgorithm *[]string `json:"keyAlgorithm,omitempty"`
}

type validityJSON struct {
	Max *string `json:"max,omitempty"`
}

type basicConstraintsJSON struct {
	IsCA          *string `json:"isCA,omitempty"`
	MaxPathLength *int    `json:"maxPathLength,omitempty"`
}

type customExtensionJSON struct {
	OID      string  `json:"oid"`
	Label    *string `json:"label,omitempty"`
	Critical *string `json:"critical,omitempty"`
	valueRuleJSON
}

type profileDefaultsJSON struct {
	CustomExtensions []json.RawMessage `json:"customExtensions"`
	SubjectAltNames  []struct {
		Type  string `json:"type"`
		Value string `json:"value"`
	} `json:"subjectAltNames"`
}

func listPtr(values []string) *[]string {
	if values == nil {
		return nil
	}
	return &values
}

func listVal(values *[]string) []string {
	if values == nil {
		return nil
	}
	if *values == nil {
		return []string{}
	}
	return *values
}

func toValueRuleJSON(r models.ValueRule) valueRuleJSON {
	return valueRuleJSON{Allowed: listPtr(r.Allowed), Required: listPtr(r.Required), Denied: listPtr(r.Denied)}
}

func (r valueRuleJSON) model() models.ValueRule {
	return models.ValueRule{Allowed: listVal(r.Allowed), Required: listVal(r.Required), Denied: listVal(r.Denied)}
}

// marshal returns nil for a nil value so the column is stored as NULL.
func marshal(value any, isNil bool) ([]byte, error) {
	if isNil {
		return nil, nil
	}
	return json.Marshal(value)
}

type jsonColumns struct {
	Subject, SANs, KeyUsages, ExtendedKeyUsages, Algorithms, Validity, BasicConstraints, CustomExtensions []byte
}

func encodeRules(r models.Rules) (jsonColumns, error) {
	var c jsonColumns
	var err error
	subject := make([]subjectRuleJSON, len(r.Subject))
	for i, s := range r.Subject {
		subject[i] = subjectRuleJSON{Type: string(s.Type), valueRuleJSON: toValueRuleJSON(s.ValueRule)}
	}
	sans := make([]sanRuleJSON, len(r.SANs))
	for i, s := range r.SANs {
		sans[i] = sanRuleJSON{Type: string(s.Type), valueRuleJSON: toValueRuleJSON(s.ValueRule)}
	}
	extensions := make([]customExtensionJSON, len(r.CustomExtensions))
	for i, e := range r.CustomExtensions {
		extensions[i] = customExtensionJSON{OID: e.OID, Label: e.Label, valueRuleJSON: toValueRuleJSON(e.ValueRule)}
		if e.Critical != nil {
			critical := string(*e.Critical)
			extensions[i].Critical = &critical
		}
	}
	steps := []struct {
		dst   *[]byte
		value any
		isNil bool
	}{
		{&c.Subject, subject, r.Subject == nil},
		{&c.SANs, sans, r.SANs == nil},
		{&c.CustomExtensions, extensions, r.CustomExtensions == nil},
	}
	if r.KeyUsages != nil {
		steps = append(steps, struct {
			dst   *[]byte
			value any
			isNil bool
		}{&c.KeyUsages, toValueRuleJSON(*r.KeyUsages), false})
	}
	if r.ExtendedKeyUsages != nil {
		steps = append(steps, struct {
			dst   *[]byte
			value any
			isNil bool
		}{&c.ExtendedKeyUsages, toValueRuleJSON(*r.ExtendedKeyUsages), false})
	}
	for _, s := range steps {
		if *s.dst, err = marshal(s.value, s.isNil); err != nil {
			return c, err
		}
	}
	if r.Algorithms != nil {
		if c.Algorithms, err = json.Marshal(algorithmsJSON{Signature: listPtr(r.Algorithms.Signature), KeyAlgorithm: listPtr(r.Algorithms.KeyAlgorithm)}); err != nil {
			return c, err
		}
	}
	if r.Validity != nil {
		if c.Validity, err = json.Marshal(validityJSON{Max: r.Validity.Max}); err != nil {
			return c, err
		}
	}
	if r.BasicConstraints != nil {
		b := basicConstraintsJSON{MaxPathLength: r.BasicConstraints.MaxPathLength}
		if r.BasicConstraints.IsCA != nil {
			state := string(*r.BasicConstraints.IsCA)
			b.IsCA = &state
		}
		if c.BasicConstraints, err = json.Marshal(b); err != nil {
			return c, err
		}
	}
	return c, nil
}

func decodeRules(c jsonColumns, allowWildcard bool) (models.Rules, error) {
	r := models.Rules{AllowWildcardCertificates: allowWildcard}
	if c.Subject != nil {
		var subject []subjectRuleJSON
		if err := json.Unmarshal(c.Subject, &subject); err != nil {
			return r, err
		}
		r.Subject = make([]models.SubjectRule, len(subject))
		for i, s := range subject {
			r.Subject[i] = models.SubjectRule{Type: models.SubjectAttributeType(s.Type), ValueRule: s.model()}
		}
	}
	if c.SANs != nil {
		var sans []sanRuleJSON
		if err := json.Unmarshal(c.SANs, &sans); err != nil {
			return r, err
		}
		r.SANs = make([]models.SANRule, len(sans))
		for i, s := range sans {
			r.SANs[i] = models.SANRule{Type: models.SANType(s.Type), ValueRule: s.model()}
		}
	}
	for _, usage := range []struct {
		raw []byte
		dst **models.ValueRule
	}{{c.KeyUsages, &r.KeyUsages}, {c.ExtendedKeyUsages, &r.ExtendedKeyUsages}} {
		if usage.raw == nil {
			continue
		}
		var v valueRuleJSON
		if err := json.Unmarshal(usage.raw, &v); err != nil {
			return r, err
		}
		rule := v.model()
		*usage.dst = &rule
	}
	if c.Algorithms != nil {
		var a algorithmsJSON
		if err := json.Unmarshal(c.Algorithms, &a); err != nil {
			return r, err
		}
		r.Algorithms = &models.Algorithms{Signature: listVal(a.Signature), KeyAlgorithm: listVal(a.KeyAlgorithm)}
	}
	if c.Validity != nil {
		var v validityJSON
		if err := json.Unmarshal(c.Validity, &v); err != nil {
			return r, err
		}
		r.Validity = &models.Validity{Max: v.Max}
	}
	if c.BasicConstraints != nil {
		var b basicConstraintsJSON
		if err := json.Unmarshal(c.BasicConstraints, &b); err != nil {
			return r, err
		}
		r.BasicConstraints = &models.BasicConstraints{MaxPathLength: b.MaxPathLength}
		if b.IsCA != nil {
			state := models.PolicyState(*b.IsCA)
			r.BasicConstraints.IsCA = &state
		}
	}
	if c.CustomExtensions != nil {
		var extensions []customExtensionJSON
		if err := json.Unmarshal(c.CustomExtensions, &extensions); err != nil {
			return r, err
		}
		r.CustomExtensions = make([]models.CustomExtensionRule, len(extensions))
		for i, e := range extensions {
			r.CustomExtensions[i] = models.CustomExtensionRule{OID: e.OID, Label: e.Label, ValueRule: e.model()}
			if e.Critical != nil {
				critical := models.Criticality(*e.Critical)
				r.CustomExtensions[i].Critical = &critical
			}
		}
	}
	return r, nil
}
