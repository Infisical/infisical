package service

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/domain/platform/appconnproviders/store"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type CRUDStore interface {
	FindByID(context.Context, uuid.UUID) (*models.Connection, error)
	FindByName(context.Context, uuid.UUID, string, string) (*models.Connection, error)
	List(context.Context, models.App, uuid.UUID, string, bool) ([]*models.Connection, error)
	Create(context.Context, models.Record) (*models.Connection, error)
	Update(context.Context, uuid.UUID, models.Changes) (*models.Connection, error)
	CountInOrgTree(context.Context, uuid.UUID) (int, error)
}

type ScopePermission interface {
	ScopeAbility(context.Context, *auth.Identity, string) (ConnectionAbility, error)
}

type ConnectionAbility interface {
	Assert(action, subject string, fields map[string]any) error
	Can(action, subject string, fields map[string]any) bool
}

type CRUDDeps struct {
	Store      CRUDStore
	Permission ScopePermission
	Cipher     Cipher
	Plan       Plan
	Validator  CredentialValidator
	Projects   ProjectTypes
	Limits     interface {
		GetResourceLimits(context.Context, string) license.ResourceLimits
	}
	Tx pgtx.Runner[store.Store]
	// Platform hands a SQL connection's password to Infisical; nil refuses platform-managed credentials.
	Platform PlatformHandover
}

type PlatformHandover interface {
	TransitionToPlatform(ctx context.Context, app models.App, validated []byte, save func(ctx context.Context, credentials []byte) error) error
}

type ProjectTypes interface {
	ProjectType(context.Context, string) (string, error)
}

type CredentialValidator interface {
	ValidateCredentials(context.Context, models.App, string, map[string]json.RawMessage) ([]byte, error)
}

type CRUD struct{ deps *CRUDDeps }

func NewCRUD(deps *CRUDDeps) *CRUD { return &CRUD{deps: deps} }

type ConnectionView struct {
	Record          models.Record
	Credentials     map[string]json.RawMessage
	CredentialsHash string
}

func permissionAction(action, projectID string) string {
	if projectID != "" && action != "rotate-credentials" {
		return action + "-app-connections"
	}
	return action
}

const connectionSubject = "app-connections"

func connectionFields(id uuid.UUID) map[string]any {
	return map[string]any{"connectionId": id.String()}
}

func (s *CRUD) List(ctx context.Context, actor *auth.Identity, app models.App, projectID string) ([]ConnectionView, error) {
	ability, err := s.deps.Permission.ScopeAbility(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	action := permissionAction("read", projectID)
	if err := ability.Assert(action, connectionSubject, nil); err != nil {
		return nil, err
	}
	connections, err := s.deps.Store.List(ctx, app, actor.OrgID, projectID, false)
	if err != nil {
		return nil, err
	}
	sortConnections(connections)
	result := make([]ConnectionView, 0, len(connections))
	for _, conn := range connections {
		if ability.Can(action, connectionSubject, connectionFields(conn.ID())) {
			view, err := s.reveal(ctx, conn)
			if err != nil {
				return nil, err
			}
			result = append(result, *view)
		}
	}
	return result, nil
}

func (s *CRUD) Available(ctx context.Context, actor *auth.Identity, app models.App, projectID string) ([]models.Record, error) {
	org, err := s.deps.Permission.ScopeAbility(ctx, actor, "")
	if err != nil {
		return nil, err
	}
	result := make([]models.Record, 0)
	for _, scope := range []string{projectID, ""} {
		ability := org
		action := permissionAction("connect", scope)
		if scope != "" {
			ability, err = s.deps.Permission.ScopeAbility(ctx, actor, scope)
			if err != nil {
				return nil, err
			}
			if err := ability.Assert(action, connectionSubject, nil); err != nil {
				return nil, err
			}
		}
		connections, err := s.deps.Store.List(ctx, app, actor.OrgID, scope, true)
		if err != nil {
			return nil, err
		}
		for _, conn := range connections {
			if ability.Can(action, connectionSubject, connectionFields(conn.ID())) {
				result = append(result, conn.Record())
			}
		}
		if scope == "" {
			break
		}
	}
	slices.SortStableFunc(result, func(a, b models.Record) int {
		return strings.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name))
	})
	return result, nil
}

func sortConnections(connections []*models.Connection) {
	slices.SortStableFunc(connections, func(a, b *models.Connection) int {
		return strings.Compare(strings.ToLower(a.Record().Name), strings.ToLower(b.Record().Name))
	})
}

func (s *CRUD) visible(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Connection, error) {
	conn, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if conn == nil || !conn.IsVisibleIn(actor.OrgID) {
		return nil, errutil.NotFound("Could not find App Connection with ID %s", id)
	}
	return conn, nil
}

func (s *CRUD) assert(ctx context.Context, actor *auth.Identity, action string, conn *models.Connection) error {
	var projectID string
	if id := conn.ProjectID(); id != nil {
		projectID = *id
	}
	ability, err := s.deps.Permission.ScopeAbility(ctx, actor, projectID)
	if err != nil {
		return err
	}
	return ability.Assert(permissionAction(action, projectID), connectionSubject, connectionFields(conn.ID()))
}

func (s *CRUD) Get(ctx context.Context, actor *auth.Identity, app models.App, id uuid.UUID) (*ConnectionView, error) {
	conn, err := s.visible(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	if err := s.assert(ctx, actor, "read", conn); err != nil {
		return nil, err
	}
	if err := assertProvider(conn, app); err != nil {
		return nil, err
	}
	return s.reveal(ctx, conn)
}

func (s *CRUD) GetByName(ctx context.Context, actor *auth.Identity, app models.App, projectID, name string) (*ConnectionView, error) {
	conn, err := s.deps.Store.FindByName(ctx, actor.OrgID, projectID, name)
	if err != nil {
		return nil, err
	}
	if conn == nil {
		scope := "organization"
		if projectID != "" {
			scope = "project"
		}
		return nil, errutil.NotFound("Could not find App Connection with name %s in %s scope.", name, scope)
	}
	if err := s.assert(ctx, actor, "read", conn); err != nil {
		return nil, err
	}
	if conn.App() != app {
		return nil, errutil.BadRequest("App Connection with name %s is not for App %q", name, app)
	}
	return s.reveal(ctx, conn)
}

func assertProvider(conn *models.Connection, app models.App) error {
	if conn.App() != app {
		return errutil.BadRequest("App Connection with ID %s is not for App %q", conn.ID(), app)
	}
	return nil
}

func (s *CRUD) reveal(ctx context.Context, conn *models.Connection) (*ConnectionView, error) {
	raw, err := s.deps.Cipher.Decrypt(ctx, conn.OrgID(), conn.ProjectID(), conn.EncryptedCredentials())
	if err != nil {
		return nil, err
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		return nil, errutil.InternalServer("Unable to read App Connection credentials").WithErrf("%w", err)
	}
	rec := conn.Record()
	sanitized := make(map[string]json.RawMessage)
	for _, key := range strings.Fields(publicCredentialFields(rec.App, rec.Method)) {
		if value, ok := fields[key]; ok {
			sanitized[key] = value
		}
	}
	return &ConnectionView{Record: rec, Credentials: sanitized, CredentialsHash: conn.CredentialsHash()}, nil
}

func (s *CRUD) Rotate(ctx context.Context, actor *auth.Identity, app models.App, id uuid.UUID) error {
	if err := requireSupportedProvider(app); err != nil {
		return err
	}
	conn, err := s.visible(ctx, actor, id)
	if err != nil {
		return err
	}
	if err := assertProvider(conn, app); err != nil {
		return err
	}
	if err := s.assert(ctx, actor, "rotate-credentials", conn); err != nil {
		return err
	}
	return errutil.NotImplemented("Credential rotation is not available for %s", app.Name()).WithShownMessage()
}

func (s *CRUD) Delete(ctx context.Context, actor *auth.Identity, app models.App, id uuid.UUID) (*ConnectionView, error) {
	conn, err := s.visible(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	if err := s.assert(ctx, actor, "delete", conn); err != nil {
		return nil, err
	}
	if err := assertProvider(conn, app); err != nil {
		return nil, err
	}
	var deleted *models.Connection
	if err := s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		if err := st.Lock(ctx, id); err != nil {
			return err
		}
		if err := st.DeleteRefusal(ctx, app, id); err != nil {
			return err
		}
		var err error
		deleted, err = st.Delete(ctx, id)
		return err
	}); err != nil {
		return nil, err
	}
	if deleted == nil {
		return nil, errutil.NotFound("Could not find App Connection with ID %s", id)
	}
	return s.reveal(ctx, deleted)
}

type Create struct {
	App                     models.App
	Name, Method, ProjectID string
	Description             *string
	Credentials             map[string]json.RawMessage
	PlatformManaged         bool
	Advanced                bool
}

func (s *CRUD) Create(ctx context.Context, actor *auth.Identity, req Create) (*ConnectionView, error) {
	app, projectID := req.App, req.ProjectID
	if err := requireSupportedProvider(app); err != nil {
		return nil, err
	}
	ability, err := s.deps.Permission.ScopeAbility(ctx, actor, "")
	if err != nil {
		return nil, err
	}
	if projectID != "" {
		projectType, err := s.deps.Projects.ProjectType(ctx, projectID)
		if err != nil {
			return nil, err
		}
		ability, err = s.deps.Permission.ScopeAbility(ctx, actor, projectID)
		if err != nil {
			return nil, err
		}
		if err := ability.Assert(permissionAction("create", projectID), connectionSubject, nil); err != nil {
			return nil, err
		}
		if projectType == "agent-vault" {
			return nil, errutil.BadRequest("%s Connections can't be used in this project. It supports: AWS.", app.Name())
		}
	} else if err := ability.Assert(permissionAction("create", ""), connectionSubject, nil); err != nil {
		return nil, err
	}
	if err := s.assertPlan(ctx, actor, app, "create"); err != nil {
		return nil, err
	}
	if req.Advanced {
		return nil, errutil.NotImplemented("App Connection gateway, configuration and rotation support is not available").WithShownMessage()
	}
	limits := s.deps.Limits.GetResourceLimits(ctx, actor.OrgID.String())
	if limits.Max(license.ResourceAppConnectionsPerOrg) != nil {
		used, err := s.deps.Store.CountInOrgTree(ctx, actor.OrgID)
		if err != nil {
			return nil, err
		}
		if err := limits.AssertWithin(license.ResourceAppConnectionsPerOrg, used, 1, func(max int) string {
			return fmt.Sprintf("Your organization and its sub-organizations already have the maximum of %d app connections. Delete app connections you no longer use before creating another.", max)
		}); err != nil {
			return nil, err
		}
	}
	plain, err := s.deps.Validator.ValidateCredentials(ctx, app, req.Method, req.Credentials)
	if err != nil {
		return nil, err
	}
	var scope *string
	if projectID != "" {
		scope = &projectID
	}
	var conn *models.Connection
	createConnection := func(ctx context.Context, credentials []byte) error {
		encrypted, err := s.deps.Cipher.Encrypt(ctx, actor.OrgID, scope, credentials)
		if err != nil {
			return err
		}
		managed := req.PlatformManaged
		conn, err = s.deps.Store.Create(ctx, models.Record{App: app, Name: req.Name, Method: req.Method, Description: req.Description,
			OrgID: actor.OrgID, ProjectID: scope, EncryptedCredentials: encrypted, PlatformManaged: &managed})
		return err
	}
	switch {
	case !req.PlatformManaged:
		err = createConnection(ctx, plain)
	case s.deps.Platform == nil:
		err = errutil.NotImplemented("Platform managed credentials are not available").WithShownMessage()
	default:
		err = s.deps.Platform.TransitionToPlatform(ctx, app, plain, createConnection)
	}
	if err != nil {
		return nil, err
	}
	return s.reveal(ctx, conn)
}

func (s *CRUD) assertPlan(ctx context.Context, actor *auth.Identity, app models.App, action string) error {
	if !app.RequiresEnterprisePlan() {
		return nil
	}
	onPlan, err := s.deps.Plan.HasEnterpriseAppConnections(ctx, actor.OrgID)
	if err != nil {
		return err
	}
	if !onPlan {
		return errutil.BadRequest("Failed to %s app connection due to plan restriction. Upgrade plan to access enterprise app connections.", action)
	}
	return nil
}

type Update struct {
	Name        *string
	Description **string
	Credentials map[string]json.RawMessage
	Advanced    bool
}

func (s *CRUD) Update(ctx context.Context, actor *auth.Identity, app models.App, id uuid.UUID, req Update) (*ConnectionView, error) {
	if err := requireSupportedProvider(app); err != nil {
		return nil, err
	}
	conn, err := s.visible(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	if err := s.assertPlan(ctx, actor, conn.App(), "update"); err != nil {
		return nil, err
	}
	if _, err := s.deps.Permission.ScopeAbility(ctx, actor, ""); err != nil {
		return nil, err
	}
	if err := s.assert(ctx, actor, "edit", conn); err != nil {
		return nil, err
	}
	if err := assertProvider(conn, app); err != nil {
		return nil, err
	}
	rec := conn.Record()
	if req.Advanced || rec.AutoRotation {
		return nil, errutil.NotImplemented("App Connection gateway, configuration and rotation support is not available").WithShownMessage()
	}
	changes := models.Changes{Name: req.Name, Description: req.Description}
	if req.Credentials != nil {
		if rec.GatewayID != nil || rec.GatewayPoolID != nil || (rec.PlatformManaged != nil && *rec.PlatformManaged) {
			return nil, errutil.NotImplemented("App Connection gateway and managed credential validation is not available").WithShownMessage()
		}
		plain, err := s.deps.Validator.ValidateCredentials(ctx, app, rec.Method, req.Credentials)
		if err != nil {
			return nil, err
		}
		changes.EncryptedCredentials, err = s.deps.Cipher.Encrypt(ctx, conn.OrgID(), conn.ProjectID(), plain)
		if err != nil {
			return nil, err
		}
	}
	updated, err := s.deps.Store.Update(ctx, id, changes)
	if err != nil {
		return nil, err
	}
	if updated == nil {
		return nil, errutil.NotFound("Could not find App Connection with ID %s", id)
	}
	return s.reveal(ctx, updated)
}

func publicCredentialFields(app models.App, method string) string {
	return publicCredentials[fmt.Sprintf("%s/%s", app, method)]
}
