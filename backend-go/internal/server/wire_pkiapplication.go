package server

import (
	"context"
	"encoding/pem"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	pkiapphandler "github.com/infisical/api/internal/domain/certificates/pkiapplication/handler"
	pkiappmodels "github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
	pkiappservice "github.com/infisical/api/internal/domain/certificates/pkiapplication/service"
	pkiappstore "github.com/infisical/api/internal/domain/certificates/pkiapplication/store"
	accessmodels "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accessservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	alertservice "github.com/infisical/api/internal/domain/platform/alerting/service"
	alertstore "github.com/infisical/api/internal/domain/platform/alerting/store"
	approvalsservice "github.com/infisical/api/internal/domain/platform/approvals/service"
	approvalsstore "github.com/infisical/api/internal/domain/platform/approvals/store"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/projectid"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// PkiApplicationServiceName publishes the application service, whose ApplicationPermission and
// AssertApplication every application-scoped check in Certificate Manager uses.
const PkiApplicationServiceName = "certificates/pkiapplication"

func init() {
	var handler *pkiapphandler.Handler
	RegisterDomain(Domain{
		Name: PkiApplicationServiceName,
		Build: func(ctx context.Context, w *Wiring) error {
			conn := pgtx.PoolConn(w.Infra.DB)
			svc := pkiappservice.New(ctx, w.Logger, &pkiappservice.Deps{
				Store: pkiappstore.NewPostgres(conn),
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) pkiappservice.Stores {
					return pkiappservice.Stores{Applications: pkiappstore.NewPostgres(c)}
				}),
				ProjectPermissions: pkiAppProjectPermission{w.Services.Platform.Permission},
				ProjectMembership:  pkiAppProjectMembership{w: w, permission: w.Services.Platform.Permission},
				ApplicationGrants:  pkiAppGrants{w},
				Limits:             pkiAppLimits{w},
				Approvals:          pkiAppApprovals{w},
				Alerts:             pkiAppAlerts{w},
				Members:            pkiAppMemberDirectory{db: w.Infra.DB},
				CertificateKeys:    pkiAppCertificateKeys{w},
				Plans:              pkiAppPlans{w},
				SCEPCAs:            pkiAppSCEPCAs{db: w.Infra.DB, keys: pkiAppCertificateKeys{w}},
				SaltRounds:         w.Infra.Config.SaltRounds,
			})
			Provide(w, PkiApplicationServiceName, svc)
			resolver := certManagerProjects{db: w.Infra.DB}
			handler = pkiapphandler.New(svc, pkiAppRecorder{w}, resolver,
				projectid.InjectCertManager(resolver, httpx.NewErrorWriter(w.Logger).Write))
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/cert-manager/applications", handler.Register)
		},
	})
}

type pkiAppProjectPermission struct{ permission *permission.Service }

func (p pkiAppProjectPermission) ProjectPermission(ctx context.Context, actor *auth.Identity, projectID string) (*pkiappservice.ProjectPermission, error) {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeCertificateManager,
	})
	if err != nil {
		return nil, err
	}
	return &pkiappservice.ProjectPermission{Rules: result.Permission.Rules, IsAdmin: result.HasRole("admin")}, nil
}

func grantHolderOf(ctx context.Context, actor *auth.Identity) (accessmodels.Actor, error) {
	effective, err := auth.EffectiveActor(ctx, actor, "")
	if err != nil {
		return accessmodels.Actor{}, err
	}
	return accessmodels.Actor{ID: actor.ActorID, Kind: accessmodels.ActorKind(effective.Kind)}, nil
}

// pkiAppProjectMembership reads project access the way findProjectAccess does: the project checks
// of the project permission, then the project grants.
// TODO(port): projects (findProjectAccess, getOrgPermission).
type pkiAppProjectMembership struct {
	w          *Wiring
	permission *permission.Service
}

func (p pkiAppProjectMembership) FindProjectAccess(ctx context.Context, actor *auth.Identity, projectID string) (*pkiappservice.ProjectAccess, error) {
	_, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeCertificateManager,
	})
	var refusal *errutil.Error
	if errors.As(err, &refusal) && refusal.Name == "ProjectMembershipNotFound" {
		return nil, nil //nolint:nilnil // a non-member has no project access
	}
	if err != nil {
		return nil, err
	}
	holder, err := grantHolderOf(ctx, actor)
	if err != nil {
		return nil, err
	}
	grants, err := Resolve[*accessservice.ActorGrants](p.w, ActorGrantsServiceName).Get(ctx, holder, accessmodels.ProjectScope(actor.OrgID, projectID))
	if err != nil {
		return nil, err
	}
	now := time.Now()
	return &pkiappservice.ProjectAccess{
		IsAdmin:  grants.HasActiveRole("admin", now),
		IsMember: len(grants.DistinctActiveRoleGrants([]string{"no-access"}, now)) > 0,
	}, nil
}

func (p pkiAppProjectMembership) AssertOrgMember(ctx context.Context, actor *auth.Identity) error {
	holder, err := grantHolderOf(ctx, actor)
	if err != nil {
		return err
	}
	grants, err := Resolve[*accessservice.ActorGrants](p.w, ActorGrantsServiceName).Get(ctx, holder, accessmodels.OrgScope(actor.OrgID))
	if err != nil {
		return err
	}
	if !grants.HasMembership() {
		return errutil.Forbidden("You are not a member of this organization with ID %s. Please assign this %s to the organization with the appropriate permissions, then try again.", actor.OrgID, holder.Kind)
	}
	return nil
}

// pkiAppGrants reads the actor's memberships on an application.
// TODO(port): certificates-core (ApplicationPermissionService).
type pkiAppGrants struct{ w *Wiring }

func (g pkiAppGrants) ApplicationGrants(ctx context.Context, actor *auth.Identity, projectID string, applicationID uuid.UUID) (pkiappmodels.Grants, error) {
	holder, err := grantHolderOf(ctx, actor)
	if err != nil {
		return pkiappmodels.Grants{}, err
	}
	scope := accessmodels.ResourceScope(actor.OrgID, projectID, pkiappmodels.ResourceType, applicationID.String())
	grants, err := Resolve[*accessservice.ActorGrants](g.w, ActorGrantsServiceName).Get(ctx, holder, scope)
	if err != nil {
		return pkiappmodels.Grants{}, err
	}
	var out pkiappmodels.Grants
	for _, held := range grants.Memberships() {
		membership := pkiappmodels.Membership{ID: held.ID(), Roles: []pkiappmodels.MembershipRole{}}
		id := held.Actor().ID
		switch held.Actor().Kind {
		case accessmodels.ActorUser:
			membership.ActorUserID = &id
		case accessmodels.ActorIdentity:
			membership.ActorIdentityID = &id
		case accessmodels.ActorGroup:
			membership.ActorGroupID = &id
		}
		for _, role := range held.Roles() {
			rec := role.Record()
			var customSlug *string
			if rec.CustomRoleSlug != "" {
				customSlug = &rec.CustomRoleSlug
			}
			membership.Roles = append(membership.Roles, pkiappmodels.MembershipRole{Role: rec.Role, CustomRoleSlug: customSlug})
		}
		out.Memberships = append(out.Memberships, membership)
	}
	for _, grant := range grants.Active(time.Now()) {
		slug, builtIn := grant.BuiltInSlug()
		out.ActiveRoles = append(out.ActiveRoles, pkiappmodels.HeldRole{Slug: slug, Custom: !builtIn})
	}
	return out, nil
}

type pkiAppLimits struct{ w *Wiring }

func (l pkiAppLimits) ResourceLimits(ctx context.Context, orgID uuid.UUID) (licensemodels.ResourceLimits, error) {
	return Resolve[*licenseservice.Service](l.w, licenseServiceName).GetResourceLimits(ctx, orgID.String()), nil
}

type pkiAppPlans struct{ w *Wiring }

func (p pkiAppPlans) HasFeature(ctx context.Context, orgID uuid.UUID, feature licensemodels.PlanFeature) bool {
	return Resolve[*licenseservice.Service](p.w, licenseServiceName).GetPlan(ctx, orgID.String()).Has(feature)
}

// pkiAppSCEPCAs reads the profile's internal CA and decrypts its active certificate and chain.
// TODO(port): certificate-authorities — use the CA service's certificate chain loader once it is ported.
type pkiAppSCEPCAs struct {
	db   pg.DB
	keys pkiAppCertificateKeys
}

func (c pkiAppSCEPCAs) ProfileSCEPCA(ctx context.Context, projectID string, profileID uuid.UUID) (*pkiappservice.SCEPCA, error) {
	var (
		caID                          *uuid.UUID
		keyAlgorithm                  *string
		encryptedCert, encryptedChain []byte
	)
	err := c.db.Replica().QueryRow(ctx, `
		SELECT p."caId", ica."keyAlgorithm", cac."encryptedCertificate", cac."encryptedCertificateChain"
		FROM pki_certificate_profiles p
		LEFT JOIN internal_certificate_authorities ica ON ica."caId" = p."caId"
		LEFT JOIN certificate_authority_certs cac ON cac.id = ica."activeCaCertId"
		WHERE p.id = $1`, profileID).Scan(&caID, &keyAlgorithm, &encryptedCert, &encryptedChain)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && caID == nil) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find certificate authority").WithErrf("pkiAppSCEPCAs.ProfileSCEPCA: %w", err)
	}
	ca := &pkiappservice.SCEPCA{}
	if keyAlgorithm != nil {
		ca.KeyAlgorithm = *keyAlgorithm
	}
	if encryptedCert == nil {
		return ca, nil
	}
	certDER, err := c.keys.Decrypt(ctx, projectID, encryptedCert)
	if err != nil {
		return nil, err
	}
	chain, err := c.keys.Decrypt(ctx, projectID, encryptedChain)
	if err != nil {
		return nil, err
	}
	ca.ActiveCertificate = string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: certDER}))
	ca.ActiveChain = string(chain)
	return ca, nil
}

// pkiAppCertificateKeys encrypts enrollment secrets with the project's certificate KMS key.
type pkiAppCertificateKeys struct{ w *Wiring }

func (k pkiAppCertificateKeys) keyID(ctx context.Context, projectID string) (uuid.UUID, error) {
	return Resolve[*kmsservice.DataKeys](k.w, KmsCoreDataKeys).ProjectCertificateKmsKeyID(ctx, projectID)
}

func (k pkiAppCertificateKeys) Encrypt(ctx context.Context, projectID string, plainText []byte) ([]byte, error) {
	id, err := k.keyID(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return Resolve[*kmsservice.KmsKeys](k.w, KmsCoreKeys).Encrypt(ctx, id, plainText)
}

func (k pkiAppCertificateKeys) Decrypt(ctx context.Context, projectID string, cipherText []byte) ([]byte, error) {
	id, err := k.keyID(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return Resolve[*kmsservice.KmsKeys](k.w, KmsCoreKeys).Decrypt(ctx, id, cipherText)
}

type pkiAppApprovals struct{ w *Wiring }

func (a pkiAppApprovals) PurgeApplication(ctx context.Context, tx *pgtx.Tx, applicationID uuid.UUID) error {
	return Resolve[*approvalsservice.Service](a.w, "platform/approvals").PurgeScope(ctx, tx, nil, "pki-application", applicationID.String())
}

func (a pkiAppApprovals) RemoveApplicationApprover(ctx context.Context, tx *pgtx.Tx, projectID string, applicationID uuid.UUID, userID, groupID *uuid.UUID) error {
	scopeType, scopeID := "pki-application", applicationID.String()
	return Resolve[*approvalsservice.Service](a.w, "platform/approvals").RemoveApprover(ctx, tx, approvalsstore.ApproverSubjectFilter{
		ProjectID: projectID, ScopeType: &scopeType, ScopeID: &scopeID, UserID: uuidString(userID), GroupID: uuidString(groupID),
	})
}

func uuidString(id *uuid.UUID) *string {
	if id == nil {
		return nil
	}
	s := id.String()
	return &s
}

// pkiAppMemberDirectory reads the users, machine identities and groups application members are.
// TODO(port): user-accounts, machine-identities-core, memberships-groups.
type pkiAppMemberDirectory struct{ db pg.DB }

func (d pkiAppMemberDirectory) Details(ctx context.Context, kind pkiappmodels.MemberKind, ids []uuid.UUID) (map[uuid.UUID]pkiappmodels.MemberDetails, error) {
	found := map[uuid.UUID]pkiappmodels.MemberDetails{}
	var query string
	switch kind {
	case pkiappmodels.MemberUser:
		query = `SELECT id, "firstName", "lastName", email, username FROM users WHERE id = ANY($1)`
	case pkiappmodels.MemberIdentity:
		query = `SELECT id, name, "authMethod" FROM identities WHERE id = ANY($1)`
	case pkiappmodels.MemberGroup:
		query = `SELECT id, name, slug FROM groups WHERE id = ANY($1)`
	}
	rows, err := d.db.Replica().Query(ctx, query, ids)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find members").WithErrf("pkiAppMemberDirectory.Details(kind=%s): %w", kind, err)
	}
	defer rows.Close()
	for rows.Next() {
		var id uuid.UUID
		var details pkiappmodels.MemberDetails
		switch kind {
		case pkiappmodels.MemberUser:
			var first, last, email *string
			var username string
			err = rows.Scan(&id, &first, &last, &email, &username)
			details = pkiappmodels.UserDetails(first, last, email, username)
		case pkiappmodels.MemberIdentity:
			var name string
			var authMethod *string
			err = rows.Scan(&id, &name, &authMethod)
			details = pkiappmodels.MemberDetails{Kind: kind, Name: &name, AuthMethod: authMethod}
		case pkiappmodels.MemberGroup:
			var name, slug string
			err = rows.Scan(&id, &name, &slug)
			details = pkiappmodels.MemberDetails{Kind: kind, Name: &name, Slug: slug}
		}
		if err != nil {
			return nil, errutil.DatabaseErr("Failed to find members").WithErrf("pkiAppMemberDirectory.Details(kind=%s): %w", kind, err)
		}
		found[id] = details
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Failed to find members").WithErrf("pkiAppMemberDirectory.Details(kind=%s): %w", kind, err)
	}
	return found, nil
}

func (d pkiAppMemberDirectory) UserIDsByUsername(ctx context.Context, usernames []string) (map[string]uuid.UUID, error) {
	rows, err := d.db.Replica().Query(ctx, `SELECT username, id FROM users WHERE username = ANY($1)`, usernames)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find users").WithErrf("pkiAppMemberDirectory.UserIDsByUsername: %w", err)
	}
	type user struct {
		Username string    `db:"username"`
		ID       uuid.UUID `db:"id"`
	}
	users, err := pgx.CollectRows(rows, pgx.RowToStructByName[user])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find users").WithErrf("pkiAppMemberDirectory.UserIDsByUsername: %w", err)
	}
	found := make(map[string]uuid.UUID, len(users))
	for _, u := range users {
		found[u.Username] = u.ID
	}
	return found, nil
}

type pkiAppAlerts struct{ w *Wiring }

func (a pkiAppAlerts) DeleteForResource(ctx context.Context, tx *pgtx.Tx, resourceType, resourceID string) error {
	_, err := Resolve[*alertservice.Service](a.w, AlertingServiceName).DeleteForResources(ctx, tx, alertstore.Selector{ResourceType: resourceType, ResourceIDs: []string{resourceID}})
	return err
}

func (a pkiAppAlerts) DeleteByIDs(ctx context.Context, tx *pgtx.Tx, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	_, err := Resolve[*alertservice.Service](a.w, AlertingServiceName).DeleteForResources(ctx, tx, alertstore.Selector{IDs: ids})
	return err
}

type pkiAppRecorder struct{ w *Wiring }

func (r pkiAppRecorder) Audit(ctx context.Context, actor *auth.Identity, projectID string, event auditlog.Event) {
	r.w.Services.Platform.AuditLog.Record(ctx, actor, &auditlog.RecordInput{Event: event, ProjectID: projectID})
}

func (r pkiAppRecorder) Telemetry(ctx context.Context, actor *auth.Identity, event telemetrymodels.Event, properties map[string]any) {
	Resolve[*telemetryservice.Service](r.w, telemetryServiceName).Record(ctx, telemetryservice.Event{
		Name: event, DistinctID: telemetryservice.DistinctID(actor), OrganizationID: actor.OrgID.String(),
		OrganizationName: actor.OrgName, Properties: properties,
	})
}

// certManagerProjects resolves an organization's Certificate Manager project
// (cert-manager-project-resolver.ts).
// TODO(port): certificates-core (CertManagerProjectResolver).
type certManagerProjects struct{ db pg.DB }

func (c certManagerProjects) projectIDs(ctx context.Context, orgID string) ([]string, error) {
	rows, err := c.db.Replica().Query(ctx, `SELECT id FROM projects WHERE "orgId" = $1 AND type = 'certificate-manager'`, orgID)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find Certificate Manager projects").WithErrf("certManagerProjects.projectIDs(orgId=%s): %w", orgID, err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find Certificate Manager projects").WithErrf("certManagerProjects.projectIDs(orgId=%s): %w", orgID, err)
	}
	return ids, nil
}

// defaultProjectID returns the organization's default Certificate Manager project; found is false
// when the organization does not exist.
func (c certManagerProjects) defaultProjectID(ctx context.Context, orgID string) (projectID string, found bool, err error) {
	var id *string
	err = c.db.Replica().QueryRow(ctx, `SELECT "defaultCertManagerProjectId" FROM organizations WHERE id = $1`, orgID).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, errutil.DatabaseErr("Failed to find organization").WithErrf("certManagerProjects.defaultProjectID(orgId=%s): %w", orgID, err)
	}
	if id == nil {
		return "", true, nil
	}
	return *id, true, nil
}

func (c certManagerProjects) IsCertManagerProject(ctx context.Context, projectID, orgID string) (bool, error) {
	var matches bool
	err := c.db.Replica().QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM projects WHERE id = $1 AND "orgId" = $2 AND type = 'certificate-manager')`, projectID, orgID).Scan(&matches)
	if err != nil {
		return false, errutil.DatabaseErr("Failed to find project").WithErrf("certManagerProjects.IsCertManagerProject(projectId=%s): %w", projectID, err)
	}
	return matches, nil
}

func (c certManagerProjects) Resolve(ctx context.Context, orgID string) (string, error) {
	ids, err := c.projectIDs(ctx, orgID)
	if err != nil {
		return "", err
	}
	switch len(ids) {
	case 1:
		return ids[0], nil
	case 0:
		return "", errutil.BadRequest("Certificate Manager has not been set up for this organization. Contact your administrator.")
	}
	id, found, err := c.defaultProjectID(ctx, orgID)
	if err != nil {
		return "", err
	}
	if !found {
		return "", errutil.BadRequest("Organization not found.")
	}
	return id, nil
}

func (c certManagerProjects) ActiveProjectID(ctx context.Context, orgID uuid.UUID) (string, error) {
	ids, err := c.projectIDs(ctx, orgID.String())
	if err != nil {
		return "", err
	}
	switch len(ids) {
	case 1:
		return ids[0], nil
	case 0:
		return "", nil
	}
	id, _, err := c.defaultProjectID(ctx, orgID.String())
	return id, err
}
