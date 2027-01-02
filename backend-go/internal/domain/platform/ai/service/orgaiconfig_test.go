package service_test

import (
	"context"
	"testing"

	"github.com/infisical/api/internal/domain/platform/ai/anthropic"
	"github.com/infisical/api/internal/domain/platform/ai/models"
	"github.com/infisical/api/internal/domain/platform/ai/service"
)

func TestGetOrgAiConfig(t *testing.T) {
	ctx := context.Background()

	t.Run("refuses an actor without Settings Read", func(t *testing.T) {
		w := newWorld()
		w.permission.Denied = map[service.SettingsAction]bool{service.SettingsRead: true}
		_, err := service.NewOrgAiConfig(w.deps).Get(ctx, w.actor)
		wantError(t, err, 403, "You are not allowed to read on settings")
	})

	t.Run("returns nil when AI is off", func(t *testing.T) {
		w := newWorld()
		w.aiOff()
		config, err := service.NewOrgAiConfig(w.deps).Get(ctx, w.actor)
		if err != nil || config != nil {
			t.Fatalf("config = %+v, err = %v", config, err)
		}
	})

	t.Run("returns the saved model with its connection", func(t *testing.T) {
		w := newWorld()
		config, err := service.NewOrgAiConfig(w.deps).Get(ctx, w.actor)
		if err != nil || *config != (models.OrgAiConfig{ConnectionID: connectionID, ConnectionName: "anthropic-prod", Model: modelID}) {
			t.Fatalf("config = %+v, err = %v", config, err)
		}
		if len(w.permission.Checks) != 1 || w.permission.Checks[0] != service.SettingsRead {
			t.Fatalf("checks = %v", w.permission.Checks)
		}
	})
}

func TestUpdateOrgAiConfig(t *testing.T) {
	ctx := context.Background()
	const otherModel = "claude-opus-4"
	update := service.UpdateInput{ConnectionID: connectionID, Model: otherModel}

	// unchanged asserts a refused update wrote nothing and never reached Anthropic.
	unchanged := func(t *testing.T, w *world) {
		t.Helper()
		saved := w.organizations.Settings[orgID.String()]
		if w.organizations.Updates != 0 || saved.ConnectionID != connectionID || saved.Model != modelID {
			t.Fatalf("settings changed: %+v after %d updates", saved, w.organizations.Updates)
		}
	}

	t.Run("refuses an actor without Settings Edit", func(t *testing.T) {
		w := newWorld()
		w.permission.Denied = map[service.SettingsAction]bool{service.SettingsEdit: true}
		_, err := service.NewOrgAiConfig(w.deps).Update(ctx, w.actor, update)
		wantError(t, err, 403, "You are not allowed to edit on settings")
		unchanged(t, w)
		if w.connections.Connects != 0 {
			t.Fatal("the connection was read before the permission check")
		}
	})

	t.Run("turns AI off for no connection", func(t *testing.T) {
		w := newWorld()
		config, err := service.NewOrgAiConfig(w.deps).Update(ctx, w.actor, service.UpdateInput{Model: otherModel})
		if err != nil || config != nil {
			t.Fatalf("config = %+v, err = %v", config, err)
		}
		if saved := w.organizations.Settings[orgID.String()]; *saved != (models.Settings{}) {
			t.Fatalf("saved = %+v", saved)
		}
		if w.client.Lists != 0 {
			t.Fatal("Anthropic was asked while turning AI off")
		}
	})

	t.Run("asks for a model when a connection is given without one", func(t *testing.T) {
		w := newWorld()
		_, err := service.NewOrgAiConfig(w.deps).Update(ctx, w.actor, service.UpdateInput{ConnectionID: connectionID})
		wantError(t, err, 400, "Choose a model for the AI connection")
		unchanged(t, w)
	})

	t.Run("refuses a missing connection as not found", func(t *testing.T) {
		w := newWorld()
		const missing = "33333333-3333-4333-8333-333333333333"
		_, err := service.NewOrgAiConfig(w.deps).Update(ctx, w.actor, service.UpdateInput{ConnectionID: missing, Model: otherModel})
		wantError(t, err, 404, "Could not find App Connection with ID '"+missing+"'")
		unchanged(t, w)
	})

	t.Run("refuses another org's connection as not found", func(t *testing.T) {
		w := newWorld()
		w.connections.ByID[connectionID].OrgID = "another-org"
		_, err := service.NewOrgAiConfig(w.deps).Update(ctx, w.actor, update)
		wantError(t, err, 404, "Could not find App Connection with ID '"+connectionID+"'")
		if w.organizations.Updates != 0 || w.connections.Connects != 0 {
			t.Fatal("another org's connection was used")
		}
	})

	t.Run("refuses a project connection", func(t *testing.T) {
		w := newWorld()
		w.connections.ByID[connectionID].ProjectID = "project-1"
		_, err := service.NewOrgAiConfig(w.deps).Update(ctx, w.actor, update)
		wantError(t, err, 400,
			"App Connection 'anthropic-prod' belongs to a project. The organization's AI model needs an organization-level Anthropic connection.")
		if w.organizations.Updates != 0 || w.connections.Connects != 0 {
			t.Fatal("a project connection was used")
		}
	})

	t.Run("refuses an actor without Connect before asking Anthropic", func(t *testing.T) {
		w := newWorld()
		w.connections.ConnectDenied = true
		_, err := service.NewOrgAiConfig(w.deps).Update(ctx, w.actor, update)
		wantError(t, err, 403, "You are not allowed to connect on app-connections")
		unchanged(t, w)
		if w.client.Lists != 0 {
			t.Fatal("Anthropic was asked for an actor without Connect")
		}
	})

	t.Run("turns a failure listing models into a user-facing error", func(t *testing.T) {
		w := newWorld()
		w.client.ListErr = &anthropic.CallError{Status: 401}
		_, err := service.NewOrgAiConfig(w.deps).Update(ctx, w.actor, update)
		wantError(t, err, 400, "Couldn't check the model with Anthropic: Anthropic rejected the connection's API key")
		unchanged(t, w)
	})

	t.Run("refuses a model the connection doesn't offer", func(t *testing.T) {
		w := newWorld()
		_, err := service.NewOrgAiConfig(w.deps).Update(ctx, w.actor, service.UpdateInput{ConnectionID: connectionID, Model: "gpt-4"})
		wantError(t, err, 400, "Anthropic connection 'anthropic-prod' doesn't have access to model 'gpt-4'")
		unchanged(t, w)
	})

	t.Run("saves the connection and model and returns them", func(t *testing.T) {
		w := newWorld()
		config, err := service.NewOrgAiConfig(w.deps).Update(ctx, w.actor, update)
		if err != nil || *config != (models.OrgAiConfig{ConnectionID: connectionID, ConnectionName: "anthropic-prod", Model: otherModel}) {
			t.Fatalf("config = %+v, err = %v", config, err)
		}
		if saved := w.organizations.Settings[orgID.String()]; *saved != (models.Settings{ConnectionID: connectionID, Model: otherModel}) {
			t.Fatalf("saved = %+v", saved)
		}
		if len(w.client.APIKeys) != 1 || w.client.APIKeys[0] != "key-"+connectionID {
			t.Fatalf("models listed with %v", w.client.APIKeys)
		}
	})
}
