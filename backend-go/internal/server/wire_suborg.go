package server

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	eventmodels "github.com/infisical/api/internal/domain/platform/events/models"
	events "github.com/infisical/api/internal/domain/platform/events/service"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	licenses "github.com/infisical/api/internal/domain/platform/license/service"
	org "github.com/infisical/api/internal/domain/platform/organizations/models"
	organizations "github.com/infisical/api/internal/domain/platform/organizations/service"
	suborghandler "github.com/infisical/api/internal/domain/platform/suborg/handler"
	suborgmodels "github.com/infisical/api/internal/domain/platform/suborg/models"
	suborgservice "github.com/infisical/api/internal/domain/platform/suborg/service"
	suborgstore "github.com/infisical/api/internal/domain/platform/suborg/store"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	telemetry "github.com/infisical/api/internal/domain/platform/telemetry/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/crypto/nanoid"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *suborghandler.Handler
	RegisterDomain(Domain{
		Name: "platform/suborg",
		Build: func(ctx context.Context, w *Wiring) error {
			a := subOrgAdapters{w}
			svc := suborgservice.New(ctx, w.Logger, &suborgservice.Deps{
				Directory: a, Catalog: a, License: a, Provisioner: a, Deletion: a,
				Permission: organizationPermission{w}, Tx: pgtx.NewRunner(w.Infra.DB, suborgstore.NewPostgres),
			})
			handler = suborghandler.New(svc, w.Services.Platform.AuditLog, a)
			return nil
		},
		Mount: func(w *Wiring) { w.Router.Route("/api/v1/sub-organizations", handler.Register) },
	})
}

type subOrgAdapters struct{ w *Wiring }

func (a subOrgAdapters) organizations() *organizations.Service {
	return Resolve[*organizations.Service](a.w, OrganizationsServiceName)
}
func (a subOrgAdapters) FindSubOrganization(ctx context.Context, root, id uuid.UUID) (*org.Organization, error) {
	return a.organizations().FindSubOrganization(ctx, root, id)
}
func (a subOrgAdapters) FindSubOrganizationBySlug(ctx context.Context, parent uuid.UUID, slug string) (*org.Organization, error) {
	return a.organizations().FindSubOrganizationBySlug(ctx, parent, slug)
}
func (a subOrgAdapters) CountSubOrganizations(ctx context.Context, root uuid.UUID) (int, error) {
	return a.organizations().CountSubOrganizations(ctx, root)
}
func (a subOrgAdapters) ListSubOrganizations(ctx context.Context, q org.SubOrgQuery, actor *accesscontrol.Actor) (org.SubOrgPage, error) {
	return a.organizations().ListSubOrganizations(ctx, q, actor)
}
func (a subOrgAdapters) RenameSubOrganization(ctx context.Context, id uuid.UUID, change org.SubOrgRename) (*org.Organization, error) {
	return a.organizations().RenameSubOrganization(ctx, id, change)
}
func (a subOrgAdapters) GetPlan(ctx context.Context, root string) *license.Plan {
	return Resolve[*licenses.Service](a.w, licenseServiceName).GetPlan(ctx, root)
}
func (a subOrgAdapters) GetResourceLimits(ctx context.Context, root string) license.ResourceLimits {
	return Resolve[*licenses.Service](a.w, licenseServiceName).GetResourceLimits(ctx, root)
}

func (a subOrgAdapters) MeterCreated(ctx context.Context, orgID uuid.UUID) {
	Resolve[*licenses.Metering](a.w, licenseMeteringName).Emit(ctx, orgID.String(), license.MeterPamIdentities)
}
func (a subOrgAdapters) Created(ctx context.Context, actor *auth.Identity, row *suborgmodels.Record) {
	Resolve[*telemetry.Service](a.w, telemetryServiceName).Record(ctx, telemetry.Event{
		Name: telemetrymodels.EventSubOrganizationCreated, DistinctID: telemetry.DistinctID(actor),
		OrganizationID: row.ID.String(), Properties: map[string]any{"name": row.Name, "parentOrgId": row.ParentID.String()},
	})
}

// TODO(port): projects, cert-manager, PAM, secret-scanning and access-control transaction services.
func (a subOrgAdapters) Bootstrap(ctx context.Context, tx *pgtx.Tx, orgID uuid.UUID, actor accesscontrol.Actor) error {
	runner := organizationLifecycle(a).transaction(tx)
	return runner.Run(ctx, func(ctx context.Context, conn pgtx.Conn, _ *pgtx.Tx) error {
		db := conn.Writer()
		for _, p := range []struct{ name, kind string }{
			{"Certificate Manager", "cert-manager"}, {"Privileged Access Manager", "pam"}, {"Secret Scanning", "secret-scanning"},
		} {
			var id string
			err := db.QueryRow(ctx, `INSERT INTO projects (name,slug,type,"orgId",version,"pitVersionLimit")
				VALUES (@name,@slug,@type,@org,3,10) RETURNING id`,
				pgx.NamedArgs{"name": p.name, "slug": accesscontrol.Slugify(p.kind + "-" + nanoid.AlphaNumeric(4)),
					"type": p.kind, "org": orgID}).Scan(&id)
			if err != nil {
				return orgLifecycleDBError("bootstrap sub-organization project", err)
			}
			if err := subOrgProjectAdmin(ctx, db, orgID, id, actor); err != nil {
				return err
			}
			switch p.kind {
			case "pam":
				if err := seedOrganizationPamTemplates(ctx, db, id); err != nil {
					return err
				}
			case "cert-manager":
				if actor.Kind == accesscontrol.ActorUser {
					if err := seedOrganizationCertificatePolicies(ctx, db, orgID, id, actor.ID); err != nil {
						return err
					}
				} else if err := seedSubOrgIdentityPolicies(ctx, db, orgID, id, actor.ID); err != nil {
					return err
				}
			}
		}
		return nil
	})
}

func subOrgProjectAdmin(ctx context.Context, db pg.Querier, orgID uuid.UUID, projectID string, actor accesscontrol.Actor) error {
	_, err := db.Exec(ctx, `WITH admin AS (
		INSERT INTO memberships (scope,"scopeOrgId","scopeProjectId","actorUserId","actorIdentityId")
		VALUES ('project',@org,@project,CASE WHEN @kind='user' THEN @actor::uuid END,
			CASE WHEN @kind='identity' THEN @actor::uuid END) RETURNING id
	) INSERT INTO membership_roles ("membershipId",role) SELECT id,'admin' FROM admin`,
		pgx.NamedArgs{"org": orgID, "project": projectID, "kind": string(actor.Kind), "actor": actor.ID})
	if err != nil {
		return orgLifecycleDBError("create sub-organization project administrator", err)
	}
	return nil
}

func seedSubOrgIdentityPolicies(ctx context.Context, db pg.Querier, orgID uuid.UUID, projectID string, identityID uuid.UUID) error {
	_, err := db.Exec(ctx, `WITH policies AS (
		INSERT INTO pki_certificate_policies ("projectId",name,description,subject,sans,"keyUsages",
			"extendedKeyUsages",algorithms,validity,"basicConstraints")
		SELECT @project,p.name,p.description,p.subject,p.sans,p."keyUsages",p."extendedKeyUsages",p.algorithms,p.validity,p."basicConstraints"
		FROM jsonb_to_recordset(@presets::jsonb) AS p(name text,description text,subject jsonb,sans jsonb,"keyUsages" jsonb,
			"extendedKeyUsages" jsonb,algorithms jsonb,validity jsonb,"basicConstraints" jsonb) RETURNING id
	), admins AS (
		INSERT INTO memberships (scope,"scopeOrgId","scopeProjectId","scopeResourceType","scopeResourceId","actorIdentityId")
		SELECT 'resource',@org,@project,'certificate-policy',id::text,@identity FROM policies RETURNING id
	) INSERT INTO membership_roles ("membershipId",role) SELECT id,'admin' FROM admins`,
		pgx.NamedArgs{"org": orgID, "project": projectID, "identity": identityID, "presets": organizationCertificatePolicies})
	if err != nil {
		return orgLifecycleDBError("seed sub-organization identity certificate policies", err)
	}
	return nil
}

// TODO(port): honey-tokens. Never cascade unrevoked credentials without provider-side revocation.
// TODO(port): reminders. Delegate pre-v3 secret reminder cleanup when its service is ported.
func (a subOrgAdapters) Cleanup(ctx context.Context, id uuid.UUID) error {
	var hasHoney, hasReminders bool
	err := a.w.Infra.DB.Primary().QueryRow(ctx, `WITH RECURSIVE tree AS (
		SELECT id FROM organizations WHERE id=@id UNION
		SELECT o.id FROM organizations o JOIN tree t ON t.id=o."parentOrgId"
	) SELECT EXISTS (
		SELECT 1 FROM honey_tokens h JOIN projects p ON p.id=h."projectId"
		JOIN tree t ON t.id=p."orgId" WHERE h.status<>'revoked'
	), EXISTS (
		SELECT 1 FROM secrets s JOIN secret_folders f ON f.id=s."folderId"
		JOIN project_environments e ON e.id=f."envId" JOIN projects p ON p.id=e."projectId"
		WHERE p."orgId"=@id AND p.version<>3 AND s."secretReminderRepeatDays"<>0
	)`, pgx.NamedArgs{"id": id}).Scan(&hasHoney, &hasReminders)
	if err != nil {
		return orgLifecycleDBError("check sub-organization cleanup", err)
	}
	if hasHoney || hasReminders {
		return errutil.NotImplemented("This sub-organization has honey tokens or legacy secret reminders that must be removed before it can be deleted.").WithShownMessage()
	}
	return nil
}

func (a subOrgAdapters) EmitDeleted(ctx context.Context, tx *pgtx.Tx, id, root uuid.UUID) error {
	return Resolve[*events.Service](a.w, ProvidedEvents).EmitIn(ctx, tx, []eventmodels.Input{{
		Type: "com.infisical.organization.organization.modified.v1",
		Data: map[string]any{"organizationId": id, "rootOrgId": root, "modificationType": "deleted"},
	}})
}
