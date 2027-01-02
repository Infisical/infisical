package mongocredentials_test

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/providers/mongocredentials"
)

type fakeServer struct {
	updated  [][]mongocredentials.Credential
	pinged   []mongocredentials.Credential
	failWith error
}

func (f *fakeServer) UpdatePasswords(_ context.Context, set []mongocredentials.Credential) error {
	f.updated = append(f.updated, set)
	if f.failWith != nil {
		return errors.New(f.failWith.Error() + " " + set[0].Password)
	}
	return nil
}

func (f *fakeServer) Ping(_ context.Context, c mongocredentials.Credential) error {
	f.pinged = append(f.pinged, c)
	return nil
}

func newProvider(t *testing.T, server *fakeServer, activeIndex int) *mongocredentials.Provider {
	t.Helper()
	p, err := mongocredentials.New(server, json.RawMessage(`{"username1":"a","username2":"b"}`), activeIndex)
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func TestIssue_UpdatesBothUsersThenSignsInAsEach(t *testing.T) {
	server := &fakeServer{}
	issued, err := newProvider(t, server, 0).Issue(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	var c mongocredentials.Credential
	if json.Unmarshal(issued, &c) != nil || c.Username != "a" || len(c.Password) != 48 {
		t.Fatalf("got %s", issued)
	}
	if len(server.updated) != 1 || len(server.updated[0]) != 2 || len(server.pinged) != 2 || server.pinged[1].Username != "b" {
		t.Fatalf("got %+v %+v", server.updated, server.pinged)
	}
}

func TestRotate_UpdatesTheInactiveUser(t *testing.T) {
	for active, want := range []string{"b", "a"} {
		server := &fakeServer{}
		rotated, err := newProvider(t, server, active).Rotate(t.Context(), nil, nil)
		var c mongocredentials.Credential
		_ = json.Unmarshal(rotated, &c)
		if err != nil || c.Username != want || server.pinged[0] != c {
			t.Fatalf("active %d: got %s %v", active, rotated, err)
		}
	}
}

func TestRevoke_SetsUnknownPasswords(t *testing.T) {
	server := &fakeServer{}
	err := newProvider(t, server, 0).Revoke(t.Context(), []json.RawMessage{json.RawMessage(`{"username":"a","password":"old"}`)})
	if err != nil || len(server.updated) != 1 || server.updated[0][0].Username != "a" || server.updated[0][0].Password == "old" {
		t.Fatalf("got %+v %v", server.updated, err)
	}
}

func TestIssue_FailureRedactsPasswords(t *testing.T) {
	server := &fakeServer{failWith: errors.New("not authorized")}
	_, err := newProvider(t, server, 0).Issue(t.Context(), nil)
	if err == nil || err.Error() != "not authorized *******************" || len(server.pinged) != 0 {
		t.Fatalf("got %v", err)
	}
	if strings.Contains(err.Error(), server.updated[0][0].Password) {
		t.Fatal("password leaked")
	}
}
