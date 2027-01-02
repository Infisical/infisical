package models

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

var (
	distinguishedName = regexp.MustCompile(`^(?:(?:[a-zA-Z0-9]+=[^,+="<>#;\\]+)(?:(?:\+[a-zA-Z0-9]+=[^,+="<>#;\\]+)*)(?:,(?:[a-zA-Z0-9]+=[^,+="<>#;\\]+)(?:(?:\+[a-zA-Z0-9]+=[^,+="<>#;\\]+)*))*)?$`)
	userPrincipalName = regexp.MustCompile(`^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9._-]+\.[a-zA-Z]{2,}$`)
	// The email check Zod's .email() runs.
	email               = regexp.MustCompile(`(?i)^[A-Z0-9_'+\-.]*[A-Z0-9_+-]@([A-Z0-9][A-Z0-9\-]*\.)+[A-Z]{2,}$`)
	localAccountName    = regexp.MustCompile(`^[a-zA-Z0-9_-]+$`)
	allowedSymbolsCheck = regexp.MustCompile(`[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>/?~]`)
	templateExpression  = regexp.MustCompile(`{{\s*([^}]*?)\s*}}`)
)

const gcpServiceAccountEmailMaxLength = 254

// NormalizeParameters checks a rotation's parameters against its type's schema and returns them
// with strings trimmed, as the TS Zod schemas do. Types this version does not rotate pass through.
func (t Type) NormalizeParameters(raw json.RawMessage) (json.RawMessage, error) {
	p, err := newParamReader(raw)
	if err != nil {
		return nil, err
	}
	switch t {
	case TypePostgresCredentials, TypeMySQLCredentials, TypeMsSQLCredentials, TypeOracleDBCredentials:
		p.requiredString("username1", "Username1 Required")
		p.requiredString("username2", "Username2 Required")
		p.rotationStatement()
		p.passwordRequirements()
	case TypeMongoDBCredentials:
		p.requiredString("username1", "Username1 Required")
		p.requiredString("username2", "Username2 Required")
		p.passwordRequirements()
	case TypeRedisCredentials:
		p.passwordRequirements()
		p.requiredString("permissionScope", "Permission scope is required")
	case TypeAwsIamUserSecret:
		p.requiredString("userName", "Client Name Required")
		p.optionalString("region")
	case TypeAzureClientSecret:
		p.requiredString("objectId", "Object ID Required")
		p.requiredString("clientId", "Client ID Required")
		p.optionalString("appName")
	case TypeGcpServiceAccountKey:
		if v, ok := p.requiredString("serviceAccountEmail", "Service account email required"); ok {
			if len(v) > gcpServiceAccountEmailMaxLength {
				p.fail(fmt.Sprintf("Service account email must be %d characters or fewer", gcpServiceAccountEmailMaxLength), "serviceAccountEmail")
			} else if !email.MatchString(v) {
				p.fail("Service account email must be a valid email address", "serviceAccountEmail")
			}
		}
	case TypeLdapPassword:
		if v, ok := p.requiredString("dn", "DN/UPN required"); ok && !distinguishedName.MatchString(v) && !userPrincipalName.MatchString(v) {
			p.fail("Invalid DN/UPN format", "dn")
		}
		p.passwordRequirements()
		p.enum("rotationMethod", "connection-principal", "target-principal")
	case TypeUnixLinuxLocalAccount:
		if v, ok := p.requiredString("username", "Username required"); ok && !localAccountName.MatchString(v) {
			p.fail("Name can only contain alphanumeric characters, dashes, underscores, and spaces", "username")
		}
		p.passwordRequirements()
		p.enum("rotationMethod", "login-as-target", "login-as-root")
		p.optionalBool("useSudo")
	default:
		return raw, nil
	}
	if p.err != nil {
		return nil, p.err
	}
	return json.Marshal(p.fields)
}

// paramReader checks fields one by one and keeps the first failure, with the Zod issue path.
type paramReader struct {
	fields map[string]any
	err    error
}

func newParamReader(raw json.RawMessage) (*paramReader, error) {
	var fields map[string]any
	if err := json.Unmarshal(raw, &fields); err != nil || fields == nil {
		return nil, errutil.Invalid("Expected object, received "+zodType(raw), "parameters")
	}
	return &paramReader{fields: fields}, nil
}

func (p *paramReader) fail(message string, path ...string) {
	if p.err == nil {
		full := []any{"parameters"}
		for _, segment := range path {
			full = append(full, segment)
		}
		p.err = errutil.Invalid(message, full...)
	}
}

func (p *paramReader) requiredString(field, emptyMessage string) (string, bool) {
	v, present := p.fields[field]
	if !present || v == nil {
		p.fail("Required", field)
		return "", false
	}
	s, ok := v.(string)
	if !ok {
		p.fail("Expected string, received "+jsonType(v), field)
		return "", false
	}
	s = strings.TrimSpace(s)
	p.fields[field] = s
	if s == "" {
		p.fail(emptyMessage, field)
		return "", false
	}
	return s, true
}

func (p *paramReader) optionalString(field string) {
	v, present := p.fields[field]
	if !present || v == nil {
		delete(p.fields, field)
		return
	}
	s, ok := v.(string)
	if !ok {
		p.fail("Expected string, received "+jsonType(v), field)
		return
	}
	p.fields[field] = strings.TrimSpace(s)
}

func (p *paramReader) optionalBool(field string) {
	if v, present := p.fields[field]; present && v != nil {
		if _, ok := v.(bool); !ok {
			p.fail("Expected boolean, received "+jsonType(v), field)
		}
	}
}

func (p *paramReader) enum(field string, values ...string) {
	v, present := p.fields[field]
	if !present || v == nil {
		delete(p.fields, field)
		return
	}
	s, _ := v.(string)
	for _, allowed := range values {
		if s == allowed {
			return
		}
	}
	quoted := make([]string, len(values))
	for i, allowed := range values {
		quoted[i] = "'" + allowed + "'"
	}
	received := jsonType(v)
	if _, ok := v.(string); ok {
		received = "'" + s + "'"
	}
	p.fail(fmt.Sprintf("Invalid enum value. Expected %s, received %s", strings.Join(quoted, " | "), received), field)
}

// rotationStatement checks the optional SQL statement may only use the username, password and
// database expressions, and uses the first two.
func (p *paramReader) rotationStatement() {
	v, present := p.fields["rotationStatement"]
	if !present || v == nil {
		delete(p.fields, "rotationStatement")
		return
	}
	s, ok := v.(string)
	if !ok {
		p.fail("Expected string, received "+jsonType(v), "rotationStatement")
		return
	}
	s = strings.TrimSpace(s)
	p.fields["rotationStatement"] = s
	if s == "" {
		p.fail("Rotation Statement Required", "rotationStatement")
		return
	}
	for _, m := range templateExpression.FindAllStringSubmatch(s, -1) {
		if m[1] != "username" && m[1] != "password" && m[1] != "database" {
			p.fail("Invalid expression detected in rotation statement", "rotationStatement")
			return
		}
	}
	if !strings.Contains(s, "{{username}}") || !strings.Contains(s, "{{password}}") {
		p.fail("Rotation statement must have username and password template expression", "rotationStatement")
	}
}

func (p *paramReader) passwordRequirements() {
	v, present := p.fields["passwordRequirements"]
	if !present || v == nil {
		delete(p.fields, "passwordRequirements")
		return
	}
	req, ok := v.(map[string]any)
	if !ok {
		p.fail("Expected object, received "+jsonType(v), "passwordRequirements")
		return
	}
	number := func(m map[string]any, key string, path ...string) (float64, bool) {
		n, present := m[key]
		if !present || n == nil {
			p.fail("Required", path...)
			return 0, false
		}
		f, ok := n.(float64)
		if !ok {
			p.fail("Expected number, received "+jsonType(n), path...)
		}
		return f, ok
	}
	length, lengthOK := number(req, "length", "passwordRequirements", "length")
	if lengthOK && length < 1 {
		p.fail("Password length must be a positive number", "passwordRequirements", "length")
	} else if lengthOK && length > 250 {
		p.fail("Password length must be less than 250", "passwordRequirements", "length")
	}
	required, ok := req["required"].(map[string]any)
	if !ok {
		if req["required"] == nil {
			p.fail("Required", "passwordRequirements", "required")
		} else {
			p.fail("Expected object, received "+jsonType(req["required"]), "passwordRequirements", "required")
		}
		return
	}
	var total float64
	anyRequired := false
	for _, class := range []struct{ key, label string }{
		{"digits", "Digit"}, {"lowercase", "Lowercase"}, {"uppercase", "Uppercase"}, {"symbols", "Symbol"},
	} {
		n, ok := number(required, class.key, "passwordRequirements", "required", class.key)
		if ok && n < 0 {
			p.fail(class.label+" count must be non-negative", "passwordRequirements", "required", class.key)
		}
		total += n
		anyRequired = anyRequired || n > 0
	}
	if symbols, present := req["allowedSymbols"]; present && symbols != nil {
		s, ok := symbols.(string)
		if !ok {
			p.fail("Expected string, received "+jsonType(symbols), "passwordRequirements", "allowedSymbols")
		} else if !allowedSymbolsCheck.MatchString(s) {
			p.fail("Invalid symbols", "passwordRequirements", "allowedSymbols")
		}
	}
	if p.err != nil {
		return
	}
	if !anyRequired {
		p.fail("At least one character type must be required", "passwordRequirements")
	} else if total > length {
		p.fail("Sum of required characters cannot exceed the total length", "passwordRequirements")
	}
}

func jsonType(v any) string {
	switch v.(type) {
	case string:
		return "string"
	case float64:
		return "number"
	case bool:
		return "boolean"
	case []any:
		return "array"
	case nil:
		return "null"
	}
	return "object"
}

func zodType(raw json.RawMessage) string {
	var v any
	if err := json.Unmarshal(raw, &v); err != nil {
		return "undefined"
	}
	return jsonType(v)
}
