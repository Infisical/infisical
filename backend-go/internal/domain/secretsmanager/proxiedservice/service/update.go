package service

import (
	"context"
	"slices"
	"strings"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/secretsmanager/proxiedservice/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// UpdateInput changes a service. A nil field is left as it is; Credentials, when set, replaces
// the whole set. The handler has already validated the shape of each value.
type UpdateInput struct {
	Name        *string
	HostPattern *string
	IsEnabled   *bool
	Credentials []models.Credential
	// ReplaceCredentials tells an absent credentials field from one given.
	ReplaceCredentials bool
}

// Update edits a service. The credentials the service will have afterwards are checked on every
// update, not only when they are replaced: an editor who cannot read a secret could otherwise
// reroute or enable a service that keeps it, and have the proxy send the value to a host they
// control.
func (s *Service) Update(ctx context.Context, actor *auth.Identity, serviceID string, in UpdateInput) (*Scoped, error) {
	at, err := s.locate(ctx, actor, serviceID)
	if err != nil {
		return nil, err
	}
	service, environment := at.service, at.service.EnvironmentSlug()
	if err := at.ability.Assert(ActionEdit, environment, at.secretPath); err != nil {
		return nil, err
	}

	if in.Name != nil && service.IsRenamedBy(*in.Name) {
		conflicting, err := s.deps.Store.FindByName(ctx, service.FolderID(), *in.Name)
		if err != nil {
			return nil, err
		}
		if conflicting != nil {
			return nil, errutil.BadRequest(`A proxied service named "%s" already exists in this folder`, *in.Name)
		}
	}

	effective := in.Credentials
	if !in.ReplaceCredentials {
		if effective, err = s.deps.Store.ListCredentials(ctx, []string{serviceID}); err != nil {
			return nil, err
		}
	}
	if err := s.assertSecretsReadable(ctx, actor, service.ProjectID(), environment, at.secretPath, effective); err != nil {
		return nil, err
	}
	if err := s.assertDynamicSecretsLeasable(ctx, actor, at.ability, environment, at.secretPath, service.FolderID(), effective); err != nil {
		return nil, err
	}

	changed := in.Name != nil || in.HostPattern != nil || in.IsEnabled != nil
	if in.Name != nil {
		service.Rename(*in.Name)
	}
	if in.HostPattern != nil {
		service.RouteTo(*in.HostPattern)
	}
	if in.IsEnabled != nil {
		if *in.IsEnabled {
			service.Enable()
		} else {
			service.Disable()
		}
	}

	result := &Scoped{Service: service, Credentials: effective, ProjectID: service.ProjectID(), Environment: environment, SecretPath: at.secretPath}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if changed {
			saved, err := st.Services.Save(ctx, service)
			if err != nil {
				return err
			}
			if saved == nil {
				return errutil.NotFound(`Proxied service with ID "%s" not found`, serviceID)
			}
			result.Service = saved
		}
		if in.ReplaceCredentials {
			if result.Credentials, err = st.Services.ReplaceCredentials(ctx, serviceID, in.Credentials); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

// assertSecretsReadable requires the actor to be able to read the value of every static secret
// the credentials reference: the proxy brokers the value on the actor's behalf, so attaching one
// they cannot read would let them take it off the wire.
func (s *Service) assertSecretsReadable(ctx context.Context, actor *auth.Identity, projectID, environment, secretPath string, credentials []models.Credential) error {
	keys := models.SecretKeys(credentials)
	if len(keys) == 0 {
		return nil
	}
	hidden, missing, err := s.deps.Secrets.Unreadable(ctx, actor, SecretQuery{
		ProjectID: projectID, Environment: environment, SecretPath: secretPath, Keys: keys,
	})
	if err != nil {
		return err
	}
	if len(hidden) > 0 {
		return errutil.Forbidden("You do not have permission to read the value of secret(s): %s", strings.Join(hidden, ", "))
	}
	if len(missing) > 0 {
		return errutil.BadRequest("Referenced secret(s) not found in folder or its imports: %s", strings.Join(missing, ", "))
	}
	return nil
}

// assertDynamicSecretsLeasable requires every dynamic secret the credentials reference to exist
// in the folder, be leasable by the actor, and produce the referenced field in a form the proxy
// can broker over HTTP.
func (s *Service) assertDynamicSecretsLeasable(ctx context.Context, actor *auth.Identity, ability Ability, environment, secretPath, folderID string, credentials []models.Credential) error {
	names := models.DynamicSecretNames(credentials)
	if len(names) == 0 {
		return nil
	}
	if !s.deps.License.HasFeature(ctx, actor.OrgID.String(), licensemodels.FeatureDynamicSecret) {
		return errutil.BadRequest("Failed to reference a dynamic secret due to plan restriction. Upgrade your plan to use dynamic secrets.")
	}
	found, err := s.deps.DynamicSecrets.FindByNames(ctx, folderID, names)
	if err != nil {
		return err
	}
	byName := map[string]*DynamicSecret{}
	for i := range found {
		byName[found[i].Name] = &found[i]
	}
	var missing []string
	for _, name := range names {
		if byName[name] == nil {
			missing = append(missing, name)
		}
	}
	if len(missing) > 0 {
		return errutil.BadRequest("Referenced dynamic secret(s) not found in this folder: %s", strings.Join(missing, ", "))
	}

	for _, c := range credentials {
		if c.DynamicSecretName == "" {
			continue
		}
		dynamicSecret := byName[c.DynamicSecretName]
		if err := ability.AssertLease(environment, secretPath, dynamicSecret); err != nil {
			return err
		}
		fields, brokerable := models.BrokerableFields(dynamicSecret.Provider)
		if !brokerable {
			return errutil.BadRequest(`Dynamic secret "%s" (%s) can't be brokered over HTTP`, dynamicSecret.Name, dynamicSecret.Provider)
		}
		if !slices.Contains(fields, c.DynamicSecretField) {
			return errutil.BadRequest(`"%s" is not a valid output field for dynamic secret "%s" (%s). Allowed: %s`,
				c.DynamicSecretField, dynamicSecret.Name, dynamicSecret.Provider, strings.Join(fields, ", "))
		}
	}
	return nil
}
