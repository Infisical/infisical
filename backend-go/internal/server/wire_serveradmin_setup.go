package server

import (
	"context"

	"github.com/google/uuid"

	instanceconfigservice "github.com/infisical/api/internal/domain/platform/instanceconfig/service"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	miservice "github.com/infisical/api/internal/domain/platform/machineidentity/service"
	mistore "github.com/infisical/api/internal/domain/platform/machineidentity/store"
	orgmodels "github.com/infisical/api/internal/domain/platform/organizations/models"
	organizationsservice "github.com/infisical/api/internal/domain/platform/organizations/service"
	serveradminhandler "github.com/infisical/api/internal/domain/platform/serveradmin/handler"
	serveradminservice "github.com/infisical/api/internal/domain/platform/serveradmin/service"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	usermodels "github.com/infisical/api/internal/domain/platform/useraccount/models"
	useraccountservice "github.com/infisical/api/internal/domain/platform/useraccount/service"
	useraccountstore "github.com/infisical/api/internal/domain/platform/useraccount/store"
	usersessionservice "github.com/infisical/api/internal/domain/platform/usersession/service"
	workflowintegrationservice "github.com/infisical/api/internal/domain/platform/workflowintegration/service"
	"github.com/infisical/api/internal/platform/breachedpassword"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	RegisterDomain(Domain{
		Name: "platform/serveradmin/setup",
		// Built in Mount: the services it uses are resolved once every Build has run.
		Mount: func(w *Wiring) {
			cfg := w.Infra.Config
			setup := serveradminservice.NewSetup(context.Background(), w.Logger, &serveradminservice.SetupDeps{
				Tx:             pgtx.NewRunner(w.Infra.DB, func(pgtx.Conn) struct{} { return struct{}{} }),
				InstanceConfig: Resolve[*instanceconfigservice.Service](w, InstanceConfigServiceName),
				Accounts: useraccountservice.NewRegistration(useraccountstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
					pgtx.NewRunner(w.Infra.DB, useraccountstore.NewPostgres)),
				Organizations: setupOrganizations{Resolve[*organizationsservice.Service](w, OrganizationsServiceName)},
				Identities: setupIdentities{miservice.NewInstanceAdminIdentities(
					pgtx.NewRunner(w.Infra.DB, machineIdentityStores), newIdentityMembershipWriter(w.Infra.DB),
					Resolve[*MachineIdentity](w, "platform/machineidentity").AccessTokens,
				)},
				Sessions:          Resolve[*usersessionservice.Service](w, UserSessionServiceName),
				BreachedPasswords: Resolve[*breachedpassword.Checker](w, BreachedPasswordChecker),
				License:           Resolve[*licenseservice.Service](w, licenseServiceName),
				IsCloud:           cfg.IsCloud, SaltRounds: cfg.SaltRounds, SetupToken: cfg.InstanceSetupToken,
				InitialOrganizationName: cfg.InitialOrganizationName,
			})
			handler := serveradminhandler.NewSetup(setup, setupTelemetry{w}, serveradminhandler.Cookies{
				Secure: cfg.HTTPSEnabled, IsCloud: cfg.IsCloud, SiteURL: cfg.SiteURL,
			})
			config := serveradminservice.NewConfig(&serveradminservice.ConfigDeps{
				Config:   Resolve[*instanceconfigservice.Service](w, InstanceConfigServiceName),
				Accounts: useraccountstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Teams:    Resolve[*workflowintegrationservice.MicrosoftTeams](w, MicrosoftTeamsIntegrationServiceName),
			})
			configHandler := serveradminhandler.NewConfigUpdate(config)
			identitiesHandler := serveradminhandler.NewIdentities(serveradminservice.NewIdentities(
				miservice.NewDirectory(mistore.NewIdentityPostgres(pgtx.PoolConn(w.Infra.DB))),
				Resolve[*instanceconfigservice.Service](w, InstanceConfigServiceName),
			))
			encryptionHandler := serveradminhandler.NewEncryption(
				Resolve[*kmsservice.RootKeys](w, KmsCoreRootKeys), Resolve[*licenseservice.Service](w, licenseServiceName))
			w.Router.Route("/api/v1/admin", func(r *route.Router) {
				handler.Register(r)
				encryptionHandler.Register(r)
				serveradminhandler.NewOrganizations(Resolve[*organizationsservice.Service](w, OrganizationsServiceName)).Register(r)
				configHandler.Register(r)
				identitiesHandler.Register(r)
			})
		},
	})
}

type setupOrganizations struct{ svc *organizationsservice.Service }

func (o setupOrganizations) CreateOrganization(ctx context.Context, tx *pgtx.Tx, creatorID uuid.UUID, name string) (*orgmodels.Created, error) {
	return o.svc.Within(tx).CreateOrganization(ctx, creatorID, name)
}

type setupIdentities struct {
	svc *miservice.InstanceAdminIdentities
}

func (i setupIdentities) CreateInstanceAdmin(ctx context.Context, tx *pgtx.Tx, orgID string) (*serveradminservice.AdminIdentity, error) {
	created, err := i.svc.Create(ctx, tx, orgID)
	if err != nil {
		return nil, err
	}
	return &serveradminservice.AdminIdentity{ID: created.Identity.ID(), Name: created.Identity.Name(), Token: created.AccessToken}, nil
}

type setupTelemetry struct{ w *Wiring }

func (t setupTelemetry) InstanceSetUp(ctx context.Context, user *usermodels.User, org *orgmodels.Created, signupMethod string) {
	telemetry := Resolve[*telemetryservice.Service](t.w, telemetryServiceName)
	rec := user.Record()
	email, userID, superAdmin := "", rec.ID, true
	if rec.Email != nil {
		email = *rec.Email
	}
	orEmpty := func(v *string) string {
		if v == nil {
			return ""
		}
		return *v
	}
	telemetry.Record(ctx, telemetryservice.Event{
		Name: telemetrymodels.EventAdminInit, DistinctID: rec.Username,
		Properties: map[string]any{"username": rec.Username, "email": email, "lastName": orEmpty(rec.LastName), "firstName": orEmpty(rec.FirstName)},
	})
	telemetry.Record(ctx, telemetryservice.Event{
		Name: telemetrymodels.EventUserSignedUp, DistinctID: rec.Username,
		Properties: map[string]any{"username": rec.Username, "email": email, "signupMethod": signupMethod},
	})
	telemetry.Record(ctx, telemetryservice.Event{
		Name: telemetrymodels.EventOrganizationCreated, DistinctID: rec.Username, OrganizationID: org.ID.String(),
		Properties: map[string]any{"name": org.Name},
	})
	telemetry.IdentifyUserNow(ctx, rec.Username, telemetryservice.UserProfile{
		Email: rec.Email, Username: &rec.Username, UserID: &userID, FirstName: rec.FirstName, LastName: rec.LastName,
		SuperAdmin: &superAdmin,
	})
}
