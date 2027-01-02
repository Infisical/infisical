// Package azureclientsecret rotates the client secrets of a Microsoft Entra ID application. Each
// rotation adds a password credential to the application, then removes the one it replaces.
package azureclientsecret

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/infisical/api/internal/platform/errutil"
)

const (
	expiryPaddingDays         = 3
	concurrentRequestRetries  = 3
	concurrentRequestBaseWait = 2 * time.Second
	revokeWait                = time.Second
	// Azure caps a client secret at five years; the expiry is twice the interval plus padding.
	maxRotationIntervalDays = 912 - expiryPaddingDays
)

// Credential is a client secret, stored in the rotation's generated credentials.
type Credential struct {
	ClientID     string `json:"clientId"`
	ClientSecret string `json:"clientSecret"`
	KeyID        string `json:"keyId"`
}

// GraphError is an error Microsoft Graph or the network returned for a request; its message is Azure's.
type GraphError struct{ Message string }

func (e *GraphError) Error() string { return e.Message }

// Graph manages the application's password credentials, signed in as the app connection.
type Graph interface {
	AddPassword(ctx context.Context, objectID, displayName string, endDateTime time.Time) (keyID, secretText string, err error)
	ListPasswordKeyIDs(ctx context.Context, objectID string) ([]string, error)
	RemovePassword(ctx context.Context, objectID, keyID string) error
	// CheckClientSecret requests a token with the client credentials flow.
	CheckClientSecret(ctx context.Context, clientID, clientSecret string) error
}

type parameters struct {
	ObjectID string `json:"objectId"`
	ClientID string `json:"clientId"`
}

type Provider struct {
	graph            Graph
	params           parameters
	rotationInterval int
	now              func() time.Time
	sleep            func(ctx context.Context, d time.Duration)
}

func New(graph Graph, rawParameters json.RawMessage, rotationInterval int) (*Provider, error) {
	var params parameters
	if err := json.Unmarshal(rawParameters, &params); err != nil {
		return nil, errutil.InternalServer("Failed to read secret rotation parameters").WithErr(err)
	}
	return &Provider{graph: graph, params: params, rotationInterval: rotationInterval, now: time.Now, sleep: sleepContext}, nil
}

// WithClock replaces the clock and the waits between Graph requests, for tests.
func (p *Provider) WithClock(now func() time.Time, sleep func(ctx context.Context, d time.Duration)) *Provider {
	p.now, p.sleep = now, sleep
	return p
}

func sleepContext(ctx context.Context, d time.Duration) {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
	case <-t.C:
	}
}

func (p *Provider) Issue(ctx context.Context, _ json.RawMessage) (json.RawMessage, error) {
	c, err := p.addSecret(ctx)
	if err != nil {
		return nil, err
	}
	return json.Marshal(c)
}

// Rotate adds a secret, then removes the inactive one it replaces. Only two secrets are tracked, so
// when the removal fails the new secret is removed too rather than persisted.
func (p *Provider) Rotate(ctx context.Context, _, inactive json.RawMessage) (json.RawMessage, error) {
	var old Credential
	if inactive != nil {
		if err := json.Unmarshal(inactive, &old); err != nil {
			return nil, errutil.InternalServer("Failed to read secret rotation credentials").WithErr(err)
		}
	}
	next, err := p.addSecret(ctx)
	if err != nil {
		return nil, err
	}
	if old.KeyID != "" {
		if revokeErr := p.revoke(ctx, old.KeyID); revokeErr != nil {
			p.sleep(ctx, concurrentRequestBaseWait)
			if cleanupErr := p.removeSecret(ctx, next.KeyID); cleanupErr != nil {
				return nil, errutil.BadRequest("%s The newly created client secret with keyId %s could not be cleaned up from app %s and may need to be removed manually: %s",
					errMessage(revokeErr), next.KeyID, p.params.ObjectID, errMessage(cleanupErr))
			}
			return nil, revokeErr
		}
	}
	return json.Marshal(next)
}

func (p *Provider) Revoke(ctx context.Context, generated []json.RawMessage) error {
	for _, raw := range generated {
		var c Credential
		if err := json.Unmarshal(raw, &c); err != nil {
			return errutil.InternalServer("Failed to read secret rotation credentials").WithErr(err)
		}
		if err := p.revoke(ctx, c.KeyID); err != nil {
			return err
		}
		p.sleep(ctx, revokeWait)
	}
	return nil
}

func (p *Provider) Check(ctx context.Context, active json.RawMessage) error {
	var c Credential
	if err := json.Unmarshal(active, &c); err != nil {
		return errutil.InternalServer("Failed to read secret rotation credentials").WithErr(err)
	}
	err := p.graph.CheckClientSecret(ctx, c.ClientID, c.ClientSecret)
	var graphErr *GraphError
	if errors.As(err, &graphErr) {
		return errutil.BadRequest("Azure client credentials check failed: %s", graphErr.Message)
	}
	return err
}

func (p *Provider) addSecret(ctx context.Context) (Credential, error) {
	now := p.now()
	displayName := "Infisical Rotated Secret (" + now.Format("01-02-2006") + ")"
	end := now.AddDate(0, 0, p.rotationInterval*2+expiryPaddingDays)
	keyID, secret, err := p.graph.AddPassword(ctx, p.params.ObjectID, displayName, end)
	if err != nil {
		return Credential{}, graphErr(err, "Failed to add client secret to Azure app "+p.params.ObjectID)
	}
	if p.rotationInterval > maxRotationIntervalDays {
		return Credential{}, errutil.BadRequest("Azure does not support token duration over 5 years")
	}
	return Credential{ClientID: p.params.ClientID, ClientSecret: secret, KeyID: keyID}, nil
}

// revoke removes keyID when the application still lists it.
func (p *Provider) revoke(ctx context.Context, keyID string) error {
	ids, err := p.graph.ListPasswordKeyIDs(ctx, p.params.ObjectID)
	if err != nil {
		return graphErr(err, "Failed to check credential existence for app "+p.params.ObjectID)
	}
	for _, id := range ids {
		if id == keyID {
			return p.removeSecret(ctx, keyID)
		}
	}
	return nil
}

// removeSecret retries while Azure refuses the write because another request on the same
// application is still in progress, waiting longer each time.
func (p *Provider) removeSecret(ctx context.Context, keyID string) error {
	for attempt := 0; ; attempt++ {
		err := p.graph.RemovePassword(ctx, p.params.ObjectID, keyID)
		if err == nil {
			return nil
		}
		var ge *GraphError
		if !errors.As(err, &ge) || attempt >= concurrentRequestRetries || !strings.Contains(strings.ToLower(ge.Message), "concurrent requests") {
			return graphErr(err, fmt.Sprintf("Failed to remove client secret with keyId %s from app %s", keyID, p.params.ObjectID))
		}
		p.sleep(ctx, concurrentRequestBaseWait*time.Duration(1<<attempt))
	}
}

// graphErr reports a Graph failure as the TS factory does: Azure's message when Azure answered,
// else a generic connection error.
func graphErr(err error, prefix string) error {
	var ge *GraphError
	if errors.As(err, &ge) {
		return errutil.BadRequest("%s: %s", prefix, ge.Message)
	}
	return errutil.BadRequest("Unable to validate connection: verify credentials")
}

func errMessage(err error) string {
	var e *errutil.Error
	if errors.As(err, &e) {
		return e.Message
	}
	return err.Error()
}
