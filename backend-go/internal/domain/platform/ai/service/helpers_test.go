package service_test

import (
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/ai/anthropic"
	"github.com/infisical/api/internal/domain/platform/ai/models"
	"github.com/infisical/api/internal/domain/platform/ai/service"
	aitesting "github.com/infisical/api/internal/domain/platform/ai/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	connectionID = "11111111-1111-4111-8111-111111111111"
	modelID      = "claude-sonnet-4-5"
)

var orgID = uuid.MustParse("22222222-2222-4222-8222-222222222222")

type world struct {
	permission    *aitesting.Permission
	organizations *aitesting.Organizations
	connections   *aitesting.Connections
	client        *aitesting.ModelClient
	deps          *service.Deps
	actor         *auth.Identity
}

// newWorld is an organization whose AI model is modelID on an org-level Anthropic connection.
func newWorld() *world {
	w := &world{
		permission: &aitesting.Permission{},
		organizations: &aitesting.Organizations{Settings: map[string]*models.Settings{
			orgID.String(): {ConnectionID: connectionID, Model: modelID},
		}},
		connections: &aitesting.Connections{ByID: map[string]*models.Connection{
			connectionID: {ID: connectionID, Name: "anthropic-prod", OrgID: orgID.String(), App: models.AnthropicApp},
		}},
		client: &aitesting.ModelClient{Models: []string{modelID, "claude-opus-4"}},
		actor:  &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: orgID},
	}
	w.deps = &service.Deps{
		Permission: w.permission, Organizations: w.organizations, Connections: w.connections, ModelClient: w.client, Now: time.Now,
	}
	return w
}

func (w *world) aiOff() { w.organizations.Settings[orgID.String()] = &models.Settings{} }

func (w *world) ai() *service.AI {
	return service.NewAI(slog.New(slog.NewTextHandler(io.Discard, nil)), w.deps)
}

func wantError(t *testing.T, err error, status int, message string) {
	t.Helper()
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) {
		t.Fatalf("want a %d error %q, got %v", status, message, err)
	}
	if apiErr.Status != status || apiErr.Message != message {
		t.Fatalf("error = %d %q, want %d %q", apiErr.Status, apiErr.Message, status, message)
	}
}

func toolUse(id, name, input string) anthropic.ContentBlock {
	return anthropic.ContentBlock{Type: "tool_use", ID: id, Name: name, Input: json.RawMessage(input)}
}

func reply(blocks ...anthropic.ContentBlock) *anthropic.MessageResponse {
	return &anthropic.MessageResponse{StopReason: "tool_use", Content: blocks}
}

func text(s string) anthropic.ContentBlock { return anthropic.ContentBlock{Type: "text", Text: s} }

// results are the tool_result blocks of the last user message of a request.
func results(t *testing.T, request *anthropic.MessageRequest) []anthropic.ContentBlock {
	t.Helper()
	blocks, ok := request.Messages[len(request.Messages)-1].Content.([]anthropic.ContentBlock)
	if !ok {
		t.Fatalf("last message is not tool results: %#v", request.Messages[len(request.Messages)-1].Content)
	}
	return blocks
}
