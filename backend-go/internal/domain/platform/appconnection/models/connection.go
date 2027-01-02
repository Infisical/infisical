// Package models holds the app connection concepts: a connection (always encrypted here), where it
// lives (Scope), how it reaches its service (GatewayRoute) and what its auth method requires (Method).
// Spec: backend/src/domains/platform/app-connections/ce/models.
package models

import (
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// CurrentVersion is the version new connections get. Version 1 connections always used the
// organization ID as their AWS external ID; version 2 uses an ID from the scope.
const CurrentVersion = 2

// Scope is where a connection lives: an organization, or one project of it (ProjectID set).
type Scope struct {
	OrgID     uuid.UUID
	ProjectID string
}

// Record is a stored connection row.
type Record struct {
	ID                           uuid.UUID
	Name                         string
	Description                  *string
	App                          Provider
	Method                       string
	EncryptedCredentials         []byte
	EncryptedConfiguration       []byte
	Version                      int
	OrgID                        uuid.UUID
	ProjectID                    string
	GatewayID                    *uuid.UUID
	GatewayPoolID                *uuid.UUID
	IsPlatformManagedCredentials *bool
	IsAutoRotationEnabled        bool
	CreatedAt                    time.Time
	UpdatedAt                    time.Time
}

// Field names a column a connection change writes.
type Field string

const (
	FieldName                         Field = "name"
	FieldDescription                  Field = "description"
	FieldEncryptedCredentials         Field = "encryptedCredentials"
	FieldEncryptedConfiguration       Field = "encryptedConfiguration"
	FieldGatewayID                    Field = "gatewayId"
	FieldGatewayPoolID                Field = "gatewayPoolId"
	FieldIsPlatformManagedCredentials Field = "isPlatformManagedCredentials"
	FieldIsAutoRotationEnabled        Field = "isAutoRotationEnabled"
)

// AppConnection is a stored connection. Its credentials are always ciphertext here; the service
// is what hands out the decrypted form.
type AppConnection struct {
	rec     Record
	changed map[Field]bool
}

type NewInput struct {
	Name                         string
	Description                  *string
	Provider                     Provider
	Method                       string
	Scope                        Scope
	Route                        GatewayRoute
	EncryptedCredentials         []byte
	EncryptedConfiguration       []byte
	IsPlatformManagedCredentials bool
	IsAutoRotationEnabled        bool
}

// New builds a connection to insert. The store sets the timestamps.
func New(in NewInput) (*AppConnection, error) {
	if _, err := NewGatewayRoute(in.Route.GatewayID, in.Route.GatewayPoolID); err != nil {
		return nil, err
	}
	platformManaged := in.IsPlatformManagedCredentials
	now := time.Now().UTC()
	return &AppConnection{rec: Record{
		ID: uuid.New(), Name: in.Name, Description: in.Description, App: in.Provider, Method: in.Method,
		EncryptedCredentials: in.EncryptedCredentials, EncryptedConfiguration: in.EncryptedConfiguration,
		Version: CurrentVersion, OrgID: in.Scope.OrgID, ProjectID: in.Scope.ProjectID,
		GatewayID: in.Route.GatewayID, GatewayPoolID: in.Route.GatewayPoolID,
		IsPlatformManagedCredentials: &platformManaged, IsAutoRotationEnabled: in.IsAutoRotationEnabled,
		CreatedAt: now, UpdatedAt: now,
	}}, nil
}

// Restore trusts a stored row. No database constraint keeps a row to one gateway target, and a row
// that breaks the rule must still load so it can be fixed.
func Restore(rec Record) *AppConnection { return &AppConnection{rec: rec} }

func (c *AppConnection) ID() uuid.UUID                { return c.rec.ID }
func (c *AppConnection) Name() string                 { return c.rec.Name }
func (c *AppConnection) Provider() Provider           { return c.rec.App }
func (c *AppConnection) Method() string               { return c.rec.Method }
func (c *AppConnection) Version() int                 { return c.rec.Version }
func (c *AppConnection) OrgID() uuid.UUID             { return c.rec.OrgID }
func (c *AppConnection) ProjectID() string            { return c.rec.ProjectID }
func (c *AppConnection) IsAutoRotationEnabled() bool  { return c.rec.IsAutoRotationEnabled }
func (c *AppConnection) EncryptedCredentials() []byte { return c.rec.EncryptedCredentials }
func (c *AppConnection) Scope() Scope                 { return Scope{OrgID: c.rec.OrgID, ProjectID: c.rec.ProjectID} }
func (c *AppConnection) Route() GatewayRoute {
	return GatewayRoute{GatewayID: c.rec.GatewayID, GatewayPoolID: c.rec.GatewayPoolID}
}

// Record is the full row, for stores and for building API responses.
func (c *AppConnection) Record() Record { return c.rec }

func (c *AppConnection) isPlatformManaged() bool {
	return c.rec.IsPlatformManagedCredentials != nil && *c.rec.IsPlatformManagedCredentials
}

// IsVisibleIn: a connection outside the caller's org, or outside the project a route is bound to,
// reads as missing. An empty projectID applies no project bound.
func (c *AppConnection) IsVisibleIn(orgID uuid.UUID, projectID string) bool {
	if c.rec.OrgID != orgID {
		return false
	}
	return projectID == "" || c.rec.ProjectID == projectID
}

func (c *AppConnection) AssertProvider(provider Provider) error {
	if c.rec.App != provider {
		return errutil.BadRequest(`App Connection with ID %s is not for App "%s"`, c.rec.ID, provider)
	}
	return nil
}

// CredentialsChange is what a request wants to do to a connection's credentials.
type CredentialsChange struct {
	HasCredentials bool
	// IsPlatformManagedCredentials is nil when the request does not say.
	IsPlatformManagedCredentials *bool
}

// AssertCredentialsEditable: only Infisical knows platform managed credentials, so nobody can
// replace them or take them over.
func (c *AppConnection) AssertCredentialsEditable(change CredentialsChange) error {
	takesBack := change.IsPlatformManagedCredentials != nil && !*change.IsPlatformManagedCredentials
	if c.isPlatformManaged() && (takesBack || change.HasCredentials) {
		return errutil.BadRequest("Cannot update credentials or management status for platform managed connections")
	}
	return nil
}

// AssertCredentialsForPlatform: Infisical replaces the credentials it takes over, so it needs them
// in the same request.
func AssertCredentialsForPlatform(change CredentialsChange) error {
	if change.IsPlatformManagedCredentials != nil && *change.IsPlatformManagedCredentials && !change.HasCredentials {
		return errutil.BadRequest("Credentials required to transition to platform managed credentials")
	}
	return nil
}

// PlanReroute checks a move to route against what the method needs. validatesGatewayAsCredentials
// means the new gateway has to be validated like new credentials, because it is the connection's credential.
func (c *AppConnection) PlanReroute(method Method, route GatewayRoute, hasCredentials bool) (validatesGatewayAsCredentials bool, err error) {
	changing := c.Route().DiffersFrom(route)
	providerName := c.rec.App.Name()

	if method.needsGateway() && route.IsDirect() {
		if method.AuthenticatesAsGateway {
			return false, errutil.BadRequest("%s Connection '%s' uses the %s method, which authenticates as its gateway. Select another gateway or gateway pool instead of removing it.", providerName, c.rec.Name, method.Name)
		}
		return false, errutil.BadRequest("%s Connection '%s' needs a gateway to reach the service it connects to. Select another gateway or gateway pool instead of removing it.", providerName, c.rec.Name)
	}
	if method.HandsCredentialsToGateway && changing && !route.IsDirect() && !hasCredentials {
		return false, errutil.BadRequest("%s Connection '%s' hands its credentials to its gateway, so moving it to another gateway or gateway pool needs them again. Send the credentials in the same request.", providerName, c.rec.Name)
	}
	return method.AuthenticatesAsGateway && changing, nil
}

// AssertRouteUnchangedIn refuses to save when current, read again under the row lock, is on
// another route than this one was read on.
func (c *AppConnection) AssertRouteUnchangedIn(current *AppConnection) error {
	if c.Route().DiffersFrom(current.Route()) {
		return errutil.BadRequest("%s Connection '%s' moved to another gateway or gateway pool while this update was being saved. Send the update again.", c.rec.App.Name(), c.rec.Name)
	}
	return nil
}

func (c *AppConnection) Rename(name string) {
	c.rec.Name = name
	c.mark(FieldName)
}

// Describe sets or clears (nil) the description.
func (c *AppConnection) Describe(description *string) {
	c.rec.Description = description
	c.mark(FieldDescription)
}

func (c *AppConnection) ReplaceCredentials(encrypted []byte) {
	c.rec.EncryptedCredentials = encrypted
	c.mark(FieldEncryptedCredentials)
}

// ReplaceConfiguration sets or clears (nil) the encrypted configuration.
func (c *AppConnection) ReplaceConfiguration(encrypted []byte) {
	c.rec.EncryptedConfiguration = encrypted
	c.mark(FieldEncryptedConfiguration)
}

// HandCredentialsToPlatform: from here on only Infisical knows the credentials, so they cannot be
// read, replaced or taken back.
func (c *AppConnection) HandCredentialsToPlatform(encrypted []byte) {
	c.ReplaceCredentials(encrypted)
	managed := true
	c.rec.IsPlatformManagedCredentials = &managed
	c.mark(FieldIsPlatformManagedCredentials)
}

func (c *AppConnection) KeepCredentialsUserManaged() error {
	userManaged := false
	if err := c.AssertCredentialsEditable(CredentialsChange{IsPlatformManagedCredentials: &userManaged}); err != nil {
		return err
	}
	c.rec.IsPlatformManagedCredentials = &userManaged
	c.mark(FieldIsPlatformManagedCredentials)
	return nil
}

// EnableAutoRotation and DisableAutoRotation flip whether the rotation schedule, which lives on
// its own row, runs.
func (c *AppConnection) EnableAutoRotation() {
	c.rec.IsAutoRotationEnabled = true
	c.mark(FieldIsAutoRotationEnabled)
}

func (c *AppConnection) DisableAutoRotation() {
	c.rec.IsAutoRotationEnabled = false
	c.mark(FieldIsAutoRotationEnabled)
}

// Reroute writes the requested target and clears the other one even when it already reads nil,
// since the row may be stale. A target the request leaves out keeps whatever another writer stored.
func (c *AppConnection) Reroute(req RequestedRoute) error {
	next, err := c.Route().WithRequested(req)
	if err != nil {
		return err
	}
	if req.Gateway.Set || req.GatewayPool.names() {
		c.rec.GatewayID = next.GatewayID
		c.mark(FieldGatewayID)
	}
	if req.GatewayPool.Set || req.Gateway.names() {
		c.rec.GatewayPoolID = next.GatewayPoolID
		c.mark(FieldGatewayPoolID)
	}
	return nil
}

// Changed reports whether a change since the connection was loaded touched field; the store
// writes only those.
func (c *AppConnection) Changed(field Field) bool { return c.changed[field] }

func (c *AppConnection) mark(field Field) {
	if c.changed == nil {
		c.changed = map[Field]bool{}
	}
	c.changed[field] = true
}
