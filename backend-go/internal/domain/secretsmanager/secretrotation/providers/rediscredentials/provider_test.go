package rediscredentials

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
	"unicode"
)

type fakeServer struct {
	commands [][]string
	failWith error
	pinged   []Credential
}

func (f *fakeServer) Command(_ context.Context, args ...string) error {
	f.commands = append(f.commands, args)
	return f.failWith
}

func (f *fakeServer) Ping(_ context.Context, c Credential) error {
	f.pinged = append(f.pinged, c)
	return f.failWith
}

func newProvider(t *testing.T, server *fakeServer, params string) *Provider {
	t.Helper()
	p, err := New(server, json.RawMessage(params))
	if err != nil {
		t.Fatal(err)
	}
	var waits int
	p.wait = func(context.Context, time.Duration) error { waits++; return nil }
	return p
}

func TestIssue_CreatesAnACLUserWithTheScopeAsSeparateArguments(t *testing.T) {
	server := &fakeServer{}
	p := newProvider(t, server, `{"permissionScope":"~* +@all"}`)
	issued, err := p.Issue(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	var c Credential
	if err := json.Unmarshal(issued, &c); err != nil || len(c.Username) != 32 || len(c.Password) != 48 {
		t.Fatalf("got %s", issued)
	}
	for _, r := range c.Username {
		if !unicode.IsLetter(r) && !unicode.IsDigit(r) {
			t.Fatalf("username %s has symbol %q", c.Username, r)
		}
	}
	want := []string{"ACL", "SETUSER", c.Username, ">" + c.Password, "on", "~*", "+@all"}
	if len(server.commands) != 1 || strings.Join(server.commands[0], " ") != strings.Join(want, " ") {
		t.Fatalf("got %v", server.commands)
	}
}

func TestRotate_CreatesAUserThenDeletesTheInactiveOne(t *testing.T) {
	server := &fakeServer{}
	p := newProvider(t, server, `{"permissionScope":"+get","passwordRequirements":{"length":10,"required":{"digits":10,"lowercase":0,"uppercase":0,"symbols":0}}}`)
	rotated, err := p.Rotate(t.Context(), nil, json.RawMessage(`{"username":"old","password":"x"}`))
	if err != nil {
		t.Fatal(err)
	}
	var c Credential
	_ = json.Unmarshal(rotated, &c)
	if len(c.Password) != 10 || strings.Trim(c.Password, "0123456789") != "" {
		t.Fatalf("password %q ignores the requirements", c.Password)
	}
	if len(server.commands) != 2 || strings.Join(server.commands[1], " ") != "ACL DELUSER old" {
		t.Fatalf("got %v", server.commands)
	}
}

func TestRotate_FailureRedactsTheGeneratedPassword(t *testing.T) {
	server := &fakeServer{}
	p := newProvider(t, server, `{"permissionScope":"+get"}`)
	server.failWith = errors.New("boom")
	_, err := p.Rotate(t.Context(), nil, nil)
	if err == nil || err.Error() != "Unable to rotate credentials: boom" {
		t.Fatalf("got %v", err)
	}
	server.failWith = &echoError{server: server}
	_, err = p.Issue(t.Context(), nil)
	if err == nil || strings.Contains(err.Error(), server.commands[len(server.commands)-1][3][1:]) || !strings.Contains(err.Error(), "*******************") {
		t.Fatalf("got %v", err)
	}
}

// echoError repeats the last command, the way a server error can quote its input.
type echoError struct{ server *fakeServer }

func (e *echoError) Error() string {
	return strings.Join(e.server.commands[len(e.server.commands)-1], " ")
}

func TestRevoke_DeletesEachUserAndWaitsBetween(t *testing.T) {
	server := &fakeServer{}
	p := newProvider(t, server, `{"permissionScope":"+get"}`)
	var waits int
	p.wait = func(context.Context, time.Duration) error { waits++; return nil }
	err := p.Revoke(t.Context(), []json.RawMessage{json.RawMessage(`{"username":"a","password":"1"}`), json.RawMessage(`{"username":"b","password":"2"}`)})
	if err != nil || len(server.commands) != 2 || server.commands[1][2] != "b" || waits != 2 {
		t.Fatalf("got %v %v waits=%d", err, server.commands, waits)
	}
	server.failWith = errors.New("no user a")
	err = p.Revoke(t.Context(), []json.RawMessage{json.RawMessage(`{"username":"a","password":"1"}`)})
	if err == nil || err.Error() != "Unable to revoke credential: no user *******************" {
		t.Fatalf("got %v", err)
	}
}

func TestCheck_RedactsThePassword(t *testing.T) {
	active := Credential{Username: "a", Password: strings.Repeat("x", 12)}
	server := &fakeServer{failWith: errors.New("WRONGPASS " + active.Password)}
	p := newProvider(t, server, `{"permissionScope":"+get"}`)
	raw, _ := json.Marshal(active)
	err := p.Check(t.Context(), raw)
	if err == nil || err.Error() != "WRONGPASS *******************" || server.pinged[0].Username != "a" {
		t.Fatalf("got %v", err)
	}
}
