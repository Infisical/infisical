package handler

import (
	"bytes"
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"github.com/infisical/api/internal/domain/platform/auditlogstream/models"
	"github.com/infisical/api/internal/platform/errutil"
)

type validatedCredentials interface {
	Validate() []models.CredentialIssue
}

// credentialsSchema is a provider's credentials body: the keys that must be present, and the model
// that checks and normalizes them.
type credentialsSchema struct {
	required []string
	empty    func() validatedCredentials
}

var (
	azureSchema = credentialsSchema{
		[]string{"tenantId", "clientId", "clientSecret", "dceUrl", "dcrId", "cltName"},
		func() validatedCredentials { return &models.AzureCredentials{} },
	}
	criblSchema     = credentialsSchema{[]string{"url", "token"}, func() validatedCredentials { return &models.CriblCredentials{} }}
	customSchema    = credentialsSchema{[]string{"url", "headers"}, func() validatedCredentials { return &models.CustomCredentials{} }}
	datadogSchema   = credentialsSchema{[]string{"url", "token"}, func() validatedCredentials { return &models.DatadogCredentials{} }}
	splunkSchema    = credentialsSchema{[]string{"hostname", "token"}, func() validatedCredentials { return &models.SplunkCredentials{} }}
	sumoLogicSchema = credentialsSchema{[]string{"url", "token"}, func() validatedCredentials { return &models.SumoLogicCredentials{} }}
)

func required(path ...any) errutil.Issue {
	return errutil.Issue{Code: "invalid_type", Message: "Required", Path: path}
}

// parse checks a provider's credentials and returns them normalized (trimmed, unknown keys
// dropped), as the TS Zod schema does.
func (s credentialsSchema) parse(raw json.RawMessage) (json.RawMessage, []errutil.Issue) {
	var keys map[string]json.RawMessage
	if len(raw) == 0 || json.Unmarshal(raw, &keys) != nil || keys == nil {
		return nil, []errutil.Issue{required("credentials")}
	}
	var issues []errutil.Issue
	var missing []string
	for _, key := range s.required {
		if value, ok := keys[key]; !ok || string(value) == "null" {
			missing = append(missing, key)
			issues = append(issues, required("credentials", key))
		}
	}
	credentials := s.empty()
	if err := json.Unmarshal(raw, credentials); err != nil {
		return nil, append(issues, errutil.Issue{Code: "invalid_type", Message: "Invalid credentials: " + err.Error(), Path: []any{"credentials"}})
	}
	for _, issue := range credentials.Validate() {
		if field, ok := issue.Field[0].(string); ok && slices.Contains(missing, field) {
			continue
		}
		issues = append(issues, errutil.Issue{Code: issue.Code, Message: issue.Message, Path: append([]any{"credentials"}, issue.Field...)})
	}
	if len(issues) > 0 {
		return nil, issues
	}
	normalized, err := json.Marshal(credentials)
	if err != nil {
		return nil, []errutil.Issue{{Code: "custom", Message: "Invalid credentials", Path: []any{"credentials"}}}
	}
	return normalized, nil
}

// parseFilters reads the filters body key. Absent is (nil, nil): a create streams everything and an
// update keeps the stored filters. JSON null is empty Filters, which clears them.
func parseFilters(raw json.RawMessage) (*models.Filters, []errutil.Issue) {
	if len(raw) == 0 {
		return nil, nil
	}
	if string(raw) == "null" {
		return &models.Filters{}, nil
	}
	var keys map[string]json.RawMessage
	if err := json.Unmarshal(raw, &keys); err != nil || keys == nil {
		return nil, []errutil.Issue{{Code: "invalid_type", Message: "Expected object, received " + jsonKind(raw), Path: []any{"filters"}}}
	}
	var issues []errutil.Issue
	// Built key by key so the stored JSON keeps what was sent: a missing key, null and {} differ.
	stored := bytes.NewBufferString("{")
	write := func(key string, value []byte) {
		if stored.Len() > 1 {
			stored.WriteByte(',')
		}
		fmt.Fprintf(stored, "%q:%s", key, value)
	}

	if rawProducts, ok := keys["products"]; ok {
		var products []string
		if err := json.Unmarshal(rawProducts, &products); err != nil || products == nil {
			issues = append(issues, errutil.Issue{Code: "invalid_type", Message: "Expected array, received " + jsonKind(rawProducts), Path: []any{"filters", "products"}})
		}
		for i, product := range products {
			if !slices.Contains(models.Products, models.Product(product)) {
				expected := make([]string, 0, len(models.Products))
				for _, known := range models.Products {
					expected = append(expected, "'"+string(known)+"'")
				}
				issues = append(issues, errutil.Issue{
					Code:    "invalid_enum_value",
					Message: "Invalid enum value. Expected " + strings.Join(expected, " | ") + ", received '" + product + "'",
					Path:    []any{"filters", "products", i},
				})
			}
		}
		encoded, _ := json.Marshal(products) //nolint:errcheck // a slice of strings always encodes
		write("products", encoded)
	}

	if rawActivity, ok := keys["pamSessionActivity"]; ok {
		if string(rawActivity) == "null" {
			write("pamSessionActivity", rawActivity)
		} else {
			var activity struct {
				IncludeOutput *bool `json:"includeOutput"`
			}
			switch err := json.Unmarshal(rawActivity, &activity); {
			case err != nil:
				issues = append(issues, errutil.Issue{Code: "invalid_type", Message: "Expected object, received " + jsonKind(rawActivity), Path: []any{"filters", "pamSessionActivity"}})
			case activity.IncludeOutput == nil:
				issues = append(issues, required("filters", "pamSessionActivity", "includeOutput"))
			default:
				encoded, _ := json.Marshal(models.SessionActivityOption{IncludeOutput: *activity.IncludeOutput}) //nolint:errcheck // a struct of one bool always encodes
				write("pamSessionActivity", encoded)
			}
		}
	}
	if len(issues) > 0 {
		return nil, issues
	}
	stored.WriteByte('}')
	filters, err := models.RestoreFilters(stored.Bytes())
	if err != nil {
		return nil, []errutil.Issue{{Code: "custom", Message: "Invalid filters", Path: []any{"filters"}}}
	}
	return &filters, nil
}

// jsonKind names a JSON value's type the way Zod does.
func jsonKind(raw json.RawMessage) string {
	switch trimmed := bytes.TrimSpace(raw); {
	case len(trimmed) == 0:
		return "undefined"
	case trimmed[0] == '{':
		return "object"
	case trimmed[0] == '[':
		return "array"
	case trimmed[0] == '"':
		return "string"
	case trimmed[0] == 't' || trimmed[0] == 'f':
		return "boolean"
	case trimmed[0] == 'n':
		return "null"
	}
	return "number"
}

func parseBody(schema credentialsSchema, rawCredentials, rawFilters json.RawMessage) (json.RawMessage, *models.Filters, error) {
	credentials, issues := schema.parse(rawCredentials)
	filters, filterIssues := parseFilters(rawFilters)
	if issues = append(issues, filterIssues...); len(issues) > 0 {
		return nil, nil, &errutil.ValidationError{Issues: issues}
	}
	return credentials, filters, nil
}
