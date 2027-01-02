package server

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	accessmodels "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accessservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	keyhandler "github.com/infisical/api/internal/domain/platform/projectkey/handler"
	keyservice "github.com/infisical/api/internal/domain/platform/projectkey/service"
	keystore "github.com/infisical/api/internal/domain/platform/projectkey/store"
	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	projectservice "github.com/infisical/api/internal/domain/platform/projects/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const ProvidedProjectKey = "platform/projectkey"

func init() {
	var handler *keyhandler.Handler
	RegisterDomain(Domain{
		Name: ProvidedProjectKey,
		Build: func(ctx context.Context, w *Wiring) error {
			conn := pgtx.PoolConn(w.Infra.DB)
			svc := keyservice.New(ctx, w.Logger, &keyservice.Deps{
				Store: keystore.NewPostgres(conn), Permission: keyPermission{w}, Memberships: keyMemberships{conn},
			})
			Provide(w, ProvidedProjectKey, svc)
			handler = keyhandler.New(svc, w.Services.Platform.AuditLog)
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/workspace", handler.Register)
			w.Router.Route("/api/v2/workspace", handler.RegisterDeprecatedV2)
		},
	})
}

// TODO(port): projects; replace the legacy engine once Projects Core exposes project permissions.
type keyPermission struct{ w *Wiring }

func (p keyPermission) AssertProjectAccess(ctx context.Context, actor *auth.Identity, projectID string) error {
	_, _, err := p.projectRules(ctx, actor, projectID)
	return err
}

func (p keyPermission) AssertMemberEdit(ctx context.Context, actor *auth.Identity, projectID string) error {
	current, rules, err := p.projectRules(ctx, actor, projectID)
	if err != nil {
		return err
	}
	switch current.Type() {
	case projectmodels.TypePAM, projectmodels.TypeAgentVault, projectmodels.TypeIacManagement:
		rules, err = p.productMemberRules(ctx, actor, current)
		if err != nil {
			return err
		}
	case projectmodels.TypeSecretManager, projectmodels.TypeCertificateManager, projectmodels.TypeKMS, projectmodels.TypeSecretScanning:
	default:
	}
	action := project.MemberActionEdit.Name()
	if err := rules.Assert(action, project.SubMember, nil); err != nil {
		var denial *errutil.Error
		if errors.As(err, &denial) {
			return auditlog.Denied(denial, auditlog.Denial{Action: action, Subject: project.SubMember})
		}
		return err
	}
	return nil
}

func (p keyPermission) projectRules(ctx context.Context, actor *auth.Identity, projectID string) (*projectmodels.Project, *casl.Ability, error) {
	current, err := Resolve[*projectservice.Service](p.w, ProvidedProjects).FindProject(ctx, projectID)
	if err != nil {
		return nil, nil, err
	}
	if current == nil {
		return nil, nil, errutil.NotFound("Project with %s not found", projectID)
	}
	result, err := p.w.Services.Platform.Permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ActorOrgID: actor.OrgID, ActorAuthMethod: actor.AuthMethod,
		ProjectID: projectID, ActionProjectType: permission.ActionProjectTypeAny,
	})
	if err != nil {
		var refusal *errutil.Error
		if errors.As(err, &refusal) && refusal.Status == 403 && strings.HasPrefix(refusal.Message, "You are not a member of this project") {
			return nil, nil, refusal.WithName("ProjectMembershipNotFound")
		}
		return nil, nil, err
	}
	return current, result.Permission.Rules, nil
}

func (p keyPermission) productMemberRules(ctx context.Context, actor *auth.Identity, current *projectmodels.Project) (*casl.Ability, error) {
	effective, err := auth.EffectiveActor(ctx, actor, current.ID())
	if err != nil {
		return nil, err
	}
	id, err := uuid.Parse(effective.ID)
	if err != nil {
		return nil, errutil.InternalServer("Failed to resolve project actor").WithErr(err)
	}
	grants, err := Resolve[*accessservice.ActorGrants](p.w, ActorGrantsServiceName).GetCachedProjectGrants(
		ctx, accessmodels.Actor{Kind: accessmodels.ActorKind(effective.Kind), ID: id}, actor.OrgID, current.ID())
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to get project grants").WithErr(err)
	}
	active := grants.Active(time.Now())
	sets := make([][]casl.Rule, 0, len(active))
	for _, grant := range active {
		if grant.IsBuiltIn(project.RoleAdmin) {
			sets = append(sets, []casl.Rule{{Action: []string{project.MemberActionEdit.Name()}, Subject: []string{project.SubMember}}})
		} else if current.Type() == projectmodels.TypeIacManagement {
			rules, err := grant.CustomRules()
			if err != nil {
				return nil, errutil.InternalServer("Failed to load project role rules").WithErr(err)
			}
			sets = append(sets, rules)
		}
	}
	username := actor.Username
	if assumed := auth.AssumedPrivilegeFromContext(ctx); assumed != nil && id != actor.ActorID {
		username = assumed.ActorName
	}
	rules, err := casl.Interpolate(casl.MergeRules(sets...), casl.TemplateIdentity{
		ID: effective.ID, Username: username, Metadata: grants.AttributeMap(),
	})
	if err != nil {
		return nil, errutil.InternalServer("Failed to interpolate project role rules").WithErr(err)
	}
	ability, err := casl.NewAbility(rules)
	if err != nil {
		return nil, errutil.InternalServer("Failed to load project role rules").WithErr(err)
	}
	return ability, nil
}

// TODO(port): access-control; replace the direct read when the user-membership lookup is exposed.
type keyMemberships struct{ conn pgtx.Conn }

func (m keyMemberships) HasDirectUser(ctx context.Context, projectID, userID string) (bool, error) {
	var found bool
	err := m.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT EXISTS (
			SELECT 1 FROM memberships
			WHERE scope = 'project' AND "scopeProjectId" = @project AND "actorUserId" = @user::text::uuid
		)`, pgx.NamedArgs{"project": projectID, "user": userID}).Scan(&found)
	if err != nil {
		return false, errutil.DatabaseErr("Failed to find receiver membership").WithName("Find one").WithErr(err)
	}
	return found, nil
}
