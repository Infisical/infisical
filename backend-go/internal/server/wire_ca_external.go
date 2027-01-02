package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/google/uuid"
	"github.com/infisical/gocasl"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/externalca/awspca"
	extcahandler "github.com/infisical/api/internal/domain/certificates/externalca/handler"
	extcamodels "github.com/infisical/api/internal/domain/certificates/externalca/models"
	extcaservice "github.com/infisical/api/internal/domain/certificates/externalca/service"
	extcastore "github.com/infisical/api/internal/domain/certificates/externalca/store"
	appconnmodels "github.com/infisical/api/internal/domain/platform/appconnection/models"
	awsconn "github.com/infisical/api/internal/domain/platform/appconnection/providers/aws"
	azureadcsconn "github.com/infisical/api/internal/domain/platform/appconnection/providers/azureadcs"
	appconnregistry "github.com/infisical/api/internal/domain/platform/appconnection/registry"
	appconnservice "github.com/infisical/api/internal/domain/platform/appconnection/service"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *extcahandler.Handler
	RegisterDomain(Domain{
		Name: "certificates/externalca",
		Build: func(ctx context.Context, w *Wiring) error {
			db := w.Infra.DB
			providers := externalCAProviderDeps(w)
			licenses := func() *licenseservice.Service { return Resolve[*licenseservice.Service](w, licenseServiceName) }
			svc := extcaservice.New(ctx, w.Logger, &extcaservice.Deps{
				Store: extcastore.NewPostgres(pgtx.PoolConn(db)),
				Tx: pgtx.NewRunner(db, func(c pgtx.Conn) extcaservice.Stores {
					return extcaservice.Stores{CAs: extcastore.NewPostgres(c)}
				}),
				Permission:         externalCAPermission{w.Services.Platform.Permission},
				ResourcePermission: caResourcePermission{db},
				Projects:           caProjects{db},
				Plan:               externalCAPlan{licenses},
				InternalCAs:        internalCACounter{db},
				Connections:        externalCAConnections{func() *appconnservice.Service { return Resolve[*appconnservice.Service](w, AppConnections) }},
				PrivateCAs: awspca.Checker{
					Config: func(ctx context.Context, conn *appconnmodels.Revealed, region string) (aws.Config, error) {
						return awsconn.ClientConfig(ctx, providers, conn, region)
					},
					Logger: w.Logger,
					FIPS:   w.Infra.Config.FipsEnabled,
				},
				EnrollmentPages:          azureEnrollmentPages{providers},
				FIPS:                     w.Infra.Config.FipsEnabled,
				AllowInternalDNSResolver: w.Infra.Config.IsDevelopmentMode || w.Infra.Config.AllowInternalIPConnections,
			})
			handler = extcahandler.New(svc, certManagerActiveProject{db}, externalCAAudit{w.Services.Platform.AuditLog})
			return nil
		},
		Mount: func(w *Wiring) {
			for _, typ := range extcamodels.Types {
				w.Router.Route("/api/v1/cert-manager/ca/"+string(typ), handler.RegisterType(typ))
			}
			for _, typ := range []extcamodels.Type{extcamodels.TypeACME, extcamodels.TypeAzureADCS} {
				w.Router.Route("/api/v1/pki/ca/"+string(typ), handler.RegisterDeprecatedType(typ))
			}
			w.Router.Route("/api/v1/cert-manager/ca/quota", handler.RegisterQuota)
			w.Router.Route("/api/v1/cert-manager/ca", handler.RegisterGeneral(internalCALister{w.Infra.DB, externalCAPermission{w.Services.Platform.Permission}}))
		},
	})
}

type externalCAPermission struct{ permission *permission.Service }

func (p externalCAPermission) ability(ctx context.Context, actor *auth.Identity, projectID string) (*gocasl.Ability, error) {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeCertificateManager,
	})
	if err != nil {
		return nil, err
	}
	return result.Permission.Ability, nil
}

func caPermissionDenied(action string) error {
	return errutil.Forbidden("You are not allowed to %s on %s", action, project.SubCertificateAuthorities).WithName("PermissionDenied")
}

func (p externalCAPermission) AssertCA(ctx context.Context, actor *auth.Identity, projectID string, action extcaservice.ProjectAction, name string) error {
	ability, err := p.ability(ctx, actor, projectID)
	if err != nil {
		return err
	}
	caAction := project.CaActionRead
	if action == extcaservice.ProjectActionCreate {
		caAction = project.CaActionCreate
	}
	if !gocasl.Can(ability, caAction, project.CertificateAuthoritySubject{Name: name}) {
		return caPermissionDenied(string(action))
	}
	return nil
}

func (p externalCAPermission) ReadableCAs(ctx context.Context, actor *auth.Identity, projectID string) (func(string) bool, error) {
	ability, err := p.ability(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if !gocasl.Can(ability, project.CaActionRead, project.CertificateAuthoritySubject{}) {
		return nil, caPermissionDenied("read")
	}
	return func(name string) bool {
		return gocasl.Can(ability, project.CaActionRead, project.CertificateAuthoritySubject{Name: name})
	}, nil
}

// caResourcePermission reads the actor's CA resource roles: an admin may do anything to the CA, an operator may
// edit it, and a project admin may do anything to any CA.
// TODO(port): pki-applications. Port the PKI resource permission service (group roles, temporary roles) and use it.
type caResourcePermission struct{ db pg.DB }

func (p caResourcePermission) Allows(ctx context.Context, actor *auth.Identity, projectID string, caID uuid.UUID, action extcaservice.ResourceAction) (bool, error) {
	actorColumn := `"actorUserId"`
	if actor.Actor == auth.ActorTypeIdentity {
		actorColumn = `"actorIdentityId"`
	}
	// Primary: the check guards a write.
	rows, err := p.db.Primary().Query(ctx, `
		SELECT mr.role FROM memberships m JOIN membership_roles mr ON mr."membershipId" = m.id
		WHERE m.`+actorColumn+` = @actorId AND m."isActive" = true AND m."scopeProjectId" = @projectId
			AND (
				(m.scope = 'resource' AND m."scopeResourceType" = 'certificate-authority' AND m."scopeResourceId" = @caId)
				OR (m.scope = 'project' AND mr.role = 'admin')
			)
			AND (mr."isTemporary" = false OR mr."temporaryAccessEndTime" > now())`,
		pgx.NamedArgs{"actorId": actor.ActorID, "projectId": projectID, "caId": caID.String()})
	if err != nil {
		return false, errutil.DatabaseErr("Failed to load certificate authority access").WithErrf("caResourcePermission.Allows: %w", err)
	}
	roles, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return false, errutil.DatabaseErr("Failed to load certificate authority access").WithErrf("caResourcePermission.Allows: %w", err)
	}
	for _, role := range roles {
		if role == "admin" || (role == "operator" && action == extcaservice.ResourceActionEdit) {
			return true, nil
		}
	}
	return false, nil
}

type caProjects struct{ db pg.DB }

func (p caProjects) ProjectOrg(ctx context.Context, projectID string) (*uuid.UUID, error) {
	var orgID uuid.UUID
	err := p.db.Replica().QueryRow(ctx, `SELECT "orgId" FROM projects WHERE id = @id`, pgx.NamedArgs{"id": projectID}).Scan(&orgID)
	if err == pgx.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load the project").WithErrf("caProjects.ProjectOrg(%s): %w", projectID, err)
	}
	return &orgID, nil
}

type externalCAPlan struct {
	license func() *licenseservice.Service
}

func (p externalCAPlan) ForOrg(ctx context.Context, orgID uuid.UUID) (*licensemodels.Plan, error) {
	return p.license().GetPlan(ctx, orgID.String()), nil
}

func (p externalCAPlan) CountsAcrossInstance() bool {
	switch p.license().InstanceEntitlements().InstanceType() {
	case licensemodels.InstanceTypeEnterpriseOnPrem, licensemodels.InstanceTypeEnterpriseOnPremOffline:
		return true
	default:
		return false
	}
}

// internalCACounter counts internal CAs for the CA quota.
// TODO(port): ca-internal. Use the internal CA store once it is on the base branch.
type internalCACounter struct{ db pg.DB }

func (c internalCACounter) CountInternal(ctx context.Context, orgID *uuid.UUID) (int, error) {
	query := `SELECT count(*) FROM certificate_authorities ca
		JOIN internal_certificate_authorities ica ON ica."caId" = ca.id
		JOIN projects p ON p.id = ca."projectId" WHERE p."deleteAfter" IS NULL`
	args := pgx.NamedArgs{}
	if orgID != nil {
		query += ` AND p."orgId" IN (SELECT id FROM organizations WHERE id = @orgId OR "rootOrgId" = @orgId)`
		args["orgId"] = *orgID
	}
	var n int
	if err := c.db.Replica().QueryRow(ctx, query, args).Scan(&n); err != nil {
		return 0, errutil.DatabaseErr("Failed to count certificate authorities").WithErrf("internalCACounter: %w", err)
	}
	return n, nil
}

type externalCAConnections struct {
	svc func() *appconnservice.Service
}

func (c externalCAConnections) FindSummary(ctx context.Context, id uuid.UUID, from pgtx.ReadFrom) (*appconnmodels.Summary, error) {
	return c.svc().FindSummary(ctx, id, from)
}

func (c externalCAConnections) ConnectForProject(ctx context.Context, actor *auth.Identity, id uuid.UUID, projectID string, provider appconnmodels.Provider) (*appconnmodels.Revealed, error) {
	return c.svc().ConnectForProject(ctx, actor, id, projectID, provider)
}

func (c externalCAConnections) Reveal(ctx context.Context, id uuid.UUID, from pgtx.ReadFrom) (*appconnmodels.Revealed, error) {
	return c.svc().Reveal(ctx, id, from)
}

// externalCAProviderDeps is what the app connection providers need to reach an external CA's host with a
// connection: the same egress policy and instance environment the app connection domain uses.
func externalCAProviderDeps(w *Wiring) *appconnregistry.Deps {
	policy := HostEgressPolicy(w.Infra.Config, false)
	client := policy.HTTPClient(30 * time.Second)
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	env := &appConnectionInstanceEnv{db: w.Infra.DB, rootKey: lazyRootKeyCipher{w}, logger: w.Logger}
	return &appconnregistry.Deps{Egress: policy, HTTPClient: client, Env: env.AppConnectionEnv, SiteURL: w.Infra.Config.SiteURL, Cloud: w.Infra.Config.IsCloud}
}

type azureEnrollmentPages struct{ deps *appconnregistry.Deps }

func (p azureEnrollmentPages) TemplatePage(ctx context.Context, conn *appconnmodels.Revealed) (string, error) {
	status, body, err := azureadcsconn.TemplatePage(ctx, p.deps, conn.Credentials)
	if err != nil {
		return "", err
	}
	if status != http.StatusOK {
		return "", fmt.Errorf("azure AD CS web enrollment answered %d", status)
	}
	return body, nil
}

type externalCAAudit struct{ audit *auditlog.Service }

func (a externalCAAudit) Record(ctx context.Context, actor *auth.Identity, event *extcahandler.AuditEvent) error {
	var ev auditlog.Event
	id := event.CAID.String()
	switch event.Type {
	case extcahandler.AuditList:
		ev.Type = auditlog.EventTypeGetCas
		ev.Metadata = auditlog.GetCAsEventMetadata{CAIDs: event.CAIDs}
	case extcahandler.AuditGet:
		ev.Type = auditlog.EventTypeGetCa
		ev.Metadata = auditlog.GetCaEventMetadata{CAID: id, Name: event.Name}
	case extcahandler.AuditCreate:
		ev.Type = auditlog.EventTypeCreateCa
		ev.Metadata = auditlog.CreateCaEventMetadata{CAID: id, Name: event.Name, HasDeleteProtection: &event.HasDeleteProtection}
	case extcahandler.AuditUpdate:
		ev.Type = auditlog.EventTypeUpdateCa
		ev.Metadata = auditlog.UpdateCaEventMetadata{CAID: id, Name: event.Name, Status: event.Status, HasDeleteProtection: &event.HasDeleteProtection}
	case extcahandler.AuditDelete:
		ev.Type = auditlog.EventTypeDeleteCa
		ev.Metadata = auditlog.DeleteCaEventMetadata{CAID: id, Name: event.Name}
	case extcahandler.AuditAzureADCSTemplates:
		ev.Type = auditlog.EventTypeGetAzureAdTemplates
		ev.Metadata = auditlog.GetAzureAdCsTemplatesEventMetadata{CAID: id, Amount: event.Amount}
	default:
		return errutil.InternalServer("Failed to record the audit log").WithErrf("externalCAAudit.Record: unknown event %q", event.Type)
	}
	return a.audit.RecordOrFail(ctx, actor, &auditlog.RecordInput{Event: ev, ProjectID: event.ProjectID})
}

// internalCALister renders the project's internal CAs for the combined listing, as
// listCertificateAuthoritiesByProjectId does for the internal type.
// TODO(port): ca-internal. List internal CAs through the certauthority service once it is on the base branch.
type internalCALister struct {
	db         pg.DB
	permission externalCAPermission
}

type internalCAConfiguration struct {
	Type                                  string   `json:"type"`
	FriendlyName                          string   `json:"friendlyName"`
	CommonName                            string   `json:"commonName"`
	Organization                          string   `json:"organization"`
	OU                                    string   `json:"ou"`
	Country                               string   `json:"country"`
	Province                              string   `json:"province"`
	Locality                              string   `json:"locality"`
	NotBefore                             *string  `json:"notBefore,omitempty"`
	NotAfter                              *string  `json:"notAfter,omitempty"`
	MaxPathLength                         *int32   `json:"maxPathLength"`
	KeyAlgorithm                          string   `json:"keyAlgorithm"`
	KeySource                             *string  `json:"keySource,omitempty"`
	ExternalKeyID                         *string  `json:"externalKeyId,omitempty"`
	PostQuantumExternalKeyID              *string  `json:"postQuantumExternalKeyId,omitempty"`
	DN                                    string   `json:"dn"`
	ParentCAID                            *string  `json:"parentCaId"`
	SerialNumber                          *string  `json:"serialNumber"`
	ActiveCACertID                        *string  `json:"activeCaCertId"`
	CRLDistributionPointURLs              []string `json:"crlDistributionPointUrls"`
	DisableManagedCRLDistributionPointURL bool     `json:"disableManagedCrlDistributionPointUrl"`
	IsOCSPEnabled                         bool     `json:"isOcspEnabled"`
	CRLValidityDays                       int32    `json:"crlValidityDays"`
}

type internalCA struct {
	ID                   uuid.UUID               `json:"id"`
	ProjectID            string                  `json:"projectId"`
	EnableDirectIssuance bool                    `json:"enableDirectIssuance"`
	Name                 string                  `json:"name"`
	HasDeleteProtection  bool                    `json:"hasDeleteProtection"`
	Status               string                  `json:"status"`
	Type                 string                  `json:"type"`
	Configuration        internalCAConfiguration `json:"configuration"`
}

func (l internalCALister) ListInternal(ctx context.Context, actor *auth.Identity, projectID string) ([]extcahandler.InternalCA, error) {
	readable, err := l.permission.ReadableCAs(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	rows, err := l.db.Replica().Query(ctx, `
		SELECT ca.id, ca."projectId", ca."enableDirectIssuance", ca.name, ca."hasDeleteProtection", ca.status,
			ica.type, ica."friendlyName", ica."commonName", ica.organization, ica.ou, ica.country, ica.province,
			ica.locality, ica."notBefore", ica."notAfter", ica."maxPathLength", ica."keyAlgorithm",
			sec."keySource", sec."externalKeyId", sec."postQuantumExternalKeyId", ica.dn, ica."parentCaId"::text,
			ica."serialNumber", ica."activeCaCertId"::text, ica."crlDistributionPointUrls",
			ica."disableManagedCrlDistributionPointUrl", ica."isOcspEnabled", ica."crlValidityDays"
		FROM certificate_authorities ca
		JOIN internal_certificate_authorities ica ON ica."caId" = ca.id
		LEFT JOIN certificate_authority_secret sec ON sec."caId" = ca.id
		WHERE ca."projectId" = @projectId
		ORDER BY ca."createdAt" ASC, ca.id ASC`, pgx.NamedArgs{"projectId": projectID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to list certificate authorities").WithErrf("internalCALister.ListInternal(%s): %w", projectID, err)
	}
	defer rows.Close()
	var out []extcahandler.InternalCA
	for rows.Next() {
		var ca internalCA
		var notBefore, notAfter *time.Time
		cfg := &ca.Configuration
		if err := rows.Scan(&ca.ID, &ca.ProjectID, &ca.EnableDirectIssuance, &ca.Name, &ca.HasDeleteProtection, &ca.Status,
			&cfg.Type, &cfg.FriendlyName, &cfg.CommonName, &cfg.Organization, &cfg.OU, &cfg.Country, &cfg.Province,
			&cfg.Locality, &notBefore, &notAfter, &cfg.MaxPathLength, &cfg.KeyAlgorithm,
			&cfg.KeySource, &cfg.ExternalKeyID, &cfg.PostQuantumExternalKeyID, &cfg.DN, &cfg.ParentCAID,
			&cfg.SerialNumber, &cfg.ActiveCACertID, &cfg.CRLDistributionPointURLs,
			&cfg.DisableManagedCRLDistributionPointURL, &cfg.IsOCSPEnabled, &cfg.CRLValidityDays); err != nil {
			return nil, errutil.DatabaseErr("Failed to list certificate authorities").WithErrf("internalCALister.ListInternal: %w", err)
		}
		if !readable(ca.Name) {
			continue
		}
		ca.Type = "internal"
		cfg.NotBefore, cfg.NotAfter = isoTime(notBefore), isoTime(notAfter)
		if cfg.CRLDistributionPointURLs == nil {
			cfg.CRLDistributionPointURLs = []string{}
		}
		body, err := json.Marshal(ca)
		if err != nil {
			return nil, errutil.InternalServer("Failed to list certificate authorities").WithErrf("internalCALister.ListInternal: %w", err)
		}
		out = append(out, extcahandler.InternalCA{ID: ca.ID, JSON: body})
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Failed to list certificate authorities").WithErrf("internalCALister.ListInternal: %w", err)
	}
	return out, nil
}

// isoTime formats like JavaScript's Date.toISOString.
func isoTime(t *time.Time) *string {
	if t == nil {
		return nil
	}
	s := t.UTC().Format("2006-01-02T15:04:05.000Z")
	return &s
}
