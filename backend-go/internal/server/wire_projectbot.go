package server

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"go.opentelemetry.io/otel"

	accessmodels "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accessservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	kmsmodels "github.com/infisical/api/internal/domain/platform/kmscore/models"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	botshandler "github.com/infisical/api/internal/domain/platform/projectbot/handler"
	botsservice "github.com/infisical/api/internal/domain/platform/projectbot/service"
	botsstore "github.com/infisical/api/internal/domain/platform/projectbot/store"
	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	projectservice "github.com/infisical/api/internal/domain/platform/projects/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/crypto/rootkey"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const ProvidedProjectBot = "platform/projectbot"

func init() {
	var handler *botshandler.Handler
	var cipher *rootkey.Cipher
	RegisterDomain(Domain{
		Name: ProvidedProjectBot,
		Build: func(ctx context.Context, w *Wiring) error {
			count, err := otel.Meter("InfisicalCore").Int64Counter("infisical.legacy_root_key.usage")
			if err != nil {
				return fmt.Errorf("register legacy key usage metric: %w", err)
			}
			conn := pgtx.PoolConn(w.Infra.DB)
			cfg, original := w.Infra.Config, w.Infra.Config.Original()
			cipher = rootkey.New(
				rootkey.Keys{EncryptionKey: cfg.EncryptionKey, RootEncryptionKey: cfg.RootEncryptionKey},
				rootkey.Keys{EncryptionKey: original.EncryptionKey, RootEncryptionKey: original.RootEncryptionKey},
			)
			svc := botsservice.New(ctx, w.Logger, &botsservice.Deps{
				Store: botsstore.NewPostgres(conn), Permission: botPermission{w: w},
				Projects: botProjects{w: w, conn: conn}, LegacyKeys: botLegacyKeys{conn: conn}, Cipher: cipher, LegacyKeyUsage: count,
			})
			Provide(w, ProvidedProjectBot, svc)
			handler = botshandler.New(svc)
			return nil
		},
		Mount: func(w *Wiring) {
			if material := projectBotLegacyMaterial(w); material != nil {
				cipher.SetLegacyMaterial(*material)
			}
			w.Router.Route("/api/v1/bot", handler.Register)
		},
	})
}

// TODO(port): projects; replace the legacy engine once Projects Core exposes project permissions.
type botPermission struct{ w *Wiring }

func (p botPermission) AssertIntegrations(ctx context.Context, actor *auth.Identity, projectID string, action botsservice.Action) error {
	current, err := Resolve[*projectservice.Service](p.w, ProvidedProjects).FindProject(ctx, projectID)
	if err != nil {
		return err
	}
	if current == nil {
		return errutil.NotFound("Project with %s not found", projectID)
	}
	result, err := p.w.Services.Platform.Permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ActorOrgID: actor.OrgID, ActorAuthMethod: actor.AuthMethod,
		ProjectID: projectID, ActionProjectType: permission.ActionProjectTypeAny,
	})
	if err != nil {
		var refusal *errutil.Error
		if errors.As(err, &refusal) && refusal.Status == 403 && strings.HasPrefix(refusal.Message, "You are not a member of this project") {
			return refusal.WithName("ProjectMembershipNotFound")
		}
		return err
	}
	rules := result.Permission.Rules
	// No delegated project OAuth scope grants integration access.
	if _, delegated := actor.DelegatedOAuthScopes(); delegated {
		rules = casl.MustAbility(nil)
	} else {
		switch current.Type() {
		case projectmodels.TypePAM, projectmodels.TypeAgentVault:
			rules = casl.MustAbility(nil)
		case projectmodels.TypeIacManagement:
			rules, err = p.iacRules(ctx, actor, projectID)
			if err != nil {
				return err
			}
		case projectmodels.TypeSecretManager, projectmodels.TypeCertificateManager, projectmodels.TypeKMS, projectmodels.TypeSecretScanning:
		default:
		}
	}
	if err := rules.Assert(string(action), project.SubIntegrations, nil); err != nil {
		var refusal *errutil.Error
		if !errors.As(err, &refusal) {
			return err
		}
		// PATCH names the bot, but the denial audit log groups by the resolved project.
		if routeCtx := chi.RouteContext(ctx); routeCtx != nil {
			routeCtx.URLParams.Add("projectId", projectID)
		}
		return auditlog.Denied(refusal, auditlog.Denial{Action: string(action), Subject: project.SubIntegrations})
	}
	return nil
}

// IaC's built-in roles do not grant integrations, but its custom grants may.
func (p botPermission) iacRules(ctx context.Context, actor *auth.Identity, projectID string) (*casl.Ability, error) {
	effective, err := auth.EffectiveActor(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	id, err := uuid.Parse(effective.ID)
	if err != nil {
		return nil, errutil.InternalServer("Failed to resolve project actor").WithErr(err)
	}
	grants, err := Resolve[*accessservice.ActorGrants](p.w, ActorGrantsServiceName).GetCachedProjectGrants(
		ctx, accessmodels.Actor{Kind: accessmodels.ActorKind(effective.Kind), ID: id}, actor.OrgID, projectID)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to get project grants").WithErr(err)
	}
	active := grants.Active(time.Now())
	sets := make([][]casl.Rule, 0, len(active))
	for _, grant := range active {
		rules, err := grant.CustomRules()
		if err != nil {
			return nil, errutil.InternalServer("Failed to load project role rules").WithErr(err)
		}
		sets = append(sets, rules)
	}
	username := actor.Username
	if assumed := auth.AssumedPrivilegeFromContext(ctx); assumed != nil && effective.ID == assumed.ActorID.String() && id != actor.ActorID {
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

type botProjects struct {
	w    *Wiring
	conn pgtx.Conn
}

func (p botProjects) FindProject(ctx context.Context, projectID string) (*projectmodels.Project, error) {
	return Resolve[*projectservice.Service](p.w, ProvidedProjects).FindProject(ctx, projectID)
}

func (p botProjects) FindByBotID(ctx context.Context, botID string) (*projectmodels.Project, error) {
	var id string
	// Activation guards a write and must see the bot on the primary.
	err := p.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT "projectId" FROM project_bots WHERE id = @botID`,
		pgx.NamedArgs{"botID": botID}).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // a missing bot does not have a project
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find project by bot ID").WithErr(err)
	}
	return Resolve[*projectservice.Service](p.w, ProvidedProjects).FindIncludingDeleted(ctx, id)
}

// TODO(port): projects; replace this legacy project-key lookup with a projectkey service dependency.
type botLegacyKeys struct{ conn pgtx.Conn }

func (l botLegacyKeys) FindMemberKey(ctx context.Context, projectID string) (*botsservice.MemberKey, error) {
	var key botsservice.MemberKey
	err := l.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT users.id, receiver."serverEncryptedPrivateKey", receiver."serverEncryptedPrivateKeyIV",
		       receiver."serverEncryptedPrivateKeyTag", COALESCE(receiver."serverEncryptedPrivateKeyEncoding", ''),
		       pk."encryptedKey", pk.nonce, COALESCE(sender."publicKey", '')
		FROM memberships m
		JOIN users ON users.id = m."actorUserId"
		JOIN project_keys pk ON pk."receiverId" = users.id AND pk."projectId" = @projectID
		JOIN user_encryption_keys receiver ON receiver."userId" = users.id
		LEFT JOIN user_encryption_keys sender ON sender."userId" = pk."senderId"
		WHERE m."scopeProjectId" = @projectID AND m.scope = 'project' AND NOT users."isGhost"
		  AND receiver."serverEncryptedPrivateKey" IS NOT NULL
		  AND receiver."serverEncryptedPrivateKeyIV" IS NOT NULL
		  AND receiver."serverEncryptedPrivateKeyTag" IS NOT NULL
		LIMIT 1`, pgx.NamedArgs{"projectID": projectID}).Scan(&key.UserID, &key.PrivateKey.Ciphertext, &key.PrivateKey.IV,
		&key.PrivateKey.Tag, &key.Encoding, &key.ProjectKey.Ciphertext, &key.ProjectKey.Nonce, &key.SenderPublicKey)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // no recoverable member key
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find legacy project member key").WithErr(err)
	}
	return &key, nil
}

func projectBotLegacyMaterial(w *Wiring) *rootkey.LegacyMaterial {
	snapshot := Resolve[*kmsservice.LoadedRootKey](w, KmsCoreRootKey).LegacyKeys
	if snapshot == nil {
		return nil
	}
	keys := func(s kmsmodels.LegacyKeySnapshot) rootkey.Keys {
		return rootkey.Keys{EncryptionKey: s.EncryptionKey, RootEncryptionKey: s.RootEncryptionKey}
	}
	material := &rootkey.LegacyMaterial{Current: keys(snapshot.Current)}
	if snapshot.Original != nil {
		original := keys(*snapshot.Original)
		material.Original = &original
	}
	return material
}
