package providers

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/infisical/api/internal/platform/errutil"
)

func sqlTestInputs() Inputs {
	return Inputs{
		"client": "postgres", "host": " DB.Example.com ", "port": float64(5432), "database": "app",
		"username": "admin", "password": randomString(alphaNumeric, 16),
		"creationStatement":   `CREATE USER "{{username}}" WITH PASSWORD '{{password}}' VALID UNTIL '{{expiration}}';`,
		"revocationStatement": `DROP USER "{{username}}";`,
	}
}

func TestSQLValidateInputsNormalizesAndDefaults(t *testing.T) {
	out, err := SQLDatabase{}.ValidateInputs(context.Background(), sqlTestInputs(), ValidateMeta{})
	if err != nil {
		t.Fatal(err)
	}
	if out["host"] != "db.example.com" || out["sslRejectUnauthorized"] != true {
		t.Fatalf("got %+v", out)
	}
	if _, ok := out["renewStatement"]; ok {
		t.Fatal("an absent renew statement should stay absent")
	}
}

func TestSQLValidateInputsRejections(t *testing.T) {
	cases := []struct {
		name    string
		edit    func(Inputs)
		message string
	}{
		{"disallowed creation expression", func(in Inputs) { in["creationStatement"] = "CREATE USER {{identity.name}}" }, "Template sanitization failed: SQL creation"},
		{"password in the revoke statement", func(in Inputs) { in["revocationStatement"] = "DROP USER {{password}}" }, "Template sanitization failed: SQL revoke"},
		{"password in the renew statement", func(in Inputs) { in["renewStatement"] = "ALTER USER {{password}}" }, "Template sanitization failed: SQL renew"},
		{"deferred client", func(in Inputs) { in["client"] = "vertica" }, "SQL client vertica is not supported in this version"},
		{"required over length", func(in Inputs) {
			in["passwordRequirements"] = map[string]any{"length": float64(2), "required": map[string]any{"lowercase": float64(2), "digits": float64(1)}}
		}, "Sum of required characters cannot exceed the total length"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			in := sqlTestInputs()
			tc.edit(in)
			_, err := SQLDatabase{}.ValidateInputs(context.Background(), in, ValidateMeta{})
			if err == nil || !strings.Contains(errText(err), tc.message) {
				t.Fatalf("want %q, got %v", tc.message, err)
			}
		})
	}
}

func errText(err error) string {
	var e *errutil.Error
	if errors.As(err, &e) {
		return e.Message
	}
	return err.Error()
}

func TestGeneratePasswordMeetsRequirements(t *testing.T) {
	req := passwordRequirements{Length: 40, Lowercase: 3, Uppercase: 2, Digits: 4, Symbols: 5, AllowedSymbols: "#"}
	for range 20 {
		pw, err := generatePassword(req)
		if err != nil {
			t.Fatal(err)
		}
		if len(pw) != 40 || strings.Count(pw, "#") < 5 || strings.IndexFunc(pw, func(r rune) bool { return r >= '0' && r <= '9' }) < 0 {
			t.Fatalf("password %q misses the requirements", pw)
		}
	}
}

func TestGeneratePasswordUsesOnlyRequiredClasses(t *testing.T) {
	pw, err := generatePassword(passwordRequirements{Length: 30, Digits: 1})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Trim(pw, "0123456789") != "" {
		t.Fatalf("password %q has characters outside the digits class", pw)
	}
}

func TestGenerateUsernameDefaultsAndTemplates(t *testing.T) {
	name, err := generateUsername(CreateRequest{}, usernameOptions{Uppercase: true})
	if err != nil || len(name) != 32 || strings.ToUpper(name) != name {
		t.Fatalf("got %q, %v", name, err)
	}

	req := CreateRequest{
		UsernameTemplate: "{{dynamicSecret.name}}-{{truncate identity.name 3}}-{{random 4}}",
		DynamicSecret:    DynamicSecretRef{Name: "my db"},
		Identity:         Identity{Name: "alice"},
	}
	name, err = generateUsername(req, usernameOptions{})
	if err != nil || !strings.HasPrefix(name, "my_db-ali-") || len(name) != len("my_db-ali-")+4 {
		t.Fatalf("got %q, %v", name, err)
	}

	req.UsernameTemplate = "user@{{randomUsername}}"
	if _, err := generateUsername(req, usernameOptions{}); err == nil ||
		errText(err) != "Generated username contains unsupported characters; only letters, digits, underscore and hyphen are allowed" {
		t.Fatalf("got %v", err)
	}
}
