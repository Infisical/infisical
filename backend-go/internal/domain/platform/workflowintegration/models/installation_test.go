package models_test

import (
	"bytes"
	"reflect"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/workflowintegration/models"
)

func TestCanSendDirectMessages_RequiresAllDMScopes(t *testing.T) {
	for _, tc := range []struct {
		name   string
		scopes []string
		want   bool
	}{
		{"no scopes", []string{}, false},
		{"missing email scope", []string{"chat:write", "im:write", "users:read"}, false},
		{"all DM scopes", []string{"chat:write", "im:write", "users:read", "users:read.email"}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			installation := models.SlackInstallation{BotScopes: tc.scopes}
			if got := installation.CanSendDirectMessages(); got != tc.want {
				t.Errorf("CanSendDirectMessages() = %t, want %t", got, tc.want)
			}
		})
	}
}

func TestCachedToken_RequiresMoreThanFiveMinutesRemaining(t *testing.T) {
	now := time.Date(2026, time.March, 1, 12, 0, 0, 0, time.UTC)
	ciphertext := []byte("test ciphertext")
	for _, tc := range []struct {
		remaining time.Duration
		want      []byte
	}{
		{5*time.Minute + time.Millisecond, ciphertext},
		{5 * time.Minute, nil},
		{4 * time.Minute, nil},
		{0, nil},
		{-time.Minute, nil},
	} {
		t.Run(tc.remaining.String(), func(t *testing.T) {
			installation := models.MicrosoftTeamsInstallation{TenantID: "t1"}.
				WithToken(models.MicrosoftTeamsTokenGraph, ciphertext, now.Add(tc.remaining))
			if got := installation.CachedToken(models.MicrosoftTeamsTokenGraph, now); !reflect.DeepEqual(got, tc.want) {
				t.Errorf("CachedToken() = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestCachedToken_ReturnsNilWhenNotStored(t *testing.T) {
	now := time.Date(2026, time.March, 1, 12, 0, 0, 0, time.UTC)
	installation := models.MicrosoftTeamsInstallation{TenantID: "t1"}
	for _, kind := range []models.MicrosoftTeamsTokenKind{models.MicrosoftTeamsTokenGraph, models.MicrosoftTeamsTokenBotFramework} {
		if got := installation.CachedToken(kind, now); got != nil {
			t.Errorf("CachedToken(%q) = %q, want nil", kind, got)
		}
	}
}

func TestCachedToken_TokenKindsExpireIndependently(t *testing.T) {
	now := time.Date(2026, time.March, 1, 12, 0, 0, 0, time.UTC)
	bot := []byte("test bot ciphertext")
	installation := models.MicrosoftTeamsInstallation{TenantID: "t1"}.
		WithToken(models.MicrosoftTeamsTokenBotFramework, bot, now.Add(30*time.Minute)).
		WithToken(models.MicrosoftTeamsTokenGraph, []byte("test graph ciphertext"), now.Add(time.Minute))
	if got := installation.CachedToken(models.MicrosoftTeamsTokenBotFramework, now); !bytes.Equal(got, bot) {
		t.Errorf("cached bot token = %q, want %q", got, bot)
	}
	if got := installation.CachedToken(models.MicrosoftTeamsTokenGraph, now); got != nil {
		t.Errorf("cached Graph token = %q, want nil", got)
	}
}

func TestWithTokenAndWithInternalAppID_LeaveOriginalUnchanged(t *testing.T) {
	now := time.Date(2026, time.March, 1, 12, 0, 0, 0, time.UTC)
	original := models.MicrosoftTeamsInstallation{TenantID: "t1"}
	before := original
	ciphertext := []byte("test ciphertext")
	withToken := original.WithToken(models.MicrosoftTeamsTokenGraph, ciphertext, now.Add(30*time.Minute))
	withApp := original.WithInternalAppID("app-1")
	if !reflect.DeepEqual(original, before) {
		t.Errorf("original changed: got %+v, want %+v", original, before)
	}
	if got := withToken.CachedToken(models.MicrosoftTeamsTokenGraph, now); !bytes.Equal(got, ciphertext) {
		t.Errorf("new installation's cached Graph token = %q, want %q", got, ciphertext)
	}
	if withApp.InternalTeamsAppID == nil || *withApp.InternalTeamsAppID != "app-1" {
		t.Error("new installation is missing the app ID")
	}
}

func TestWithToken_PreservesTenantAndOtherToken(t *testing.T) {
	now := time.Date(2026, time.March, 1, 12, 0, 0, 0, time.UTC)
	expiresAt := now.Add(30 * time.Minute)
	graph := []byte("test graph ciphertext")
	installation := models.MicrosoftTeamsInstallation{TenantID: "t1"}.
		WithToken(models.MicrosoftTeamsTokenGraph, graph, expiresAt)
	replaced := installation.WithToken(models.MicrosoftTeamsTokenBotFramework, []byte("test bot ciphertext"), expiresAt)
	if replaced.TenantID != "t1" {
		t.Errorf("tenant ID = %q, want t1", replaced.TenantID)
	}
	if got := replaced.CachedToken(models.MicrosoftTeamsTokenGraph, now); !bytes.Equal(got, graph) {
		t.Errorf("cached Graph token = %q, want %q", got, graph)
	}
}
