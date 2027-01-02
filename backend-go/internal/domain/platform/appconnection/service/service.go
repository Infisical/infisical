package service

import (
	"context"
	"fmt"
	"sort"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/registry"
	"github.com/infisical/api/internal/domain/platform/appconnection/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const pendingDCVRequestsShown = 3

const gatewayPlanMessage = "Your current plan does not support gateway usage with app connections. Please upgrade your plan or contact Infisical Sales for assistance."

func notFound(connectionID uuid.UUID) error {
	return errutil.NotFound("Could not find App Connection with ID %s", connectionID)
}

// getVisible runs before any permission or provider check, so a connection outside the org or
// the route's project looks just like a missing one.
func (s *Service) getVisible(ctx context.Context, actor *auth.Identity, connectionID uuid.UUID, projectScope string) (*models.AppConnection, error) {
	connection, err := s.deps.Store.FindByID(ctx, connectionID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if connection == nil || !connection.IsVisibleIn(actor.OrgID, projectScope) {
		return nil, notFound(connectionID)
	}
	return connection, nil
}

// checkerFor resolves the permission a connection answers to: its project's, or its organization's.
// Pass org when the caller already loaded the connection's organization permission.
func (s *Service) checkerFor(ctx context.Context, actor *auth.Identity, scope models.Scope, org Checker) (Checker, error) {
	return connectionChecker(ctx, s.deps.Permission, actor, scope, org)
}

func connectionChecker(ctx context.Context, permission Permission, actor *auth.Identity, scope models.Scope, org Checker) (Checker, error) {
	if scope.ProjectID != "" {
		return permission.Project(ctx, actor, scope.ProjectID)
	}
	if org != nil {
		return org, nil
	}
	return permission.Org(ctx, actor, scope.OrgID)
}

func (s *Service) assert(ctx context.Context, actor *auth.Identity, action Action, connection *models.AppConnection, org Checker) error {
	checker, err := s.checkerFor(ctx, actor, connection.Scope(), org)
	if err != nil {
		return err
	}
	return checker.Assert(action, connection.ID().String())
}

func (s *Service) enterpriseAppCheck(ctx context.Context, provider models.Provider, orgID uuid.UUID, refusal string) error {
	if !provider.RequiresEnterprisePlan() {
		return nil
	}
	features, err := s.deps.Plan.Features(ctx, orgID)
	if err != nil {
		return err
	}
	if !features.EnterpriseAppConnections {
		return errutil.BadRequest("%s", refusal)
	}
	return nil
}

// List returns the connections the actor may read in the project, or in the organization when
// projectID is empty, sorted by name. An empty provider lists every provider.
func (s *Service) List(ctx context.Context, actor *auth.Identity, provider models.Provider, projectID string) ([]*models.Revealed, error) {
	var checker Checker
	var err error
	scope := store.ListScope{OrgID: actor.OrgID}
	if projectID != "" {
		checker, err = s.deps.Permission.Project(ctx, actor, projectID)
		scope = store.ListScope{ProjectID: projectID}
	} else {
		checker, err = s.deps.Permission.Org(ctx, actor, actor.OrgID)
	}
	if err != nil {
		return nil, err
	}
	if err := checker.Assert(ActionRead, ""); err != nil {
		return nil, err
	}
	listings, err := s.deps.Store.ListWithDetails(ctx, scope, provider)
	if err != nil {
		return nil, err
	}
	readable := listings[:0]
	for _, listing := range listings {
		if checker.Can(ActionRead, listing.Connection.ID().String()) {
			readable = append(readable, listing)
		}
	}
	sort.SliceStable(readable, func(i, j int) bool {
		return strings.ToLower(readable[i].Connection.Name()) < strings.ToLower(readable[j].Connection.Name())
	})
	connections := make([]*models.Revealed, len(readable))
	for i, listing := range readable {
		revealed, err := s.revealListing(ctx, listing)
		if err != nil {
			return nil, err
		}
		connections[i] = s.withFederatedCredential(revealed)
	}
	return connections, nil
}

// FindByID returns one connection. projectScope, when set, binds the lookup to one project (for
// routes that belong to a project the caller never names).
func (s *Service) FindByID(ctx context.Context, actor *auth.Identity, provider models.Provider, connectionID uuid.UUID, projectScope string) (*models.Revealed, error) {
	connection, err := s.getVisible(ctx, actor, connectionID, projectScope)
	if err != nil {
		return nil, err
	}
	if err := s.assert(ctx, actor, ActionRead, connection, nil); err != nil {
		return nil, err
	}
	if err := connection.AssertProvider(provider); err != nil {
		return nil, err
	}
	return s.revealForUser(ctx, connection)
}

func (s *Service) FindByName(ctx context.Context, actor *auth.Identity, provider models.Provider, name, projectID string) (*models.Revealed, error) {
	connection, err := s.deps.Store.FindByName(ctx, name, actor.OrgID, projectID)
	if err != nil {
		return nil, err
	}
	if connection == nil {
		scope := "organization"
		if projectID != "" {
			scope = "project"
		}
		return nil, errutil.NotFound("Could not find App Connection with name %s in %s scope.", name, scope)
	}
	if err := s.assert(ctx, actor, ActionRead, connection, nil); err != nil {
		return nil, err
	}
	if connection.Provider() != provider {
		return nil, errutil.BadRequest(`App Connection with name %s is not for App "%s"`, name, provider)
	}
	return s.revealForUser(ctx, connection)
}

func (s *Service) revealForUser(ctx context.Context, connection *models.AppConnection) (*models.Revealed, error) {
	revealed, err := s.reveal(ctx, connection)
	if err != nil {
		return nil, err
	}
	return s.withFederatedCredential(revealed), nil
}

type CreateInput struct {
	Name                         string
	Description                  *string
	App                          models.Provider
	Method                       string
	Credentials                  models.Credentials
	Configuration                map[string]any
	IsPlatformManagedCredentials bool
	GatewayID                    *uuid.UUID
	GatewayPoolID                *uuid.UUID
	ProjectID                    string
	IsAutoRotationEnabled        bool
	Rotation                     *models.RotationScheduleChange
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, in *CreateInput) (*models.Revealed, error) {
	if err := registry.WriteError(in.App); err != nil {
		return nil, err
	}
	route, err := models.NewGatewayRoute(in.GatewayID, in.GatewayPoolID)
	if err != nil {
		return nil, err
	}
	definition, ok := registry.Get(in.App)
	if !ok {
		return nil, errutil.NotImplemented("%s Connections are not available in this server yet", in.App.Name())
	}
	method := registry.MethodOf(in.App, in.Method)
	if err := method.AssertRoutable(route); err != nil {
		return nil, err
	}

	orgPermission, err := s.deps.Permission.Org(ctx, actor, actor.OrgID)
	if err != nil {
		return nil, err
	}
	var projectType models.ProjectType
	if in.ProjectID != "" {
		found := false
		if projectType, found, err = s.deps.Projects.FindProjectType(ctx, in.ProjectID); err != nil {
			return nil, err
		} else if !found {
			return nil, errutil.NotFound("Project with ID '%s' not found", in.ProjectID)
		}
		projectPermission, err := s.deps.Permission.Project(ctx, actor, in.ProjectID)
		if err != nil {
			return nil, err
		}
		if err := projectPermission.Assert(ActionCreate, ""); err != nil {
			return nil, err
		}
		if s.deps.Catalog.RefusesOnCreate(in.App, projectType) {
			supported, err := s.optionNames(ctx, projectType)
			if err != nil {
				return nil, err
			}
			return nil, errutil.BadRequest("%s Connections can't be used in this project. It supports: %s.", in.App.Name(), strings.Join(supported, ", "))
		}
	} else if err := orgPermission.Assert(ActionCreate, ""); err != nil {
		return nil, err
	}

	if in.GatewayID != nil {
		if err := s.assertPlanAllowsGateways(ctx, actor.OrgID); err != nil {
			return nil, err
		}
		if err := orgPermission.AssertAttachGateways(); err != nil {
			return nil, err
		}
		if err := s.deps.Gateways.AssertAttachable(ctx, *in.GatewayID, actor.OrgID); err != nil {
			return nil, err
		}
	}
	if in.GatewayPoolID != nil {
		if err := s.deps.Gateways.AssertPoolAttachable(ctx, actor, *in.GatewayPoolID, actor.OrgID); err != nil {
			return nil, err
		}
	}

	if err := s.enterpriseAppCheck(ctx, in.App, actor.OrgID,
		"Failed to create app connection due to plan restriction. Upgrade plan to access enterprise app connections."); err != nil {
		return nil, err
	}

	if in.ProjectID != "" {
		if gitHubAppID, picked := method.GitHubAppID(in.Credentials); picked {
			if err := s.assertMayUseGitHubApp(ctx, gitHubAppID, actor.OrgID, orgPermission); err != nil {
				return nil, err
			}
		}
	}

	// Before validation: platform managed credentials create something at the provider, and a
	// refusal later would orphan it.
	rootOrgID := actor.RootOrgID
	if rootOrgID == uuid.Nil {
		rootOrgID = actor.OrgID
	}
	err = s.deps.Plan.AssertAppConnectionsWithin(ctx, actor.OrgID,
		func(ctx context.Context) (int, error) { return s.deps.Store.CountInOrgTree(ctx, rootOrgID) },
		func(limit int) string {
			return fmt.Sprintf("Your organization and its sub-organizations already have the maximum of %d app connections. Delete app connections you no longer use before creating another.", limit)
		})
	if err != nil {
		return nil, err
	}
	if in.IsPlatformManagedCredentials && definition.TransitionToPlatform == nil {
		return nil, errutil.BadRequest("%s Connections do not support platform managed credentials.", in.App.Name())
	}

	scope := models.Scope{OrgID: actor.OrgID, ProjectID: in.ProjectID}
	config := &registry.ValidateInput{
		App: in.App, Method: in.Method, Credentials: in.Credentials, OrgID: actor.OrgID, ProjectID: in.ProjectID,
		ProjectType: projectType, Version: models.CurrentVersion,
	}
	validated, validationGatewayID, err := s.validate(ctx, definition, config, route)
	if err != nil {
		return nil, err
	}

	var encryptedConfiguration []byte
	if in.Configuration != nil {
		if encryptedConfiguration, err = s.encryptJSON(ctx, scope, in.Configuration); err != nil {
			return nil, err
		}
	}

	var created *models.AppConnection
	insert := func(ctx context.Context, credentials models.Credentials) error {
		// Sealed before the transaction: it may reach the KMS, which must not happen while a connection is held.
		encryptedCredentials, err := s.encryptJSON(ctx, scope, credentials)
		if err != nil {
			return err
		}
		connection, err := models.New(models.NewInput{
			Name: in.Name, Description: in.Description, Provider: in.App, Method: in.Method, Scope: scope, Route: route,
			EncryptedCredentials: encryptedCredentials, EncryptedConfiguration: encryptedConfiguration,
			IsPlatformManagedCredentials: in.IsPlatformManagedCredentials, IsAutoRotationEnabled: in.IsAutoRotationEnabled,
		})
		if err != nil {
			return err
		}
		var rotation *preparedRotation
		if in.IsAutoRotationEnabled && in.Rotation != nil {
			schedule, err := completeSchedule(in.Rotation)
			if err != nil {
				return err
			}
			rotation, err = s.prepareRotation(ctx, connection, method.RotationStrategy, schedule, credentials)
			if err != nil {
				return err
			}
		}
		return s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
			if created, err = st.Connections.Insert(ctx, connection); err != nil {
				return err
			}
			if rotation != nil {
				rotated := models.Restore(created.Record())
				rotated.ReplaceCredentials(rotation.encryptedCredentials)
				if saved, err := st.Connections.Save(ctx, rotated, nil); err != nil {
					return err
				} else if saved == nil {
					return notFound(created.ID())
				}
				if _, err := st.Rotations.Insert(ctx, rotation.rotation); err != nil {
					return err
				}
				if rotation.afterCommit != nil {
					tx.AfterCommit(rotation.afterCommit)
				}
			}
			if method.UsesGitHubApp {
				return st.Connections.LinkGitHubApp(ctx, created.ID(), gitHubAppUUID(method, credentials))
			}
			return nil
		})
	}

	if in.IsPlatformManagedCredentials {
		config.Credentials, config.GatewayID = validated, validationGatewayID
		err = definition.TransitionToPlatform(ctx, s.deps.Providers, config, insert)
	} else {
		err = insert(ctx, validated)
	}
	if err != nil {
		return nil, err
	}

	rec := created.Record()
	return s.withFederatedCredential(&models.Revealed{
		Record: rec, Credentials: validated, Configuration: in.Configuration,
		CredentialsHash: hashEncryptedCredentials(rec.EncryptedCredentials),
	}), nil
}

func gitHubAppUUID(method models.Method, credentials models.Credentials) *uuid.UUID {
	raw, picked := method.GitHubAppID(credentials)
	if !picked {
		return nil
	}
	id, err := uuid.Parse(raw)
	if err != nil {
		return nil
	}
	return &id
}

func (s *Service) optionNames(ctx context.Context, projectType models.ProjectType) ([]string, error) {
	env, err := s.deps.Providers.Env(ctx)
	if err != nil {
		return nil, err
	}
	options := registry.Options(env, s.deps.Catalog, projectType)
	names := make([]string, len(options))
	for i, option := range options {
		names[i], _ = option["name"].(string)
	}
	return names, nil
}

func (s *Service) assertPlanAllowsGateways(ctx context.Context, orgID uuid.UUID) error {
	features, err := s.deps.Plan.Features(ctx, orgID)
	if err != nil {
		return err
	}
	if !features.Gateway {
		return errutil.BadRequest("%s", gatewayPlanMessage)
	}
	return nil
}

// assertMayUseGitHubApp: in a project, only actors who can connect org connections may use an org
// GitHub App. Everyone else gets the project's own apps and the instance's shared one.
func (s *Service) assertMayUseGitHubApp(ctx context.Context, gitHubAppID string, orgID uuid.UUID, orgPermission Checker) error {
	isOrgApp, err := s.deps.GitHubApps.IsOrgApp(ctx, gitHubAppID, orgID)
	if err != nil {
		return err
	}
	if isOrgApp {
		return orgPermission.Assert(ActionConnect, "")
	}
	return nil
}

// validate checks the credentials against the provider, through the route's gateway when it has one.
func (s *Service) validate(ctx context.Context, definition *registry.Definition, config *registry.ValidateInput, route models.GatewayRoute) (models.Credentials, *uuid.UUID, error) {
	var validated models.Credentials
	run := func(ctx context.Context, gatewayID *uuid.UUID) error {
		attempt := *config
		attempt.GatewayID = gatewayID
		credentials, err := definition.Validate(ctx, s.deps.Providers, &attempt)
		validated = credentials
		return err
	}
	if route.GatewayPoolID != nil {
		gatewayID, err := s.deps.Gateways.RunWithPoolFailover(ctx, *route.GatewayPoolID, registry.MethodOf(config.App, config.Method),
			func(ctx context.Context, gatewayID uuid.UUID) error { return run(ctx, &gatewayID) })
		if err != nil {
			return nil, nil, err
		}
		return validated, &gatewayID, nil
	}
	if err := run(ctx, route.GatewayID); err != nil {
		return nil, nil, err
	}
	return validated, route.GatewayID, nil
}

type UpdateInput struct {
	ConnectionID uuid.UUID
	// Name is nil when the request leaves the name alone.
	Name *string
	// Description is only read when SetDescription is true; nil then clears it.
	SetDescription bool
	Description    *string
	// Credentials is nil when the request sends none.
	Credentials models.Credentials
	// Configuration is only read when SetConfiguration is true; nil then clears it.
	SetConfiguration             bool
	Configuration                map[string]any
	IsPlatformManagedCredentials *bool
	Route                        models.RequestedRoute
	IsAutoRotationEnabled        *bool
	Rotation                     *models.RotationScheduleChange
}

func (s *Service) Update(ctx context.Context, actor *auth.Identity, app models.Provider, in *UpdateInput, projectScope string) (*models.Revealed, error) {
	if err := registry.WriteError(app); err != nil {
		return nil, err
	}
	if err := in.Route.AssertSingleTarget(); err != nil {
		return nil, err
	}
	connection, err := s.getVisible(ctx, actor, in.ConnectionID, projectScope)
	if err != nil {
		return nil, err
	}
	if err := s.enterpriseAppCheck(ctx, connection.Provider(), actor.OrgID,
		"Failed to update app connection due to plan restriction. Upgrade plan to access enterprise app connections."); err != nil {
		return nil, err
	}
	orgPermission, err := s.deps.Permission.Org(ctx, actor, connection.OrgID())
	if err != nil {
		return nil, err
	}
	if err := s.assert(ctx, actor, ActionEdit, connection, orgPermission); err != nil {
		return nil, err
	}
	if err := connection.AssertProvider(app); err != nil {
		return nil, err
	}
	if err := registry.WriteError(connection.Provider()); err != nil {
		return nil, err
	}

	currentRoute := connection.Route()
	if in.Route.Gateway.Set && !sameID(in.Route.Gateway.ID, currentRoute.GatewayID) {
		if err := orgPermission.AssertAttachGateways(); err != nil {
			return nil, err
		}
		if in.Route.Gateway.ID != nil {
			if err := s.assertPlanAllowsGateways(ctx, actor.OrgID); err != nil {
				return nil, err
			}
			if err := s.deps.Gateways.AssertAttachable(ctx, *in.Route.Gateway.ID, actor.OrgID); err != nil {
				return nil, err
			}
		}
	}
	route, err := currentRoute.WithRequested(in.Route)
	if err != nil {
		return nil, err
	}
	if route.GatewayPoolID != nil && in.Route.GatewayPool.ID != nil && !sameID(in.Route.GatewayPool.ID, currentRoute.GatewayPoolID) {
		if err := s.deps.Gateways.AssertPoolAttachable(ctx, actor, *route.GatewayPoolID, actor.OrgID); err != nil {
			return nil, err
		}
	}

	change := models.CredentialsChange{HasCredentials: in.Credentials != nil, IsPlatformManagedCredentials: in.IsPlatformManagedCredentials}
	if err := connection.AssertCredentialsEditable(change); err != nil {
		return nil, err
	}

	method := registry.MethodOf(connection.Provider(), connection.Method())
	validatesGatewayAsCredentials, err := connection.PlanReroute(method, route, in.Credentials != nil)
	if err != nil {
		return nil, err
	}
	credentialsInput := in.Credentials
	if validatesGatewayAsCredentials && credentialsInput == nil {
		credentialsInput = models.Credentials{}
	}

	definition, registered := registry.Get(connection.Provider())
	var updatedCredentials models.Credentials
	validationGatewayID := route.GatewayID
	if credentialsInput != nil {
		if !registered {
			return nil, errutil.NotImplemented("%s Connections are not available in this server yet", connection.Provider().Name())
		}
		updatedCredentials, validationGatewayID, err = s.validateUpdatedCredentials(ctx, actor, connection, definition, method, in.Credentials, credentialsInput, route, orgPermission)
		if err != nil {
			return nil, err
		}
	}

	existing, err := s.findRotation(ctx, connection.ID())
	if err != nil {
		return nil, err
	}
	change.HasCredentials = updatedCredentials != nil
	if err := models.AssertCredentialsForPlatform(change); err != nil {
		return nil, err
	}
	platformManaged := in.IsPlatformManagedCredentials != nil && *in.IsPlatformManagedCredentials
	if platformManaged && (!registered || definition.TransitionToPlatform == nil) {
		return nil, errutil.BadRequest("%s Connections do not support platform managed credentials.", connection.Provider().Name())
	}
	rotationChange, err := models.PlanRotationChange(in.Credentials != nil, in.IsAutoRotationEnabled, in.Rotation, existing)
	if err != nil {
		return nil, err
	}

	var encryptedConfiguration []byte
	if in.SetConfiguration && in.Configuration != nil {
		if encryptedConfiguration, err = s.encryptJSON(ctx, connection.Scope(), in.Configuration); err != nil {
			return nil, err
		}
	}

	asRead := models.Restore(connection.Record())
	var saved *models.AppConnection
	save := func(ctx context.Context, credentials models.Credentials) error {
		if credentials != nil {
			encrypted, err := s.encryptJSON(ctx, connection.Scope(), credentials)
			if err != nil {
				return err
			}
			if platformManaged {
				connection.HandCredentialsToPlatform(encrypted)
			} else {
				connection.ReplaceCredentials(encrypted)
			}
		}
		if in.SetConfiguration {
			connection.ReplaceConfiguration(encryptedConfiguration)
		}
		if err := connection.Reroute(in.Route); err != nil {
			return err
		}
		if in.Name != nil {
			connection.Rename(*in.Name)
		}
		if in.SetDescription {
			connection.Describe(in.Description)
		}
		if in.IsPlatformManagedCredentials != nil && !*in.IsPlatformManagedCredentials {
			if err := connection.KeepCredentialsUserManaged(); err != nil {
				return err
			}
		}
		nextRotation := existing
		var afterCommit func(context.Context)
		var expected []byte
		now := rotationNow()
		if existing != nil && in.Credentials != nil {
			nextRotation.Pause()
			connection.DisableAutoRotation()
		}
		response := connection.Record()
		switch rotationChange.Kind {
		case models.RotationNone:
		case models.RotationPause:
			nextRotation.Pause()
			connection.DisableAutoRotation()
		case models.RotationResume:
			if err := nextRotation.Resume(rotationChange.Schedule, now, s.deps.Rotation.Timing); err != nil {
				return err
			}
			connection.EnableAutoRotation()
		case models.RotationReschedule:
			if err := nextRotation.Reschedule(rotationChange.Schedule, now, s.deps.Rotation.Timing); err != nil {
				return err
			}
		case models.RotationCreate:
			schedule, err := completeSchedule(&rotationChange.Schedule)
			if err != nil {
				return err
			}
			current, err := s.decryptCredentials(ctx, connection)
			if err != nil {
				return err
			}
			rotation, err := s.prepareRotation(ctx, connection, method.RotationStrategy, schedule, current)
			if err != nil {
				return err
			}
			nextRotation, afterCommit = rotation.rotation, rotation.afterCommit
			expected = asRead.EncryptedCredentials()
			connection.ReplaceCredentials(rotation.encryptedCredentials)
			connection.EnableAutoRotation()
		}
		return s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
			if method.HandsCredentialsToGateway {
				if err := st.Connections.LockForUpdate(ctx, in.ConnectionID); err != nil {
					return err
				}
				// The primary, inside the transaction: it must see the row the lock just pinned.
				current, err := st.Connections.FindByID(ctx, in.ConnectionID, pgtx.Primary)
				if err != nil {
					return err
				}
				if current == nil {
					return notFound(in.ConnectionID)
				}
				if err := asRead.AssertRouteUnchangedIn(current); err != nil {
					return err
				}
			}
			if saved, err = st.Connections.Save(ctx, connection, expected); err != nil {
				return err
			}
			if saved == nil {
				if expected != nil {
					return errutil.Conflict("App connection credentials changed during rotation")
				}
				return notFound(in.ConnectionID)
			}
			if nextRotation != nil {
				if rotationChange.Kind == models.RotationCreate {
					if _, err := st.Rotations.Insert(ctx, nextRotation); err != nil {
						return err
					}
					if afterCommit != nil {
						tx.AfterCommit(afterCommit)
					}
				} else if err := st.Rotations.Save(ctx, nextRotation); err != nil {
					return err
				}
			}
			if credentials != nil && method.UsesGitHubApp {
				if err := st.Connections.LinkGitHubApp(ctx, in.ConnectionID, gitHubAppUUID(method, credentials)); err != nil {
					return err
				}
			}
			// The TS update returns the connection saved before applying the rotation change.
			if rotationChange.Kind == models.RotationCreate || rotationChange.Kind == models.RotationResume || rotationChange.Kind == models.RotationPause {
				record := saved.Record()
				record.IsAutoRotationEnabled = response.IsAutoRotationEnabled
				if rotationChange.Kind == models.RotationCreate {
					record.EncryptedCredentials = response.EncryptedCredentials
				}
				saved = models.Restore(record)
			}
			return nil
		})
	}

	if platformManaged {
		config := &registry.ValidateInput{
			App: app, Method: connection.Method(), Credentials: updatedCredentials, OrgID: actor.OrgID, GatewayID: validationGatewayID,
		}
		err = definition.TransitionToPlatform(ctx, s.deps.Providers, config, save)
	} else {
		err = save(ctx, updatedCredentials)
	}
	if err != nil {
		return nil, err
	}
	return s.revealForUser(ctx, saved)
}

func sameID(a, b *uuid.UUID) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

func (s *Service) validateUpdatedCredentials(
	ctx context.Context, actor *auth.Identity, connection *models.AppConnection, definition *registry.Definition, method models.Method,
	requested, input models.Credentials, route models.GatewayRoute, orgPermission Checker,
) (models.Credentials, *uuid.UUID, error) {
	// Only when an app is explicitly picked, so existing connections (no gitHubAppId) stay editable.
	if method.UsesGitHubApp && connection.ProjectID() != "" {
		if gitHubAppID, picked := method.GitHubAppID(requested); picked {
			if err := s.assertMayUseGitHubApp(ctx, gitHubAppID, actor.OrgID, orgPermission); err != nil {
				return nil, nil, err
			}
		}
	}
	toValidate := input
	if _, sent := input["gitHubAppId"]; method.UsesGitHubApp && !sent {
		existing, err := s.decryptCredentials(ctx, connection)
		if err != nil {
			return nil, nil, err
		}
		if existingID, picked := method.GitHubAppID(existing); picked {
			toValidate = make(models.Credentials, len(input)+1)
			for key, value := range input {
				toValidate[key] = value
			}
			toValidate["gitHubAppId"] = existingID
		}
	}
	if _, fits := definition.FitsMethod(connection.Method(), toValidate); !fits {
		return nil, nil, errutil.BadRequest("Invalid credential format for %s Connection with method %s", connection.Provider().Name(), method.Name)
	}

	var projectType models.ProjectType
	if connection.ProjectID() != "" {
		var err error
		if projectType, _, err = s.deps.Projects.FindProjectType(ctx, connection.ProjectID()); err != nil {
			return nil, nil, err
		}
	}
	validated, gatewayID, err := s.validate(ctx, definition, &registry.ValidateInput{
		App: connection.Provider(), Method: connection.Method(), Credentials: toValidate, OrgID: actor.OrgID,
		ProjectID: connection.ProjectID(), ProjectType: projectType, Version: connection.Version(),
		ConnectionID: connection.ID(), ConnectionName: connection.Name(),
	}, route)
	if err != nil {
		return nil, nil, err
	}
	if validated == nil {
		return nil, nil, errutil.BadRequest("Unable to validate connection - check credentials")
	}
	if method.IsBoundToExternalAccount() {
		existing, err := s.decryptCredentials(ctx, connection)
		if err != nil {
			return nil, nil, err
		}
		if err := method.AssertSameExternalAccount(existing, validated); err != nil {
			return nil, nil, err
		}
	}
	return validated, gatewayID, nil
}

// Delete leaves the GitHub installation and App alone: other connections reuse them and they are
// managed elsewhere.
func (s *Service) Delete(ctx context.Context, actor *auth.Identity, provider models.Provider, connectionID uuid.UUID, projectScope string) (*models.Revealed, error) {
	connection, err := s.getVisible(ctx, actor, connectionID, projectScope)
	if err != nil {
		return nil, err
	}
	if err := s.assert(ctx, actor, ActionDelete, connection, nil); err != nil {
		return nil, err
	}
	if err := connection.AssertProvider(provider); err != nil {
		return nil, err
	}

	var deleted *models.AppConnection
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.Connections.LockForUpdate(ctx, connectionID); err != nil {
			return err
		}
		if err := assertUnused(ctx, st.Usage, provider, connection.ID()); err != nil {
			return err
		}
		deleted, err = st.Connections.Delete(ctx, connection.ID())
		return err
	})
	if err != nil {
		return nil, err
	}
	if deleted == nil {
		return nil, notFound(connectionID)
	}
	return s.revealForUser(ctx, deleted)
}

// assertUnused refuses a delete for uses no foreign key guards. It matches on the stored ID, not
// the request's spelling, because these uses hold it as text inside JSON.
func assertUnused(ctx context.Context, usage store.UsageStore, provider models.Provider, connectionID uuid.UUID) error {
	if provider == models.ProviderSentinelOne {
		templates, err := usage.FindDevicePostureTemplateNames(ctx, connectionID)
		if err != nil {
			return err
		}
		if len(templates) > 0 {
			plural := "s"
			if len(templates) == 1 {
				plural = ""
			}
			return errutil.BadRequest("Cannot delete this App Connection because the PAM account template%s %s check devices with it. Remove it from their Require Device Posture settings first.", plural, strings.Join(templates, ", "))
		}
	}
	if provider == models.ProviderOpenAI {
		// Only the count: the tokens can sit in projects and folders the caller cannot read.
		count, err := usage.CountUnrevokedHoneyTokens(ctx, connectionID)
		if err != nil {
			return err
		}
		if count > 0 {
			stillUse := "s still use"
			if count == 1 {
				stillUse = " still uses"
			}
			return errutil.BadRequest("Cannot delete this App Connection because %d honey token%s it. Infisical needs it to check and revoke them, so revoke them first.", count, stillUse)
		}
	}
	used, err := usage.HasExternalCAValidatingThrough(ctx, connectionID)
	if err != nil {
		return err
	}
	if used {
		return errutil.BadRequest("Cannot delete this App Connection because one or more external certificate authorities validate domains in DNS zones linked through it. Remove those DNS zones from the certificate authorities first.")
	}
	pending, err := usage.FindPendingCertificateRequestIDsValidatingThrough(ctx, connectionID, pendingDCVRequestsShown+1)
	if err != nil {
		return err
	}
	if len(pending) > 0 {
		subject, more := "pending certificate requests still have", ""
		if len(pending) == 1 {
			subject = "a pending certificate request still has"
		}
		shown := pending
		if len(pending) > pendingDCVRequestsShown {
			shown, more = pending[:pendingDCVRequestsShown], ", and more"
		}
		return errutil.BadRequest("Cannot delete this App Connection because %s DNS validation records created through it (%s%s). Wait for them to be issued or fail, or cancel them, then try again.", subject, strings.Join(shown, ", "), more)
	}
	return nil
}

// Options lists the providers a product accepts.
func (s *Service) Options(ctx context.Context, projectType models.ProjectType) ([]map[string]any, error) {
	env, err := s.deps.Providers.Env(ctx)
	if err != nil {
		return nil, err
	}
	return registry.Options(env, s.deps.Catalog, projectType), nil
}
