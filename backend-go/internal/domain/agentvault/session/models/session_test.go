package models

import (
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestParseBearerToken(t *testing.T) {
	valid := "agv_" + strings.Repeat("a", 60)
	cases := []struct {
		header string
		want   string
		ok     bool
	}{
		{"Bearer " + valid, valid, true},
		{"Bearer  " + valid + " ", valid, true},
		{valid, "", false},
		{"bearer " + valid, "", false},
		{"Bearer agv_", "", false},
		{"Bearer inf_" + strings.Repeat("a", 20), "", false},
		{"Bearer agv_" + strings.Repeat("a", 125), "", false},
		{"", "", false},
	}
	for _, c := range cases {
		got, ok := ParseBearerToken(c.header)
		if got != c.want || ok != c.ok {
			t.Errorf("ParseBearerToken(%q) = %q, %v", c.header, got, ok)
		}
	}
}

func TestStatus(t *testing.T) {
	now := time.Now()
	past, future := now.Add(-time.Minute), now.Add(time.Minute)
	userID, link := uuid.New(), uuid.New()
	name := "gone"
	cases := []struct {
		name string
		r    Record
		want Status
	}{
		{"active", Record{UserID: &userID, Source: SourceToken, ExpiresAt: &future}, StatusActive},
		{"no expiry", Record{UserID: &userID, Source: SourceToken}, StatusActive},
		{"expired", Record{UserID: &userID, Source: SourceToken, ExpiresAt: &past}, StatusExpired},
		{"revoked beats expired", Record{UserID: &userID, Source: SourceToken, ExpiresAt: &past, RevokedAt: &past}, StatusRevoked},
		{"owner deleted", Record{Source: SourceToken, ExpiresAt: &future}, StatusRevoked},
		{"on-behalf-of user deleted", Record{UserID: &userID, OnBehalfOfUserName: &name, Source: SourceToken}, StatusRevoked},
		{"app sign-in gone", Record{UserID: &userID, Source: SourceApp}, StatusRevoked},
		{"app signed in", Record{UserID: &userID, Source: SourceApp, OauthTokenSessionID: &link}, StatusActive},
	}
	for _, c := range cases {
		if got := RestoreSession(c.r).Status(now); got != c.want {
			t.Errorf("%s: Status = %s, want %s", c.name, got, c.want)
		}
	}
}

func TestNewMcpApp(t *testing.T) {
	cases := []struct {
		id   string
		key  *KnownMcpApp
		host *string
	}{
		{"https://chatgpt.com/oauth/codex/abc/client.json", ptr(KnownMcpAppCodex), ptr("chatgpt.com")},
		{"https://chatgpt.com/oauth/abc/client.json", ptr(KnownMcpAppChatGpt), ptr("chatgpt.com")},
		{"https://insiders.vscode.dev/oauth/client-metadata.json", ptr(KnownMcpAppVsCode), ptr("insiders.vscode.dev")},
		{"https://example.com/client.json", nil, ptr("example.com")},
		{"org-app-client-id", nil, nil},
	}
	for _, c := range cases {
		app := NewMcpApp(c.id, "name")
		if !equal(app.Key, c.key) || !equal(app.Host, c.host) {
			t.Errorf("NewMcpApp(%q) = %+v", c.id, app)
		}
	}
}

func ptr[T any](v T) *T { return &v }

func equal[T comparable](a, b *T) bool { return (a == nil) == (b == nil) && (a == nil || *a == *b) }
