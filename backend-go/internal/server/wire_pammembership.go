package server

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/infisical/gocasl"
	"github.com/jackc/pgx/v5"

	pammembershiphandler "github.com/infisical/api/internal/domain/pam/membership/handler"
	pammembershipmodels "github.com/infisical/api/internal/domain/pam/membership/models"
	pammembershipservice "github.com/infisical/api/internal/domain/pam/membership/service"
	pammembershipstore "github.com/infisical/api/internal/domain/pam/membership/store"
	accesscontrolstore "github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	approvalsservice "github.com/infisical/api/internal/domain/platform/approvals/service"
	approvalsstore "github.com/infisical/api/internal/domain/platform/approvals/store"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	licenses "github.com/infisical/api/internal/domain/platform/license/service"
	telemetrymodels "github.com/infisical/api/internal/domain/platform/telemetry/models"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// pamMembershipHandler is also mounted by wire_pamfolder, which owns the /api/v1/pam/folders prefix.
var pamMembershipHandler *pammembershiphandler.Handler

func init() {
	RegisterDomain(Domain{
		Name: "pam/membership",
		Build: func(_ context.Context, w *Wiring) error {
			svc := pammembershipservice.New(&pammembershipservice.Deps{
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) pammembershipservice.Stores {
					return pammembershipservice.Stores{Members: pammembershipstore.NewPostgres(c), Locks: pamMembershipLocks{accesscontrolstore.NewLocksPostgres(c)}}
				}),
				Members:     pammembershipstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Products:    pamProductPermission{w.Services.Platform.Permission},
				Permissions: pamPermissions{w},
				Directory:   pamMembershipDirectory{w.Infra.DB},
				Sessions:    newPamSessionRevocations(w),
				Approvals:   pamMembershipApprovals{w},
				Limits:      pamMembershipLimits{w},
				Meter:       pamProjectAdapters{w},
				Events:      pamMembershipEvents{w: w, audit: w.Services.Platform.AuditLog},
				Logger:      w.Logger,
			})
			pamMembershipHandler = pammembershiphandler.New(svc, pamProjects{w})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/pam/memberships", pamMembershipHandler.RegisterProduct)
			// TODO(port): pam-accounts. The account routes share this prefix and must register on the same router.
			w.Router.Route("/api/v1/pam/accounts", pamMembershipHandler.RegisterAccountMembers)
		},
	})
}

type pamMembershipLocks struct{ locks accesscontrolstore.Locks }

func (l pamMembershipLocks) OrgAccess(ctx context.Context, rootOrgID uuid.UUID, actorIDs []uuid.UUID) error {
	return l.locks.OrgAccess(ctx, rootOrgID, actorIDs)
}

func (l pamMembershipLocks) ProjectAdmins(ctx context.Context, projectID string) error {
	return l.locks.LastAdmin(ctx, accesscontrolstore.LockScopeProject, projectID)
}

type pamProductPermission struct{ permission *permission.Service }

func (p pamProductPermission) result(ctx context.Context, actor *auth.Identity, projectID string) (*permission.GetProjectPermissionResult, error) {
	return p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectType("pam"),
	})
}

func (p pamProductPermission) IsAdmin(ctx context.Context, actor *auth.Identity, projectID string) (bool, error) {
	result, err := p.result(ctx, actor, projectID)
	if err != nil {
		return false, err
	}
	return result.HasRole("admin"), nil
}

func (p pamProductPermission) AssertRead(ctx context.Context, actor *auth.Identity, projectID, subject string) error {
	result, err := p.result(ctx, actor, projectID)
	if err != nil {
		return err
	}
	allowed := gocasl.Can(result.Permission.Ability, project.MemberActionRead, project.MemberSubject{})
	if subject == project.SubIdentity {
		allowed = gocasl.Can(result.Permission.Ability, project.IdentityActionRead, project.IdentitySubject{})
	}
	if !allowed {
		return errutil.Forbidden("You are not allowed to read on %s", subject).WithName("PermissionDenied")
	}
	return nil
}

// pamMembershipDirectory reads users, groups, identities, folders and accounts.
// TODO(port): users, groups, identities, pam-accounts. Replace the queries with those services once ported.
type pamMembershipDirectory struct{ db pg.DB }

func noRow[T any](v *T, err error) (*T, error) {
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find").WithErr(err)
	}
	return v, nil
}

func (d pamMembershipDirectory) User(ctx context.Context, id uuid.UUID) (*pammembershipmodels.UserRecord, error) {
	u := &pammembershipmodels.UserRecord{}
	err := d.db.Primary().QueryRow(ctx, `SELECT id, email, username FROM users WHERE id = $1`, id).Scan(&u.ID, &u.Email, &u.Username)
	return noRow(u, err)
}

func (d pamMembershipDirectory) GroupExists(ctx context.Context, id uuid.UUID) (bool, error) {
	var ok bool
	if err := d.db.Primary().QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM groups WHERE id = $1)`, id).Scan(&ok); err != nil {
		return false, errutil.DatabaseErr("Failed to find group").WithErr(err)
	}
	return ok, nil
}

func (d pamMembershipDirectory) Identity(ctx context.Context, id uuid.UUID) (*pammembershipmodels.IdentityRecord, error) {
	i := &pammembershipmodels.IdentityRecord{}
	err := d.db.Primary().QueryRow(ctx, `SELECT id, name, "orgId", "projectId" FROM identities WHERE id = $1`, id).Scan(&i.ID, &i.Name, &i.OrgID, &i.ProjectID)
	return noRow(i, err)
}

func (d pamMembershipDirectory) Identities(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID]pammembershipmodels.IdentityRecord, error) {
	out := map[uuid.UUID]pammembershipmodels.IdentityRecord{}
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := d.db.Primary().Query(ctx, `SELECT id, name, "orgId", "projectId" FROM identities WHERE id = ANY($1)`, ids)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find identities").WithErr(err)
	}
	defer rows.Close()
	for rows.Next() {
		var i pammembershipmodels.IdentityRecord
		if err := rows.Scan(&i.ID, &i.Name, &i.OrgID, &i.ProjectID); err != nil {
			return nil, errutil.DatabaseErr("Failed to find identities").WithErr(err)
		}
		out[i.ID] = i
	}
	return out, rows.Err()
}

func (d pamMembershipDirectory) FolderExists(ctx context.Context, projectID string, id uuid.UUID) (bool, error) {
	var ok bool
	if err := d.db.Primary().QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pam_folders WHERE id = $1 AND "projectId" = $2)`, id, projectID).Scan(&ok); err != nil {
		return false, errutil.DatabaseErr("Failed to find folder").WithErr(err)
	}
	return ok, nil
}

func (d pamMembershipDirectory) Account(ctx context.Context, id uuid.UUID) (*pammembershipmodels.Account, error) {
	a := &pammembershipmodels.Account{}
	err := d.db.Primary().QueryRow(ctx, `SELECT id, "projectId", "folderId" FROM pam_accounts WHERE id = $1`, id).Scan(&a.ID, &a.ProjectID, &a.FolderID)
	return noRow(a, err)
}

// UsersByIdentifier matches usernames exactly, then resolves the rest through the SSO aliases (OIDC, SAML, LDAP) of
// the org and its root org, exactly and case-sensitively. An identifier whose aliases belong to more than one user is
// ambiguous; aliases of ghost users never resolve.
// TODO(port): user-accounts. Spec: federatedAccountService.queryOrgMemberAccounts; call that service once it is ported.
func (d pamMembershipDirectory) UsersByIdentifier(ctx context.Context, orgID uuid.UUID, identifiers []string) (map[string]uuid.UUID, []string, error) {
	out := map[string]uuid.UUID{}
	rows, err := d.db.Primary().Query(ctx, `SELECT id, username FROM users WHERE username = ANY($1)`, identifiers)
	if err != nil {
		return nil, nil, errutil.DatabaseErr("Failed to find users").WithErr(err)
	}
	for rows.Next() {
		var id uuid.UUID
		var username string
		if err := rows.Scan(&id, &username); err != nil {
			rows.Close()
			return nil, nil, errutil.DatabaseErr("Failed to find users").WithErr(err)
		}
		out[username] = id
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, nil, errutil.DatabaseErr("Failed to find users").WithErr(err)
	}

	unmatched := []string{}
	for _, identifier := range identifiers {
		if _, ok := out[identifier]; !ok && identifier != "" {
			unmatched = append(unmatched, identifier)
		}
	}
	if len(unmatched) == 0 {
		return out, nil, nil
	}
	aliases, err := d.db.Primary().Query(ctx, `SELECT a."externalId", a."userId", COALESCE(u."isGhost", false)
FROM user_aliases a LEFT JOIN users u ON u.id = a."userId"
WHERE a."externalId" = ANY(@identifiers) AND a."aliasType" IN ('oidc', 'saml', 'ldap')
  AND (a."orgId" = @orgId OR a."orgId" = (SELECT "rootOrgId" FROM organizations WHERE id = @orgId))`,
		pgx.NamedArgs{"identifiers": unmatched, "orgId": orgID})
	if err != nil {
		return nil, nil, errutil.DatabaseErr("Find user aliases by SSO external ids").WithErr(err)
	}
	defer aliases.Close()
	owners := map[string]map[uuid.UUID]bool{}
	ghosts := map[uuid.UUID]bool{}
	for aliases.Next() {
		var externalID string
		var userID uuid.UUID
		var ghost bool
		if err := aliases.Scan(&externalID, &userID, &ghost); err != nil {
			return nil, nil, errutil.DatabaseErr("Find user aliases by SSO external ids").WithErr(err)
		}
		if owners[externalID] == nil {
			owners[externalID] = map[uuid.UUID]bool{}
		}
		owners[externalID][userID] = true
		if ghost {
			ghosts[userID] = true
		}
	}
	if err := aliases.Err(); err != nil {
		return nil, nil, errutil.DatabaseErr("Find user aliases by SSO external ids").WithErr(err)
	}
	var ambiguous []string
	for _, identifier := range unmatched {
		users := owners[identifier]
		if len(users) > 1 {
			ambiguous = append(ambiguous, identifier)
			continue
		}
		for userID := range users {
			if !ghosts[userID] {
				out[identifier] = userID
			}
		}
	}
	return out, ambiguous, nil
}

type pamMembershipApprovals struct{ w *Wiring }

func (a pamMembershipApprovals) RemoveFromFolderPolicies(ctx context.Context, tx *pgtx.Tx, projectID string, folderID *uuid.UUID, s pammembershipmodels.Subject) error {
	scopeType := "pam-folder"
	filter := approvalsstore.ApproverSubjectFilter{ProjectID: projectID, ScopeType: &scopeType}
	if folderID != nil {
		id := folderID.String()
		filter.ScopeID = &id
	}
	id := s.ID.String()
	if s.Kind == pammembershipmodels.KindUser {
		filter.UserID = &id
	} else {
		filter.GroupID = &id
	}
	approvals := Resolve[*approvalsservice.Service](a.w, "platform/approvals")
	if err := approvals.RemoveApprover(ctx, tx, filter); err != nil {
		return err
	}
	return approvals.RemoveBypasser(ctx, tx, filter)
}

type pamMembershipLimits struct{ w *Wiring }

func (l pamMembershipLimits) ResourceLimits(ctx context.Context, orgID uuid.UUID) license.ResourceLimits {
	return Resolve[*licenses.Service](l.w, licenseServiceName).GetResourceLimits(ctx, orgID.String())
}

type pamMembershipEvents struct {
	w     *Wiring
	audit *auditlog.Service
}

func pamOptionalID(id *uuid.UUID) *string {
	if id == nil {
		return nil
	}
	s := id.String()
	return &s
}

func (e pamMembershipEvents) Record(ctx context.Context, actor *auth.Identity, projectID string, ev pammembershipservice.Event) {
	user, group, identity := pamOptionalID(ev.Subject.UserID()), pamOptionalID(ev.Subject.GroupID()), pamOptionalID(ev.Subject.IdentityID())
	var audit auditlog.Event
	var name telemetrymodels.Event
	properties := map[string]any{"orgId": actor.OrgID.String()}
	switch {
	case ev.Resource == nil:
		switch ev.Kind {
		case pammembershipservice.EventAdded:
			audit = auditlog.Event{Type: auditlog.EventTypePamProductMemberAdd, Metadata: auditlog.PamProductMemberAddEventMetadata{UserID: user, GroupID: group, IdentityID: identity, Role: ev.Role}}
			name = telemetrymodels.EventPamProductMemberAdded
		case pammembershipservice.EventUpdated:
			audit = auditlog.Event{Type: auditlog.EventTypePamProductMemberUpdate, Metadata: auditlog.PamProductMemberUpdateEventMetadata{UserID: user, GroupID: group, IdentityID: identity, Role: ev.Role}}
			name = telemetrymodels.EventPamProductMemberUpdated
		case pammembershipservice.EventRemoved:
			audit = auditlog.Event{Type: auditlog.EventTypePamProductMemberRemove, Metadata: auditlog.PamProductMemberRemoveEventMetadata{UserID: user, GroupID: group, IdentityID: identity}}
			name = telemetrymodels.EventPamProductMemberRemoved
		}
	case ev.Resource.Type == pammembershipmodels.ResourceFolder:
		folderID := ev.Resource.ID.String()
		switch ev.Kind {
		case pammembershipservice.EventAdded:
			audit = auditlog.Event{Type: auditlog.EventTypePamFolderMemberAdd, Metadata: auditlog.PamFolderMemberAddEventMetadata{FolderID: folderID, UserID: user, GroupID: group, IdentityID: identity, Role: ev.Role}}
			name = telemetrymodels.EventPamFolderMemberAdded
			properties["expiry"] = ev.Expiry
		case pammembershipservice.EventUpdated:
			audit = auditlog.Event{Type: auditlog.EventTypePamFolderMemberUpdate, Metadata: auditlog.PamFolderMemberUpdateEventMetadata{FolderID: folderID, UserID: user, GroupID: group, IdentityID: identity, Role: ev.Role}}
			name = telemetrymodels.EventPamFolderMemberUpdated
		case pammembershipservice.EventRemoved:
			audit = auditlog.Event{Type: auditlog.EventTypePamFolderMemberRemove, Metadata: auditlog.PamFolderMemberRemoveEventMetadata{FolderID: folderID, UserID: user, GroupID: group, IdentityID: identity}}
			name = telemetrymodels.EventPamFolderMemberRemoved
		}
	default:
		accountID := ev.Resource.ID.String()
		switch ev.Kind {
		case pammembershipservice.EventAdded:
			audit = auditlog.Event{Type: auditlog.EventTypePamAccountMemberAdd, Metadata: auditlog.PamAccountMemberAddEventMetadata{AccountID: accountID, UserID: user, GroupID: group, IdentityID: identity, Role: ev.Role}}
			name = telemetrymodels.EventPamAccountMemberAdded
			properties["expiry"] = ev.Expiry
		case pammembershipservice.EventUpdated:
			audit = auditlog.Event{Type: auditlog.EventTypePamAccountMemberUpdate, Metadata: auditlog.PamAccountMemberUpdateEventMetadata{AccountID: accountID, UserID: user, GroupID: group, IdentityID: identity, Role: ev.Role}}
			name = telemetrymodels.EventPamAccountMemberUpdated
		case pammembershipservice.EventRemoved:
			audit = auditlog.Event{Type: auditlog.EventTypePamAccountMemberRemove, Metadata: auditlog.PamAccountMemberRemoveEventMetadata{AccountID: accountID, UserID: user, GroupID: group, IdentityID: identity}}
			name = telemetrymodels.EventPamAccountMemberRemoved
		}
	}
	e.audit.Record(ctx, actor, &auditlog.RecordInput{ProjectID: projectID, Event: audit})
	Resolve[*telemetryservice.Service](e.w, telemetryServiceName).Record(ctx, telemetryservice.Event{
		Name: name, DistinctID: telemetryservice.DistinctID(actor),
		OrganizationID: actor.OrgID.String(), OrganizationName: actor.OrgName, Properties: properties,
	})
}
