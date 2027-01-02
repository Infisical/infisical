package service

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/infisical/api/internal/domain/certificates/acme/models"
)

// zodIssue reproduces the issue objects Zod puts in its error message, which the TS backend sends
// as "Invalid JWS payload: <issues>". Field order follows Zod's.
type zodIssue struct {
	Validation string   `json:"validation,omitempty"`
	Code       string   `json:"code"`
	Expected   string   `json:"expected,omitempty"`
	Received   string   `json:"received,omitempty"`
	Keys       []string `json:"keys,omitempty"`
	Message    string   `json:"message"`
	Path       []string `json:"path"`
}

func invalidPayload(issues ...zodIssue) *models.Problem {
	out, _ := json.MarshalIndent(issues, "", "  ")
	return models.Malformed("Invalid JWS payload: %s", out)
}

func requiredIssue(path ...string) zodIssue {
	return zodIssue{Code: "invalid_type", Expected: "string", Received: "undefined", Message: "Required", Path: path}
}

func invalidIssue(message string, path ...string) zodIssue {
	return zodIssue{Code: "custom", Message: message, Path: path}
}

// decodePayload parses a JSON payload the way JSON.parse then a Zod schema would: unparseable JSON
// is "Failed to verify JWS payload", a shape mismatch names the offending field.
func decodePayload(payload []byte, v any, strict bool) error {
	if !json.Valid(payload) {
		return errFailedToVerify
	}
	dec := json.NewDecoder(strings.NewReader(string(payload)))
	if strict {
		dec.DisallowUnknownFields()
	}
	if err := dec.Decode(v); err != nil {
		var typeErr *json.UnmarshalTypeError
		if ok := asTypeError(err, &typeErr); ok {
			return invalidPayload(zodIssue{Code: "invalid_type", Expected: typeErr.Type.Kind().String(), Received: typeErr.Value,
				Message: fmt.Sprintf("Expected %s, received %s", typeErr.Type.Kind(), typeErr.Value), Path: strings.Split(typeErr.Field, ".")})
		}
		if strings.HasPrefix(err.Error(), "json: unknown field ") {
			key := strings.Trim(strings.TrimPrefix(err.Error(), "json: unknown field "), `"`)
			return invalidPayload(zodIssue{Code: "unrecognized_keys", Keys: []string{key}, Message: fmt.Sprintf("Unrecognized key(s) in object: '%s'", key), Path: []string{}})
		}
		return invalidPayload(invalidIssue(err.Error()))
	}
	return nil
}

func asTypeError(err error, target **json.UnmarshalTypeError) bool {
	t, ok := err.(*json.UnmarshalTypeError)
	if ok {
		*target = t
	}
	return ok
}

type createAccountPayload struct {
	Contact                []string      `json:"contact"`
	TermsOfServiceAgreed   *bool         `json:"termsOfServiceAgreed"`
	OnlyReturnExisting     bool          `json:"onlyReturnExisting"`
	ExternalAccountBinding *FlattenedJWS `json:"externalAccountBinding"`
}

func (p createAccountPayload) validate() error {
	if len(p.Contact) > 10 {
		return invalidPayload(zodIssue{Code: "too_big", Message: "Array must contain at most 10 element(s)", Path: []string{"contact"}})
	}
	for i, c := range p.Contact {
		if len(c) > 320 {
			return invalidPayload(zodIssue{Code: "too_big", Message: "String must contain at most 320 character(s)", Path: []string{"contact", fmt.Sprint(i)}})
		}
	}
	return nil
}

type orderIdentifier struct {
	Type  *string `json:"type"`
	Value *string `json:"value"`
}

type createOrderPayload struct {
	Identifiers []orderIdentifier `json:"identifiers"`
	NotBefore   *string           `json:"notBefore"`
	NotAfter    *string           `json:"notAfter"`
}

func (p createOrderPayload) validate() error {
	if p.Identifiers == nil {
		return invalidPayload(zodIssue{Code: "invalid_type", Expected: "array", Received: "undefined", Message: "Required", Path: []string{"identifiers"}})
	}
	if len(p.Identifiers) > 100 {
		return invalidPayload(zodIssue{Code: "too_big", Message: "Array must contain at most 100 element(s)", Path: []string{"identifiers"}})
	}
	for i, id := range p.Identifiers {
		idx := fmt.Sprint(i)
		switch {
		case id.Type == nil:
			return invalidPayload(requiredIssue("identifiers", idx, "type"))
		case id.Value == nil:
			return invalidPayload(requiredIssue("identifiers", idx, "value"))
		case len(*id.Type) > 32:
			return invalidPayload(zodIssue{Code: "too_big", Message: "String must contain at most 32 character(s)", Path: []string{"identifiers", idx, "type"}})
		case len(*id.Value) > 253:
			return invalidPayload(zodIssue{Code: "too_big", Message: "String must contain at most 253 character(s)", Path: []string{"identifiers", idx, "value"}})
		}
	}
	return nil
}

func (p createOrderPayload) identifiers() []models.Identifier {
	out := make([]models.Identifier, 0, len(p.Identifiers))
	for _, id := range p.Identifiers {
		out = append(out, models.Identifier{Type: models.IdentifierType(*id.Type), Value: *id.Value})
	}
	return out
}

type deactivateAccountPayload struct {
	Status *string `json:"status"`
}

func (p deactivateAccountPayload) validate() error {
	if p.Status == nil || *p.Status != "deactivated" {
		return invalidPayload(zodIssue{Code: "invalid_literal", Expected: "deactivated", Message: `Invalid literal value, expected "deactivated"`, Path: []string{"status"}})
	}
	return nil
}

type finalizeOrderPayload struct {
	CSR *string `json:"csr"`
}

func (p finalizeOrderPayload) validate() error {
	if p.CSR == nil {
		return invalidPayload(requiredIssue("csr"))
	}
	return nil
}
