package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	discoveryhandler "github.com/infisical/api/internal/domain/pam/discovery/handler"
	discoveryservice "github.com/infisical/api/internal/domain/pam/discovery/service"
	discoverystore "github.com/infisical/api/internal/domain/pam/discovery/store"
	gatewayservice "github.com/infisical/api/internal/domain/platform/gateway/service"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/projectid"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *discoveryhandler.Handler
	RegisterDomain(Domain{
		Name: "pam/discovery",
		Build: func(ctx context.Context, w *Wiring) error {
			svc := discoveryservice.New(ctx, w.Logger, &discoveryservice.Deps{
				Store:      discoverystore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Permission: pamProductPermission{w.Services.Platform.Permission},
				Accounts:   pamDiscoveryAccounts{w: w, conn: pgtx.PoolConn(w.Infra.DB)},
				Access: pamDiscoveryAccess{access: approvalTypeAccess{
					project: approvalProjectRoles{w.Services.Platform.Permission}, conn: pgtx.PoolConn(w.Infra.DB),
				}},
				Gateways: pamDiscoveryGateways{w: w, org: appConnectionPermission{w.Services.Platform.Permission}},
				Limits:   pamDiscoveryLimits{w: w, conn: pgtx.PoolConn(w.Infra.DB)},
			})
			Provide(w, "pam/discovery", svc)
			handler = discoveryhandler.New(svc, pamDiscoveryAudit{w.Services.Platform.AuditLog}, pamProjectMiddleware(w))
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/pam/discovery-sources", handler.Register)
		},
	})
}

// pamProjectMiddleware resolves the organization's PAM project for PAM routes.
// TODO(port): pam-core — the TS resolver creates the project on first use; until pam-core is ported this only
// finds one that already exists.
func pamProjectMiddleware(w *Wiring) func(http.Handler) http.Handler {
	return projectid.InjectPAM(existingPAMProject{w.Infra.DB}, httpx.NewErrorWriter(w.Logger).Write)
}

type existingPAMProject struct{ db pg.DB }

func (p existingPAMProject) Resolve(ctx context.Context, orgID string) (string, error) {
	var id string
	err := p.db.Primary().QueryRow(ctx,
		`SELECT id FROM projects WHERE "orgId" = $1 AND type = 'pam' ORDER BY "createdAt" ASC LIMIT 1`, orgID).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", errutil.NotFound("PAM project for organization with ID '%s' not found", orgID)
	}
	if err != nil {
		return "", errutil.DatabaseErr("Failed to resolve PAM project").WithErrf("existingPAMProject.Resolve(org=%s): %w", orgID, err)
	}
	return id, nil
}

// pamProductPermission checks PAM product membership. PamProductRole.Admin is stored as the "admin" project role.
type pamProductPermission struct{ permission *permission.Service }

func (p pamProductPermission) IsProductAdmin(ctx context.Context, actor *auth.Identity, projectID string) (bool, error) {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypePAM,
	})
	if err != nil {
		return false, err
	}
	return result.HasRole("admin"), nil
}

type pamDiscoveryAudit struct{ audit *auditlog.Service }

func (a pamDiscoveryAudit) RecordSourceDeleted(ctx context.Context, actor *auth.Identity, event discoveryhandler.AuditEvent) error {
	return a.audit.RecordOrFail(ctx, actor, &auditlog.RecordInput{
		ProjectID: event.ProjectID,
		Event: auditlog.Event{
			Type: auditlog.EventTypePamDiscoverySourceDelete,
			Metadata: auditlog.PamDiscoverySourceDeleteEventMetadata{
				SourceID: event.SourceID.String(), DiscoveryType: string(event.DiscoveryType),
			},
		},
	})
}

func (a pamDiscoveryAudit) RecordSourceCreated(ctx context.Context, actor *auth.Identity, event discoveryhandler.AuditEvent) error {
	return a.audit.RecordOrFail(ctx, actor, &auditlog.RecordInput{
		ProjectID: event.ProjectID,
		Event: auditlog.Event{
			Type: auditlog.EventTypePamDiscoverySourceCreate,
			Metadata: auditlog.PamDiscoverySourceCreateEventMetadata{
				SourceID: event.SourceID.String(), DiscoveryType: string(event.DiscoveryType), Name: event.Name,
			},
		},
	})
}

func (a pamDiscoveryAudit) RecordSourceUpdated(ctx context.Context, actor *auth.Identity, event discoveryhandler.AuditEvent) error {
	return a.audit.RecordOrFail(ctx, actor, &auditlog.RecordInput{
		ProjectID: event.ProjectID,
		Event: auditlog.Event{
			Type: auditlog.EventTypePamDiscoverySourceUpdate,
			Metadata: auditlog.PamDiscoverySourceUpdateEventMetadata{
				SourceID: event.SourceID.String(), DiscoveryType: string(event.DiscoveryType),
			},
		},
	})
}

// pamDiscoveryAccounts reads a credential account and, for the types whose auth method decides whether
// discovery may use it, its decrypted auth method.
// TODO(port): pam-core — replace with the PAM account service once it is ported.
type pamDiscoveryAccounts struct {
	w    *Wiring
	conn pgtx.Conn
}

func (p pamDiscoveryAccounts) FindCredentialAccount(ctx context.Context, projectID string, id uuid.UUID) (*discoveryservice.CredentialAccount, error) {
	account := &discoveryservice.CredentialAccount{ID: id}
	var encrypted []byte
	var folderID *string
	err := p.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT a.name, t.type, a."folderId"::text, a."encryptedCredentials"
		FROM pam_accounts a JOIN pam_account_templates t ON t.id = a."templateId"
		WHERE a.id = $1 AND a."projectId" = $2`, id, projectID).Scan(&account.Name, &account.AccountType, &folderID, &encrypted)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent account is reported by the service
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to look up PAM account").WithErr(err)
	}
	account.FolderID = folderID
	switch account.AccountType {
	case "ssh", "postgres", "mssql":
	default:
		return account, nil
	}
	cipher, err := Resolve[*kmsservice.DataKeys](p.w, KmsCoreDataKeys).ProjectCipher(ctx, projectID)
	if err != nil {
		return nil, err
	}
	plain, err := cipher.Decrypt(encrypted)
	if err != nil {
		return nil, errutil.InternalServer("Failed to decrypt PAM account credentials").WithErr(err)
	}
	var credentials struct {
		AuthMethod string `json:"authMethod"`
	}
	if err := json.Unmarshal(plain, &credentials); err != nil {
		return nil, errutil.InternalServer("Failed to read PAM account credentials").WithErr(err)
	}
	account.AuthMethod = credentials.AuthMethod
	return account, nil
}

type pamDiscoveryAccess struct{ access approvalTypeAccess }

func (p pamDiscoveryAccess) AssertAccountAction(ctx context.Context, actor *auth.Identity, projectID string, account *discoveryservice.CredentialAccount, action discoveryservice.AccountAction) error {
	subject := &approvalPAMAccount{}
	subject.AccountID = account.ID.String()
	if account.FolderID != nil {
		subject.FolderID = *account.FolderID
	}
	allows := func(slug string) bool {
		return slug == "admin" || slug == "operator" || (slug == "connector" && action == discoveryservice.ActionLaunchSessions)
	}
	ok, err := p.access.pamAccountRole(ctx, actor, projectID, subject, allows)
	if err != nil {
		return err
	}
	if !ok {
		return errutil.PermissionDenied(string(action), "pam-resource", []any{})
	}
	return nil
}

type pamDiscoveryGateways struct {
	w   *Wiring
	org appConnectionPermission
}

func (g pamDiscoveryGateways) ValidateAttachment(ctx context.Context, actor *auth.Identity, gatewayID, gatewayPoolID, previousGatewayID *uuid.UUID) error {
	attach := Resolve[*gatewayservice.AttachService](g.w, GatewayAttachServiceName)
	if gatewayID != nil {
		if err := attach.AssertGatewayBindingInOrg(ctx, gatewayID.String(), "", actor.OrgID.String()); err != nil {
			var notFound *errutil.Error
			if errors.As(err, &notFound) && notFound.Status == http.StatusNotFound {
				return errutil.NotFound("Gateway not found in your organization")
			}
			return err
		}
		checker, err := g.org.Org(ctx, actor, actor.OrgID)
		if err != nil {
			return err
		}
		if err := checker.(appConnectionChecker).AssertAttachGateways(); err != nil {
			return err
		}
		previous := ""
		if previousGatewayID != nil {
			previous = previousGatewayID.String()
		}
		if err := attach.AssertIndividualGatewayAllowed(ctx, actor.OrgID.String(), gatewayID.String(), previous, ""); err != nil {
			return err
		}
	}
	if gatewayPoolID != nil {
		return attach.ResolveAttachableGatewayFromPool(ctx, actor, gatewayPoolID.String(), actor.OrgID.String())
	}
	return nil
}

// pamDiscoveryLimits counts sources in every PAM project of the organization tree.
type pamDiscoveryLimits struct {
	w    *Wiring
	conn pgtx.Conn
}

func (l pamDiscoveryLimits) AssertDiscoverySourcesWithin(ctx context.Context, actor *auth.Identity) error {
	limits := Resolve[*licenseservice.Service](l.w, licenseServiceName).GetResourceLimits(ctx, actor.OrgID.String())
	if limits.Max(licensemodels.ResourcePamDiscoverySourcesPerOrg) == nil {
		return nil
	}
	root := actor.RootOrgID
	if root == uuid.Nil {
		root = actor.OrgID
	}
	var used int
	err := l.conn.Reader(pgtx.Primary).QueryRow(ctx, `
		SELECT COUNT(s.id) FROM pam_discovery_sources s
		WHERE s."projectId" IN (
			SELECT p.id FROM projects p
			WHERE p.type = 'pam' AND p."deleteAfter" IS NULL
				AND p."orgId" IN (SELECT o.id FROM organizations o WHERE o.id = $1 OR o."rootOrgId" = $1))`, root).Scan(&used)
	if err != nil {
		return errutil.DatabaseErr("Failed to count PAM discovery sources").WithErr(err)
	}
	return limits.AssertWithin(licensemodels.ResourcePamDiscoverySourcesPerOrg, used, 1, func(limitMax int) string {
		return fmt.Sprintf("Your organization already has the maximum of %d PAM discovery sources. Delete discovery sources you no longer use before creating another.", limitMax)
	})
}
