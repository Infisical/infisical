package server

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	licenseservice "github.com/infisical/api/internal/domain/platform/license/service"
	dshandler "github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/handler"
	dsmodels "github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/models"
	dsproviders "github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/providers"
	dsservice "github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/service"
	dsstore "github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/store"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
	"github.com/infisical/api/internal/services/kms"
)

const dynamicSecretProviderTimeout = 30 * time.Second

func init() {
	var (
		handler *dshandler.Handler
		svc     *dsservice.Service
	)
	RegisterDomain(Domain{
		Name: "secretsmanager/dynamicsecret",
		Build: func(ctx context.Context, w *Wiring) error {
			cfg := w.Infra.Config
			httpClient := URLEgressPolicy(cfg, cfg.DynamicSecretAllowInternalIP).HTTPClient(dynamicSecretProviderTimeout)
			instanceEnv := dsInstanceEnv{&appConnectionInstanceEnv{db: w.Infra.DB, rootKey: lazyRootKeyCipher{w}, logger: w.Logger}}
			dial := dsproviders.DialFunc(HostEgressPolicy(cfg, cfg.DynamicSecretAllowInternalIP).DialContext)
			entraID := dsproviders.AzureEntraID{HTTP: httpClient}
			registry := dsproviders.NewRegistry(map[dsmodels.ProviderType]dsproviders.Provider{
				dsmodels.ProviderTotp:          dsproviders.Totp{},
				dsmodels.ProviderGithub:        dsproviders.Github{HTTP: httpClient},
				dsmodels.ProviderSSH:           dsproviders.SSH{},
				dsmodels.ProviderSQLDatabase:   dsproviders.SQLDatabase{Dial: dial},
				dsmodels.ProviderRedis:         dsproviders.Redis{Dial: dial},
				dsmodels.ProviderMongoDB:       dsproviders.MongoDB{Dial: dial},
				dsmodels.ProviderElasticSearch: dsproviders.ElasticSearch{Dial: dial},
				dsmodels.ProviderLdap:          dsproviders.LDAP{Dial: dial},
				dsmodels.ProviderAzureEntraID:  entraID,
				dsmodels.ProviderGcpIam: dsproviders.GcpIam{
					HTTP:             httpClient,
					SourceCredential: instanceEnv.gcpSourceCredential,
					ProjectOrgID:     dsProjects{w.Infra.DB}.OrgID,
				},
			})
			svc = dsservice.New(ctx, w.Logger, &dsservice.Deps{
				Store: dsstore.NewPostgres(pgtx.PoolConn(w.Infra.DB)),
				Tx: pgtx.NewRunner(w.Infra.DB, func(c pgtx.Conn) dsservice.Stores {
					return dsservice.Stores{DynamicSecrets: dsstore.NewPostgres(c)}
				}),
				Projects:          dsProjects{w.Infra.DB},
				Folders:           dsFolders{w.Infra.DB},
				Permissions:       dsPermission{w.Services.Platform.Permission},
				License:           dsLicense{w},
				Cipher:            dsCipher{w.Services.Platform.KMS},
				Providers:         registry,
				EntraID:           entraID,
				Revocations:       dsservice.RevocationQueue{Jobs: w.Infra.Queue, DevelopmentMode: cfg.IsDevelopmentMode},
				Actors:            dsActors{w.Infra.DB},
				PasswordRules:     dsPasswordRules{db: w.Infra.DB, cipher: dsCipher{w.Services.Platform.KMS}},
				FailureRecipients: dsProjects{w.Infra.DB},
				Mailer:            lazyMailer{w},
				SiteURL:           cfg.SiteURL,
				MaxLeaseLimit:     cfg.MaxLeaseLimit,
				Now:               time.Now,
			})
			Provide(w, "secretsmanager/dynamicsecret", svc)
			handler = dshandler.New(svc, dsAudit{w.Services.Platform.AuditLog})
			return nil
		},
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v1/dynamic-secrets", handler.Register)
		},
		Start: func(_ context.Context, w *Wiring) error {
			return errors.Join(
				w.Infra.Queue.StartWorker(queue.QueueDynamicSecretRevocation, svc.HandleRevocationJob, queue.WorkerOptions{}),
				w.Infra.Queue.StartWorker(queue.QueueDynamicSecretLeaseRevocationFailedEmail, svc.HandleFailureEmailJob, queue.WorkerOptions{}),
			)
		},
	})
}

type dsAudit struct{ audit *auditlog.Service }

func (a dsAudit) Record(ctx context.Context, actor *auth.Identity, projectID string, event auditlog.Event) {
	a.audit.Record(ctx, actor, &auditlog.RecordInput{ProjectID: projectID, Event: event})
}

// TODO(port): projects — read projects through the project service once it is on the new layout.
type dsProjects struct{ db pg.DB }

func (p dsProjects) FindBySlug(ctx context.Context, orgID, slug string) (*dsservice.Project, error) {
	var found dsservice.Project
	err := p.db.Replica().QueryRow(ctx, `SELECT id, name, "orgId" FROM projects WHERE slug = @slug AND "orgId" = @orgId`,
		pgx.NamedArgs{"slug": slug, "orgId": orgID}).Scan(&found.ID, &found.Name, &found.OrgID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find project").WithErrf("dsProjects.FindBySlug: %w", err)
	}
	return &found, nil
}

func (p dsProjects) FindByID(ctx context.Context, projectID string) (*dsservice.Project, error) {
	var found dsservice.Project
	err := p.db.Replica().QueryRow(ctx, `SELECT id, name, "orgId" FROM projects WHERE id = @id`,
		pgx.NamedArgs{"id": projectID}).Scan(&found.ID, &found.Name, &found.OrgID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find project").WithErrf("dsProjects.FindByID: %w", err)
	}
	return &found, nil
}

// ProjectAdminEmails mirrors projectMembershipDAL.findAllProjectMembers filtered to the built-in admin role.
// TODO(port): project-membership — use the membership service once it is on the new layout.
func (p dsProjects) ProjectAdminEmails(ctx context.Context, projectID string) ([]string, error) {
	rows, err := p.db.Replica().Query(ctx, `
		SELECT DISTINCT u.email FROM memberships m
		JOIN users u ON u.id = m."actorUserId"
		JOIN membership_roles mr ON mr."membershipId" = m.id
		WHERE m."scopeProjectId" = @projectId AND m.scope = 'project' AND mr.role = 'admin' AND u.email IS NOT NULL AND u.email <> ''`,
		pgx.NamedArgs{"projectId": projectID})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find project admins").WithErrf("dsProjects.ProjectAdminEmails: %w", err)
	}
	emails, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find project admins").WithErrf("dsProjects.ProjectAdminEmails: %w", err)
	}
	return emails, nil
}

// OrgID returns the org a project belongs to, empty when the project does not exist.
func (p dsProjects) OrgID(ctx context.Context, projectID string) (string, error) {
	var orgID string
	err := p.db.Replica().QueryRow(ctx, `SELECT "orgId" FROM projects WHERE id = @id`, pgx.NamedArgs{"id": projectID}).Scan(&orgID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", errutil.DatabaseErr("Failed to find project").WithErrf("dsProjects.OrgID: %w", err)
	}
	return orgID, nil
}

// dsInstanceEnv reads the instance credentials cloud providers authenticate with.
type dsInstanceEnv struct{ env *appConnectionInstanceEnv }

func (e dsInstanceEnv) gcpSourceCredential(ctx context.Context) (string, error) {
	values, err := e.env.AppConnectionEnv(ctx)
	if err != nil {
		return "", err
	}
	return values["INF_APP_CONNECTION_GCP_SERVICE_ACCOUNT_CREDENTIAL"], nil
}

// TODO(port): secret-folder — use the folder service once it is on the new layout.
type dsFolders struct{ db pg.DB }

func (f dsFolders) FindByPath(ctx context.Context, projectID, environment, secretPath string) (*dsservice.Folder, error) {
	var folderID uuid.UUID
	err := f.db.Replica().QueryRow(ctx, `
		SELECT f.id FROM secret_folders f
		JOIN project_environments e ON e.id = f."envId"
		WHERE e."projectId" = @projectId AND e.slug = @environment
		  AND f."parentId" IS NULL AND f."isReserved" = false`,
		pgx.NamedArgs{"projectId": projectID, "environment": environment}).Scan(&folderID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find folder").WithErrf("dsFolders.FindByPath: %w", err)
	}
	for _, segment := range strings.Split(strings.Trim(secretPath, "/"), "/") {
		if segment == "" {
			continue
		}
		err := f.db.Replica().QueryRow(ctx,
			`SELECT id FROM secret_folders WHERE "parentId" = @parentId AND name = @name AND "isReserved" = false`,
			pgx.NamedArgs{"parentId": folderID, "name": segment}).Scan(&folderID)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		if err != nil {
			return nil, errutil.DatabaseErr("Failed to find folder").WithErrf("dsFolders.FindByPath: %w", err)
		}
	}
	path := "/" + strings.Trim(secretPath, "/")
	return &dsservice.Folder{ID: folderID, ProjectID: projectID, Environment: environment, Path: path}, nil
}

func (f dsFolders) FindByID(ctx context.Context, folderID uuid.UUID) (*dsservice.Folder, error) {
	var (
		folder dsservice.Folder
		path   *string
	)
	err := f.db.Replica().QueryRow(ctx, `
		WITH RECURSIVE up AS (
			SELECT f.id, f."parentId", f.name, 0 AS depth FROM secret_folders f WHERE f.id = @folderId
			UNION ALL
			SELECT p.id, p."parentId", p.name, up.depth + 1 FROM secret_folders p JOIN up ON p.id = up."parentId"
		)
		SELECT e."projectId", e.slug,
			'/' || COALESCE((SELECT string_agg(name, '/' ORDER BY depth DESC) FROM up WHERE "parentId" IS NOT NULL), '')
		FROM secret_folders f JOIN project_environments e ON e.id = f."envId" WHERE f.id = @folderId`,
		pgx.NamedArgs{"folderId": folderID}).Scan(&folder.ProjectID, &folder.Environment, &path)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find folder").WithErrf("dsFolders.FindByID: %w", err)
	}
	folder.ID = folderID
	if path != nil {
		folder.Path = *path
	}
	return &folder, nil
}

type dsPermission struct{ permission *permission.Service }

func (p dsPermission) ProjectAbility(ctx context.Context, actor *auth.Identity, projectID string) (dsservice.Ability, error) {
	result, err := p.permission.GetProjectPermission(ctx, &permission.GetProjectPermissionArgs{
		Actor: actor.Actor, ActorID: actor.ActorID, ProjectID: projectID,
		ActorAuthMethod: actor.AuthMethod, ActorOrgID: actor.OrgID,
		ActionProjectType: permission.ActionProjectTypeSecretManager,
	})
	if err != nil {
		return nil, err
	}
	return dsAbility{result.Permission.Rules}, nil
}

type dsAbility struct{ rules *casl.Ability }

func dynamicSecretFields(environment, secretPath string, metadata []dsmodels.MetadataEntry) map[string]any {
	fields := map[string]any{"environment": environment, "secretPath": secretPath}
	if metadata != nil {
		entries := make([]map[string]any, len(metadata))
		for i, m := range metadata {
			entries[i] = map[string]any{"key": m.Key, "value": m.Value}
		}
		fields["metadata"] = entries
	}
	return fields
}

func (a dsAbility) Assert(action dsservice.Action, environment, secretPath string, metadata []dsmodels.MetadataEntry) error {
	return a.rules.Assert(string(action), project.SubDynamicSecrets, dynamicSecretFields(environment, secretPath, metadata))
}

func (a dsAbility) AssertAny(action dsservice.Action) error {
	return a.rules.Assert(string(action), project.SubDynamicSecrets, nil)
}

func (a dsAbility) Can(action dsservice.Action, environment, secretPath string, metadata []dsmodels.MetadataEntry) bool {
	return a.rules.Can(string(action), project.SubDynamicSecrets, dynamicSecretFields(environment, secretPath, metadata))
}

type dsLicense struct{ w *Wiring }

func (l dsLicense) HasDynamicSecrets(ctx context.Context, orgID string) bool {
	return Resolve[*licenseservice.Service](l.w, licenseServiceName).GetPlan(ctx, orgID).Has(licensemodels.FeatureDynamicSecret)
}

type dsCipher struct{ kms *kms.Service }

func (c dsCipher) Encrypt(ctx context.Context, projectID string, plain []byte) ([]byte, error) {
	pair, err := c.kms.CreateCipherPairWithProjectDataKey(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return pair.Encrypt(plain)
}

func (c dsCipher) Decrypt(ctx context.Context, projectID string, cipherText []byte) ([]byte, error) {
	pair, err := c.kms.CreateCipherPairWithProjectDataKey(ctx, projectID)
	if err != nil {
		return nil, err
	}
	return pair.Decrypt(cipherText)
}

// TODO(port): users, identities — read names through their services once they are on the new layout.
type dsActors struct{ db pg.DB }

func (a dsActors) Name(ctx context.Context, actor *auth.Identity) (string, error) {
	var query string
	switch actor.Actor {
	case auth.ActorTypeUser:
		query = `SELECT username FROM users WHERE id = @id`
	case auth.ActorTypeIdentity:
		query = `SELECT name FROM identities WHERE id = @id`
	default:
		return "", nil
	}
	var name string
	err := a.db.Replica().QueryRow(ctx, query, pgx.NamedArgs{"id": actor.ActorID}).Scan(&name)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", errutil.DatabaseErr("Failed to find actor").WithErrf("dsActors.Name: %w", err)
	}
	return name, nil
}

// dsPasswordRules reads the dynamic-secret rules of secret_validation_rules.
// TODO(port): secret-approvals-sharing — call the secret validation rule service once it is ported.
type dsPasswordRules struct {
	db     pg.DB
	cipher dsCipher
}

type dsPasswordRuleConfig struct {
	Providers           []string `json:"providers"`
	PasswordConstraints *struct {
		MinLength      *int    `json:"minLength"`
		MaxLength      *int    `json:"maxLength"`
		RegexPattern   *string `json:"regexPattern"`
		RequiredPrefix *string `json:"requiredPrefix"`
		RequiredSuffix *string `json:"requiredSuffix"`
	} `json:"passwordConstraints"`
}

func (r dsPasswordRules) GeneratedPasswordConstraints(ctx context.Context, projectID, environment, secretPath, provider string) (*dsproviders.PasswordConstraints, error) {
	rows, err := r.db.Replica().Query(ctx, `
		SELECT r."secretPath", r."encryptedInputs" FROM secret_validation_rules r
		WHERE r."projectId" = @projectId AND r."isActive" = true AND r.type = 'dynamic-secrets'
		  AND (r."envId" IS NULL OR r."envId" IN (
		    SELECT e.id FROM project_environments e WHERE e."projectId" = @projectId AND e.slug = @environment))
		ORDER BY r."createdAt", r.id`,
		pgx.NamedArgs{"projectId": projectID, "environment": environment})
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find secret validation rules").WithErrf("dsPasswordRules: %w", err)
	}
	type storedRule struct {
		secretPath string
		encrypted  []byte
	}
	var rules []storedRule
	for rows.Next() {
		var rule storedRule
		if err := rows.Scan(&rule.secretPath, &rule.encrypted); err != nil {
			rows.Close()
			return nil, errutil.DatabaseErr("Failed to find secret validation rules").WithErrf("dsPasswordRules scan: %w", err)
		}
		rules = append(rules, rule)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Failed to find secret validation rules").WithErrf("dsPasswordRules rows: %w", err)
	}
	var sets []dsproviders.PasswordConstraints
	for _, rule := range rules {
		matcher := casl.GlobMatcher(rule.secretPath)
		if matcher == nil || !matcher.Match(secretPath) {
			continue
		}
		plain, err := r.cipher.Decrypt(ctx, projectID, rule.encrypted)
		if err != nil {
			return nil, err
		}
		var config dsPasswordRuleConfig
		if err := json.Unmarshal(plain, &config); err != nil || config.PasswordConstraints == nil {
			return nil, errutil.InternalServer("Invalid secret validation rule configuration").WithErrf("dsPasswordRules parse: %v", err)
		}
		covers := false
		for _, p := range config.Providers {
			covers = covers || p == provider
		}
		if !covers {
			continue
		}
		c := config.PasswordConstraints
		sets = append(sets, dsproviders.PasswordConstraints{
			MinLength: c.MinLength, MaxLength: c.MaxLength, RegexPattern: c.RegexPattern,
			RequiredPrefix: c.RequiredPrefix, RequiredSuffix: c.RequiredSuffix,
		})
	}
	if len(sets) == 0 {
		return nil, nil
	}
	merged := dsproviders.MergePasswordConstraints(sets)
	return &merged, nil
}
