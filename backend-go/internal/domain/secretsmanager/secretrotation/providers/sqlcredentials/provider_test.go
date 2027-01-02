package sqlcredentials_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"unicode"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/providers/sqlcredentials"
)

type fakeRunner struct {
	failWith error
	logins   []*sqlcredentials.Credential
}

func (f *fakeRunner) Server() sqlcredentials.Server {
	return sqlcredentials.Server{Host: "db.example.com", Username: "admin", Database: "app"}
}

func (f *fakeRunner) Run(_ context.Context, login *sqlcredentials.Credential, _ func(context.Context, *sql.Tx) error) error {
	f.logins = append(f.logins, login)
	return f.failWith
}

func (f *fakeRunner) AlterLogin(username, password string) string {
	return "ALTER USER " + username + " WITH PASSWORD '" + password + "';"
}

func (f *fakeRunner) RoleUsername(username string) string { return username }
func (f *fakeRunner) PingStatement() string               { return "Select 1" }

func TestNew_RefusesTheConnectionUser(t *testing.T) {
	_, err := sqlcredentials.New(&fakeRunner{}, json.RawMessage(`{"username1":"admin","username2":"b"}`), false)
	if err == nil || !strings.HasPrefix(err.Error(), "Rotation username cannot be the same as the connection username") {
		t.Fatalf("got %v", err)
	}
}

func TestIssue_SetsBothPasswordsThenSignsInAsEach(t *testing.T) {
	runner := &fakeRunner{}
	p, err := sqlcredentials.New(runner, json.RawMessage(`{"username1":"a","username2":"b"}`), false)
	if err != nil {
		t.Fatal(err)
	}
	issued, err := p.Issue(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	var c sqlcredentials.Credential
	if err := json.Unmarshal(issued, &c); err != nil || c.Username != "a" || len(c.Password) != 48 {
		t.Fatalf("want user a with a 48 character password, got %s", issued)
	}
	if len(runner.logins) != 3 || runner.logins[0] != nil || runner.logins[1].Username != "a" || runner.logins[2].Username != "b" {
		t.Fatalf("want one admin transaction then a sign-in per user, got %+v", runner.logins)
	}
}

func TestIssue_SameUserTwiceIsSetOnce(t *testing.T) {
	runner := &fakeRunner{}
	p, _ := sqlcredentials.New(runner, json.RawMessage(`{"username1":"a","username2":"a"}`), false)
	if _, err := p.Issue(t.Context()); err != nil {
		t.Fatal(err)
	}
	if len(runner.logins) != 2 {
		t.Fatalf("want one admin transaction and one sign-in, got %d", len(runner.logins))
	}
}

func TestRotate_ChangesTheInactiveUser(t *testing.T) {
	p, _ := sqlcredentials.New(&fakeRunner{}, json.RawMessage(`{"username1":"a","username2":"b"}`), true)
	fresh, err := p.Rotate(t.Context(), 0)
	if err != nil {
		t.Fatal(err)
	}
	var c sqlcredentials.Credential
	_ = json.Unmarshal(fresh, &c)
	if c.Username != "b" || len(c.Password) != 30 {
		t.Fatalf("want user b with an Oracle length password, got %s", fresh)
	}
}

func TestErrorsRedactGeneratedPasswords(t *testing.T) {
	runner := &fakeRunner{}
	p, _ := sqlcredentials.New(runner, json.RawMessage(`{"username1":"a","username2":"b"}`), false)
	issued, _ := p.Issue(t.Context())
	var c sqlcredentials.Credential
	_ = json.Unmarshal(issued, &c)
	runner.failWith = errors.New("password authentication failed for " + c.Password)

	err := p.Check(t.Context(), issued)

	if err == nil || strings.Contains(err.Error(), c.Password) || !strings.Contains(err.Error(), "*******************") {
		t.Fatalf("got %v", err)
	}
}

func TestGeneratePassword_HonoursRequirements(t *testing.T) {
	password, err := sqlcredentials.GeneratePassword(sqlcredentials.PasswordRequirements{
		Length: 20, Required: sqlcredentials.RequiredCharacters{Digits: 5, Symbols: 2}, AllowedSymbols: "#",
	})
	if err != nil {
		t.Fatal(err)
	}
	digits, symbols := 0, 0
	for _, r := range password {
		switch {
		case unicode.IsDigit(r):
			digits++
		case r == '#':
			symbols++
		default:
			t.Fatalf("unexpected character %q in %s", r, password)
		}
	}
	if len(password) != 20 || digits < 5 || symbols < 2 {
		t.Fatalf("got %s", password)
	}
}

func TestRenderStatement_EscapesLikeHandlebars(t *testing.T) {
	got := sqlcredentials.RenderStatement(`ALTER USER {{username}} WITH PASSWORD '{{ password }}' IN {{database}}`,
		map[string]string{"username": `o'neil`, "password": "a=b", "database": "app"})
	if got != `ALTER USER o&#x27;neil WITH PASSWORD 'a&#x3D;b' IN app` {
		t.Fatalf("got %s", got)
	}
}

func TestSecretsPayload(t *testing.T) {
	mapping, _ := models.ParseSecretsMapping([]byte(`{"username":"DB_USER","password":"DB_PASS"}`))
	values, err := sqlcredentials.SecretsPayload(mapping, json.RawMessage(`{"username":"a","password":"p"}`))
	if err != nil || len(values) != 2 || values[0] != (sqlcredentials.SecretValue{Key: "DB_USER", Value: "a"}) || values[1] != (sqlcredentials.SecretValue{Key: "DB_PASS", Value: "p"}) {
		t.Fatalf("got %+v %v", values, err)
	}
}
