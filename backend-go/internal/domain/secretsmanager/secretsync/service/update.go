package service

import (
	"context"
	"errors"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// UpdateInput changes a sync; nil fields keep the stored value.
type UpdateInput struct {
	Destination          models.Destination
	ID                   uuid.UUID
	Name                 *string
	Description          **string
	ConnectionID         *uuid.UUID
	Environment          *string
	SecretPath           *string
	IsAutoSyncEnabled    *bool
	SyncOptions          map[string]any
	DestinationConfig    map[string]any
	IncludeAllSubFolders *bool
}

func (s *Service) Update(ctx context.Context, actor *auth.Identity, in UpdateInput) (*models.SecretSync, error) {
	p, err := writable(in.Destination)
	if err != nil {
		return nil, err
	}
	var config map[string]any
	if in.DestinationConfig != nil {
		if config, err = p.ParseConfig(in.DestinationConfig); err != nil {
			return nil, err
		}
	}
	var requested map[string]any
	if in.SyncOptions != nil {
		if requested, err = validateOptions(p, in.SyncOptions); err != nil {
			return nil, err
		}
	}
	if p.CheckRequest != nil && config != nil && requested != nil {
		if err := p.CheckRequest(config, requested); err != nil {
			return nil, err
		}
	}
	sync, err := s.deps.Store.FindByID(ctx, in.ID)
	if err != nil {
		return nil, err
	}
	if sync == nil {
		return nil, errutil.NotFound("Could not find %s Sync with ID %s", in.Destination.Name(), in.ID)
	}
	if err := s.enterpriseCheck(ctx, in.Destination, actor.OrgID, "Failed to update secret sync due to plan restriction. Upgrade plan to access enterprise secret syncs."); err != nil {
		return nil, err
	}
	projectID := sync.ProjectID()
	perm, err := s.assert(ctx, actor, projectID, ActionEdit, subjectOf(sync))
	if err != nil {
		return nil, err
	}
	envSlug, secretPath := sync.EnvironmentSlug(), sync.SecretPath()
	if in.Environment != nil {
		envSlug = *in.Environment
	}
	if in.SecretPath != nil {
		secretPath = *in.SecretPath
	}
	sourceChanged := in.Environment != nil || in.SecretPath != nil
	if sourceChanged && envSlug != "" && secretPath != "" {
		subject := &Subject{Environment: envSlug, SecretPath: secretPath}
		if in.ConnectionID != nil {
			subject.ConnectionID = in.ConnectionID.String()
		}
		if !perm.CanSync(ActionEdit, subject) {
			return nil, forbidden(ActionEdit)
		}
	}
	if !sync.IsFor(in.Destination) {
		return nil, notConfiguredFor(sync.ID(), in.Destination)
	}
	if config != nil || in.ConnectionID != nil {
		connID := sync.ConnectionID()
		if in.ConnectionID != nil {
			connID = *in.ConnectionID
		}
		dupConfig := sync.DestinationConfig()
		if config != nil {
			dupConfig = config
		}
		excluded := sync.ID()
		if err := s.assertDuplicateAllowed(ctx, actor, DuplicateInput{
			Destination: in.Destination, ProjectID: projectID, DestinationConfig: dupConfig, ConnectionID: &connID, ExcludeSyncID: &excluded,
		}); err != nil {
			return nil, err
		}
	}
	if in.ConnectionID != nil {
		conn, err := s.deps.Connections.ConnectForProject(ctx, actor, *in.ConnectionID, projectID, in.Destination.Info().Connection)
		if err != nil {
			return nil, err
		}
		if conn.ID != sync.ConnectionID() {
			subject := subjectOf(sync)
			subject.ConnectionID = conn.ID.String()
			if !perm.CanSync(ActionEdit, subject) {
				return nil, forbidden(ActionEdit)
			}
		}
		sync.Reconnect(conn)
	}
	var folder *models.Folder
	if sourceChanged {
		if envSlug == "" || secretPath == "" {
			return nil, errutil.BadRequest("Must specify both source environment and secret path")
		}
		env, found, err := s.deps.Folders.Find(ctx, projectID, envSlug, secretPath)
		if err != nil {
			return nil, err
		}
		if found == nil {
			return nil, folderNotFound(secretPath, envSlug, projectID)
		}
		sync.MoveSource(*env, *found)
		folder = found
	} else if sync.HasSource() && sync.Record().Folder != nil {
		folder = sync.Record().Folder
	}

	options := sync.SyncOptions()
	if requested != nil {
		options = requested
	}
	includeAll := sync.IncludesSubFolders()
	if requested != nil {
		if v, ok := requested["includeAllSubFolders"].(bool); ok {
			includeAll = v
		}
	}
	if in.IncludeAllSubFolders != nil {
		includeAll = *in.IncludeAllSubFolders
	}
	if includeAll {
		if err := subFoldersCannotImport(options); err != nil {
			return nil, err
		}
	}
	effectiveConfig := sync.DestinationConfig()
	if config != nil {
		effectiveConfig = config
	}
	if err := assertCanPreserveFolderStructure(p, effectiveConfig, includeAll, options); err != nil {
		return nil, err
	}
	if folder != nil && (sourceChanged || includeAll) {
		if err := s.assertCanReadSyncedFolders(ctx, perm, projectID, envSlug, *folder, includeAll); err != nil {
			return nil, err
		}
		if includeAll && !preservesFolderStructure(p, effectiveConfig, options) {
			if err := s.assertFlattenable(ctx, projectID, envSlug, *folder, models.OptionString(options, "keySchema")); err != nil {
				return nil, err
			}
		}
	}
	if err := s.checkConfig(ctx, in.Destination, effectiveConfig, sync.ConnectionID()); err != nil {
		return nil, err
	}

	if in.Name != nil {
		if err := sync.Rename(*in.Name); err != nil {
			return nil, err
		}
	}
	if in.Description != nil {
		sync.Describe(*in.Description)
	}
	if in.IsAutoSyncEnabled != nil {
		sync.SetAutoSync(*in.IsAutoSyncEnabled)
	}
	if config != nil {
		sync.Configure(config)
	}
	sync.SetIncludeAllSubFolders(includeAll)
	sync.SetSyncOptions(options)
	if sync.IsAutoSyncEnabled() && sync.HasSource() {
		sync.MarkSyncPending()
	}
	saved, err := s.deps.Store.Save(ctx, sync)
	if errors.Is(err, store.ErrNameTaken) {
		return nil, nameTaken(sync.Name(), projectID)
	}
	if err != nil {
		return nil, err
	}
	if saved.IsAutoSyncEnabled() {
		if err := s.deps.Jobs.QueueSync(ctx, saved.ID()); err != nil {
			return nil, err
		}
	}
	return saved, nil
}
