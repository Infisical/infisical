// Package aitesting holds in-memory stand-ins for what the AI services depend on.
package aitesting

import (
	"context"
	"errors"
	"time"

	"github.com/infisical/api/internal/domain/platform/ai/anthropic"
	"github.com/infisical/api/internal/domain/platform/ai/models"
	"github.com/infisical/api/internal/domain/platform/ai/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Permission refuses the listed Settings actions.
type Permission struct {
	Denied map[service.SettingsAction]bool
	Checks []service.SettingsAction
}

func (p *Permission) AssertSettings(_ context.Context, _ *auth.Identity, action service.SettingsAction) error {
	p.Checks = append(p.Checks, action)
	if p.Denied[action] {
		return errutil.PermissionDenied(string(action), "settings", nil)
	}
	return nil
}

// Organizations keeps AI settings per organization ID. Updates counts writes.
type Organizations struct {
	Settings map[string]*models.Settings
	Updates  int
}

func (o *Organizations) FindAiSettings(_ context.Context, orgID string) (*models.Settings, error) {
	return o.Settings[orgID], nil
}

func (o *Organizations) UpdateAiSettings(_ context.Context, orgID string, settings *models.Settings) error {
	o.Updates++
	if o.Settings == nil {
		o.Settings = map[string]*models.Settings{}
	}
	if settings == nil {
		o.Settings[orgID] = &models.Settings{}
		return nil
	}
	copied := *settings
	o.Settings[orgID] = &copied
	return nil
}

// Connections serves connections by ID; every one has the API key "key-<id>".
type Connections struct {
	ByID          map[string]*models.Connection
	ConnectDenied bool
	Connects      int
	Reveals       int
}

func (c *Connections) FindByID(_ context.Context, connectionID string) (*models.Connection, error) {
	return c.ByID[connectionID], nil
}

func (c *Connections) decrypted(connectionID string) *service.AnthropicConnection {
	connection := c.ByID[connectionID]
	if connection == nil {
		return nil
	}
	return &service.AnthropicConnection{ID: connection.ID, Name: connection.Name, APIKey: "key-" + connection.ID}
}

func (c *Connections) Connect(_ context.Context, connectionID string, _ *auth.Identity) (*service.AnthropicConnection, error) {
	c.Connects++
	if c.ConnectDenied {
		return nil, errutil.PermissionDenied("connect", "app-connections", nil)
	}
	connection := c.decrypted(connectionID)
	if connection == nil {
		return nil, errutil.NotFound("Could not find App Connection with ID '%s'", connectionID)
	}
	return connection, nil
}

func (c *Connections) Reveal(_ context.Context, connectionID string) (*service.AnthropicConnection, error) {
	c.Reveals++
	return c.decrypted(connectionID), nil
}

// ModelClient replays Replies in order and records what it was sent.
type ModelClient struct {
	Models    []string
	ListErr   error
	Replies   []*anthropic.MessageResponse
	CreateErr error
	// Hang makes CreateMessage wait for its context to end.
	Hang     bool
	Requests []*anthropic.MessageRequest
	APIKeys  []string
	Lists    int
}

func (m *ModelClient) ListModels(_ context.Context, connection *service.AnthropicConnection) ([]string, error) {
	m.Lists++
	m.APIKeys = append(m.APIKeys, connection.APIKey)
	return m.Models, m.ListErr
}

func (m *ModelClient) CreateMessage(
	ctx context.Context, connection *service.AnthropicConnection, body *anthropic.MessageRequest, _ time.Duration,
) (*anthropic.MessageResponse, error) {
	// The conversation slice is appended to after the call, so keep what was sent.
	sent := *body
	sent.Messages = append([]anthropic.Message(nil), body.Messages...)
	m.Requests = append(m.Requests, &sent)
	m.APIKeys = append(m.APIKeys, connection.APIKey)
	if m.Hang {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	if m.CreateErr != nil {
		return nil, m.CreateErr
	}
	if len(m.Replies) == 0 {
		return nil, errors.New("aitesting: no reply scripted")
	}
	reply := m.Replies[0]
	m.Replies = m.Replies[1:]
	return reply, nil
}

func (m *ModelClient) DescribeError(err error) service.ModelCallError {
	return service.ModelCallError{Message: anthropic.ErrorMessage(err)}
}
