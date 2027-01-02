package server

import (
	"context"
	"fmt"

	"github.com/google/uuid"

	pamfolderhandler "github.com/infisical/api/internal/domain/pam/folder/handler"
	pamfoldermodels "github.com/infisical/api/internal/domain/pam/folder/models"
	pamfolderservice "github.com/infisical/api/internal/domain/pam/folder/service"
	pamfolderstore "github.com/infisical/api/internal/domain/pam/folder/store"
	pampermissionmodels "github.com/infisical/api/internal/domain/pam/permission/models"
	pampermissionservice "github.com/infisical/api/internal/domain/pam/permission/service"
	pamprojectservice "github.com/infisical/api/internal/domain/pam/project/service"
	alertservice "github.com/infisical/api/internal/domain/platform/alerting/service"
	alertstore "github.com/infisical/api/internal/domain/platform/alerting/store"
	approvalsservice "github.com/infisical/api/internal/domain/platform/approvals/service"
	inappmodels "github.com/infisical/api/internal/domain/platform/inappnotifications/models"
	inappservice "github.com/infisical/api/internal/domain/platform/inappnotifications/service"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	licenses "github.com/infisical/api/internal/domain/platform/license/service"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func init() {
	var handler *pamfolderhandler.Handler
	RegisterDomain(Domain{
		Name: "pam/folder",
		Build: func(_ context.Context, w *Wiring) error {
			folders := pamfolderstore.NewPostgres(pgtx.PoolConn(w.Infra.DB))
			svc := pamfolderservice.New(&pamfolderservice.Deps{
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) pamfolderservice.Stores {
					return pamfolderservice.Stores{Folders: pamfolderstore.NewPostgres(c)}
				}),
				Folders:     folders,
				Products:    pamProductMembership{w.Services.Platform.Permission},
				Permissions: pamPermissions{w},
				OrgAdmins:   pamOrgAdmins{w.Services.Platform.Permission},
				Limits:      pamFolderLimits{w},
				Cleanup:     pamFolderCleanup{w},
				Notifier:    pamFolderNotifier{w},
				Events:      pamFolderEvents{w: w, audit: w.Services.Platform.AuditLog},
				Logger:      w.Logger,
			})
			handler = pamfolderhandler.New(svc, pamProjects{w})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/pam/folders", func(r *route.Router) {
				handler.Register(r)
				pamMembershipHandler.RegisterFolderMembers(r)
			})
		},
	})
}

// pamPermissions and pamProjects resolve at call time: wiring builds the PAM domains in file-name order.
type pamPermissions struct{ w *Wiring }

func (p pamPermissions) GetPermission(ctx context.Context, caller pampermissionservice.Caller, projectID, folderID, accountID string) (*pampermissionmodels.Permission, error) {
	return Resolve[*pampermissionservice.Service](p.w, ProvidedPamPermission).GetPermission(ctx, caller, projectID, folderID, accountID)
}

func (p pamPermissions) ResourceIDsWithActions(ctx context.Context, caller pampermissionservice.Caller, projectID string, filter pampermissionmodels.ActionFilter) (pampermissionservice.ResourceIDs, error) {
	return Resolve[*pampermissionservice.Service](p.w, ProvidedPamPermission).ResourceIDsWithActions(ctx, caller, projectID, filter)
}

type pamProjects struct{ w *Wiring }

func (p pamProjects) Resolve(ctx context.Context, orgID uuid.UUID) (string, error) {
	return Resolve[*pamprojectservice.Service](p.w, ProvidedPamProject).Resolve(ctx, orgID)
}

// pamProductMembership ports verifyPamProductMembership: a project permission on a project of type pam.
type pamProductMembership struct{ permission *permission.Service }

func (p pamProductMembership) Verify(ctx context.Context, actor *auth.Identity, projectID string) (bool, error) {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectType("pam"),
	})
	if err != nil {
		return false, err
	}
	return result.HasRole("admin"), nil
}

// pamOrgAdmins holds the org Admin role check.
// TODO(port): organizations. Replace with the org permission service's hasRole.
type pamOrgAdmins struct{ permission *permission.Service }

func (p pamOrgAdmins) IsOrgAdmin(ctx context.Context, actor *auth.Identity) (bool, error) {
	grants, member, err := p.permission.ListOrgGrants(ctx, actor.Actor, actor.ActorID, actor.OrgID)
	if err != nil || !member {
		return false, err
	}
	for _, g := range grants {
		if g.Role == "admin" {
			return true, nil
		}
	}
	return false, nil
}

type pamFolderLimits struct{ w *Wiring }

func (l pamFolderLimits) AssertFolderWithin(ctx context.Context, orgID uuid.UUID, used func() (int, error)) error {
	limits := Resolve[*licenses.Service](l.w, licenseServiceName).GetResourceLimits(ctx, orgID.String())
	if limits.Max(license.ResourcePamFoldersPerOrg) == nil {
		return nil
	}
	n, err := used()
	if err != nil {
		return err
	}
	return limits.AssertWithin(license.ResourcePamFoldersPerOrg, n, 1, func(max int) string {
		return fmt.Sprintf("Your organization already has the maximum of %d PAM folders. Delete folders you no longer use before creating another.", max)
	})
}

type pamFolderCleanup struct{ w *Wiring }

func (c pamFolderCleanup) FolderDeleted(ctx context.Context, tx *pgtx.Tx, folderID uuid.UUID) error {
	if err := Resolve[*approvalsservice.Service](c.w, "platform/approvals").ReapScope(ctx, tx, "pam-access", "pam-folder", folderID.String()); err != nil {
		return err
	}
	_, err := Resolve[*alertservice.Service](c.w, AlertingServiceName).DeleteForResources(ctx, tx, alertstore.Selector{
		ResourceType: pamfoldermodels.ResourceType, ResourceIDs: []string{folderID.String()},
	})
	return err
}

type pamFolderNotifier struct{ w *Wiring }

func (n pamFolderNotifier) FolderAdminAccessIssued(ctx context.Context, notice pamfolderservice.AdminAccessNotice) error {
	notifications := make([]inappservice.CreateInput, 0, len(notice.Recipients))
	var emails []string
	for _, r := range notice.Recipients {
		notifications = append(notifications, inappservice.CreateInput{
			UserID: r.UserID.String(), OrgID: notice.OrgID.String(), Type: inappmodels.TypePamFolderAdminAccessIssued,
			Title: "Direct Folder Access Issued",
			Body:  fmt.Sprintf("The organization admin **%s** has self-issued admin access to the folder **%s**.", notice.ActorName, notice.FolderName),
			Link:  fmt.Sprintf("/organizations/%s/pam/accounts", notice.OrgID),
		})
		if r.Email != "" {
			emails = append(emails, r.Email)
		}
	}
	if err := Resolve[*inappservice.Service](n.w, InAppNotificationsService).CreateUserNotifications(ctx, notifications); err != nil {
		return err
	}
	if len(emails) == 0 {
		return nil
	}
	_, err := Resolve[mail.Mailer](n.w, Mailer).SendMail(ctx, mail.Message{
		Template: mail.TemplatePamFolderAdminAccess, SubjectLine: "Organization Admin PAM Folder Direct Access Issued", Recipients: emails,
		Substitutions: map[string]any{"actorName": notice.ActorName, "folderName": notice.FolderName},
	})
	return err
}

type pamFolderEvents struct {
	w     *Wiring
	audit *auditlog.Service
}

func (e pamFolderEvents) Audit(ctx context.Context, actor *auth.Identity, projectID string, event pamfolderservice.Event) {
	f := event.Folder
	var audit auditlog.Event
	switch event.Kind {
	case pamfolderservice.EventCreated:
		audit = auditlog.Event{Type: auditlog.EventTypePamFolderCreate,
			Metadata: auditlog.PamFolderCreateEventMetadata{FolderID: f.ID.String(), Name: f.Name, Description: event.Description}}
	case pamfolderservice.EventUpdated:
		audit = auditlog.Event{Type: auditlog.EventTypePamFolderUpdate,
			Metadata: auditlog.PamFolderUpdateEventMetadata{FolderID: f.ID.String(), Name: event.Name, Description: event.Description}}
	case pamfolderservice.EventDeleted:
		audit = auditlog.Event{Type: auditlog.EventTypePamFolderDelete,
			Metadata: auditlog.PamFolderDeleteEventMetadata{FolderID: f.ID.String(), FolderName: f.Name}}
	case pamfolderservice.EventOrgAdminAccess:
		audit = auditlog.Event{Type: auditlog.EventTypeOrgAdminAccessPamFolder,
			Metadata: auditlog.OrgAdminAccessPamFolderEventMetadata{FolderID: f.ID.String(), FolderName: f.Name, PreviousRole: event.PreviousRole}}
	}
	e.audit.Record(ctx, actor, &auditlog.RecordInput{ProjectID: projectID, Event: audit})
}

func (e pamFolderEvents) Track(ctx context.Context, actor *auth.Identity, event pamfolderservice.Event) {
	var name telemetrymodels.Event
	switch event.Kind {
	case pamfolderservice.EventCreated:
		name = telemetrymodels.EventPamFolderCreated
	case pamfolderservice.EventUpdated:
		name = telemetrymodels.EventPamFolderUpdated
	case pamfolderservice.EventDeleted:
		name = telemetrymodels.EventPamFolderDeleted
	default:
		return
	}
	Resolve[*telemetryservice.Service](e.w, telemetryServiceName).Record(ctx, telemetryservice.Event{
		Name: name, DistinctID: telemetryservice.DistinctID(actor),
		OrganizationID: actor.OrgID.String(), OrganizationName: actor.OrgName,
		Properties: map[string]any{"orgId": actor.OrgID.String()},
	})
}
