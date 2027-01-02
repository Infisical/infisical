package service

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"

	"github.com/google/uuid"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/providers/provider"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/registry"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type CreateInput struct {
	Destination       models.Destination
	Name              string
	Description       *string
	ProjectID         string
	ConnectionID      uuid.UUID
	Environment       string
	SecretPath        string
	IsAutoSyncEnabled bool
	SyncOptions       map[string]any
	DestinationConfig map[string]any
	// IncludeAllSubFolders is the deprecated top-level field; nil when absent.
	IncludeAllSubFolders *bool
}

func nameTaken(name, projectID string) error {
	return errutil.BadRequest("A Secret Sync with the name \"%s\" already exists for the project with ID \"%s\"", name, projectID)
}

// validateOptions runs the generic and provider-specific sync option rules.
func validateOptions(p registry.Provider, options map[string]any) (map[string]any, error) {
	options, err := dropUnsupportedOptions(p.Destination, options)
	if err != nil {
		return nil, err
	}
	if problem := models.KeySchemaProblem(models.OptionString(options, "keySchema")); problem != "" {
		return nil, errutil.Invalid(problem, "syncOptions", "keySchema")
	}
	if models.OptionBool(options, "preserveFolderStructure") && !models.PreservesFolderStructureWithSchema(models.OptionString(options, "keySchema")) {
		return nil, errutil.Invalid(`A key schema cannot contain "/" when the sync preserves folder structure, because the folders already form the path. Remove the "/" from the key schema, or turn off preserving folder structure.`, "syncOptions", "keySchema")
	}
	if p.ParseOptions == nil {
		return options, nil
	}
	return p.ParseOptions(options)
}

// dropUnsupportedOptions mirrors the TS base sync-option schema: a keySchema the destination
// cannot apply is accepted as a string and discarded, and disableSecretDeletion may only be false.
func dropUnsupportedOptions(d models.Destination, options map[string]any) (map[string]any, error) {
	info := d.Info()
	def, _ := provider.Get(provider.Slug(d))
	keySchemaUnsupported := !info.SupportsKeySchema || (def != nil && def.KeySchemaUnsupported)
	deletionUnsupported := !info.SupportsDisableSecretDeletion || (def != nil && def.DisableSecretDeletionUnsupported)
	out := make(map[string]any, len(options))
	for k, v := range options {
		out[k] = v
	}
	if v, ok := out["keySchema"]; ok && keySchemaUnsupported {
		if _, isString := v.(string); !isString && v != nil {
			return nil, errutil.Issues(errutil.InvalidType("string", jsonTypeName(v), "syncOptions", "keySchema"))
		}
		delete(out, "keySchema")
	}
	if v, ok := out["disableSecretDeletion"]; ok && deletionUnsupported && v != false && v != nil {
		return nil, errutil.Invalid("Invalid input", "syncOptions", "disableSecretDeletion")
	}
	return out, nil
}

func jsonTypeName(v any) string {
	switch v.(type) {
	case bool:
		return "boolean"
	case float64, json.Number:
		return "number"
	case []any:
		return "array"
	case map[string]any:
		return "object"
	default:
		return "string"
	}
}

func (s *Service) assertDuplicateAllowed(ctx context.Context, actor *auth.Identity, in DuplicateInput) error {
	blocked, err := s.deps.Orgs.BlocksDuplicateDestinations(ctx, actor.OrgID)
	if err != nil || !blocked {
		return err
	}
	dup := s.findDuplicate(ctx, actor, in)
	if !dup.HasDuplicate {
		return nil
	}
	if dup.ProjectID != nil {
		return errutil.BadRequest("A secret sync with this destination already exists in project %s.", *dup.ProjectID)
	}
	return errutil.BadRequest("A secret sync with this destination already exists in another project in your organization.")
}

func subFoldersCannotImport(options map[string]any) error {
	if models.OptionString(options, "initialSyncBehavior") != string(models.InitialSyncOverwriteDestination) {
		return errutil.BadRequest("A sync that includes subfolders cannot also import existing secrets from the destination, because there is no single folder to import them into. Turn off subfolders, or set the first sync to overwrite the destination.")
	}
	return nil
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, in CreateInput) (*models.SecretSync, error) {
	p, err := writable(in.Destination)
	if err != nil {
		return nil, err
	}
	config, err := p.ParseConfig(in.DestinationConfig)
	if err != nil {
		return nil, err
	}
	options, err := validateOptions(p, in.SyncOptions)
	if err != nil {
		return nil, err
	}
	if p.CheckRequest != nil {
		if err := p.CheckRequest(config, options); err != nil {
			return nil, err
		}
	}
	orgID := actor.OrgID.String()
	if err := s.enterpriseCheck(ctx, in.Destination, actor.OrgID, "Failed to create secret sync due to plan restriction. Upgrade plan to access enterprise secret syncs."); err != nil {
		return nil, err
	}
	if plan := s.deps.Plans.GetPlan(ctx, orgID); plan.IsLimited(licensemodels.LimitSecretSyncs) {
		count, err := s.deps.Store.CountByOrg(ctx, actor.OrgID)
		if err != nil {
			return nil, err
		}
		if plan.Exceeds(licensemodels.LimitSecretSyncs, count, 1) {
			return nil, errutil.BadRequest("Failed to create secret sync due to plan limit reached. Upgrade plan to add more secret syncs.")
		}
	}
	perm, err := s.deps.Permissions.ForProject(ctx, actor, in.ProjectID)
	if err != nil {
		return nil, err
	}
	bridged, err := s.deps.Projects.UsesSecretV2Bridge(ctx, in.ProjectID)
	if err != nil {
		return nil, err
	}
	if !bridged {
		return nil, errutil.BadRequest("Project version does not support Secret Syncs")
	}
	if !perm.CanSync(ActionCreate, &Subject{Environment: in.Environment, SecretPath: in.SecretPath, ConnectionID: in.ConnectionID.String()}) {
		return nil, forbidden(ActionCreate)
	}
	env, folder, err := s.deps.Folders.Find(ctx, in.ProjectID, in.Environment, in.SecretPath)
	if err != nil {
		return nil, err
	}
	if folder == nil {
		return nil, folderNotFound(in.SecretPath, in.Environment, in.ProjectID)
	}
	includeAll := models.OptionBool(options, "includeAllSubFolders")
	if in.IncludeAllSubFolders != nil {
		includeAll = *in.IncludeAllSubFolders
	}
	if includeAll {
		if err := subFoldersCannotImport(options); err != nil {
			return nil, err
		}
	}
	if err := assertCanPreserveFolderStructure(p, config, includeAll, options); err != nil {
		return nil, err
	}
	if err := s.assertCanReadSyncedFolders(ctx, perm, in.ProjectID, in.Environment, *folder, includeAll); err != nil {
		return nil, err
	}
	if includeAll && !preservesFolderStructure(p, config, options) {
		if err := s.assertFlattenable(ctx, in.ProjectID, in.Environment, *folder, models.OptionString(options, "keySchema")); err != nil {
			return nil, err
		}
	}
	if err := s.assertDuplicateAllowed(ctx, actor, DuplicateInput{
		Destination: in.Destination, ProjectID: in.ProjectID, DestinationConfig: config, ConnectionID: &in.ConnectionID,
	}); err != nil {
		return nil, err
	}
	conn, err := s.deps.Connections.ConnectForProject(ctx, actor, in.ConnectionID, in.ProjectID, in.Destination.Info().Connection)
	if err != nil {
		return nil, err
	}
	if err := s.checkConfig(ctx, in.Destination, config, in.ConnectionID); err != nil {
		return nil, err
	}
	sync, err := models.New(models.NewInput{
		Name: in.Name, Description: in.Description, Destination: in.Destination, IsAutoSyncEnabled: in.IsAutoSyncEnabled,
		DestinationConfig: config, SyncOptions: options, ProjectID: in.ProjectID,
		Folder: *folder, Environment: *env, Connection: conn, IncludeAllSubFolders: includeAll,
	})
	if err != nil {
		return nil, err
	}
	used, err := s.deps.Store.CountByProject(ctx, in.ProjectID)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Plans.GetResourceLimits(ctx, orgID).AssertWithin(licensemodels.ResourceSecretSyncsPerProject, used, 1, func(max int) string {
		return "Project already has the maximum of " + strconv.Itoa(max) + " secret syncs. Delete secret syncs you no longer use before creating another."
	}); err != nil {
		return nil, err
	}
	created, err := s.deps.Store.Create(ctx, sync)
	if errors.Is(err, store.ErrNameTaken) {
		return nil, nameTaken(in.Name, in.ProjectID)
	}
	if err != nil {
		return nil, err
	}
	if created.IsAutoSyncEnabled() {
		if err := s.deps.Jobs.QueueSync(ctx, created.ID()); err != nil {
			return nil, err
		}
	}
	return created, nil
}
