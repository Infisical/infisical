package service

import (
	"context"
	"encoding/base64"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/pamsession/models"
	"github.com/infisical/api/internal/platform/errutil"
)

// Recording is what a gateway needs to encrypt and upload a session's recording. UploadToken is
// empty on a re-fetch: only its hash is stored and the gateway keeps the token it was first given.
type Recording struct {
	SessionKey     string
	UploadToken    string
	StorageBackend models.StorageBackend
	ProjectID      string
	SessionID      uuid.UUID
}

// GatewayFetch is the result of a gateway fetching a session's credentials. Started is true only
// for the fetch that claimed the recording key, which is the one the session start is audited for.
type GatewayFetch struct {
	Session     *models.Session
	Credentials map[string]any
	PolicyRules any
	Recording   *Recording
	Started     bool
}

func (s *Service) CredentialsForGateway(ctx context.Context, gatewayID, orgID, id uuid.UUID) (*GatewayFetch, error) {
	session, err := s.findServedBy(ctx, id, gatewayID)
	if err != nil {
		return nil, err
	}
	if err := session.AssertLive(s.deps.Now()); err != nil {
		return nil, err
	}
	accountID := session.AccountID()
	if accountID == nil {
		return nil, errutil.BadRequest("Session has no linked account")
	}
	account, err := s.deps.AccountSecrets.FindByID(ctx, *accountID)
	if err != nil {
		return nil, err
	}
	if account == nil {
		return nil, errutil.NotFound("Account not found")
	}
	// Before activating the session or claiming recording secrets, so a refused fetch leaves nothing behind.
	if err := s.assertGatewayCanServe(ctx, gatewayID, account); err != nil {
		return nil, err
	}
	credentials, err := s.gatewayCredentials(session, account, s.deps.Now())
	if err != nil {
		return nil, err
	}
	if session.Status() == models.StatusStarting {
		if _, err := s.deps.Store.Activate(ctx, id); err != nil {
			return nil, err
		}
	}
	recording, started, err := s.claimRecording(ctx, session, models.RecordingBackendFromSettings(account.TemplateSettings))
	if err != nil {
		return nil, err
	}
	return &GatewayFetch{
		Session: session, Credentials: credentials,
		PolicyRules: models.SessionPolicyRules(account.AccountType, account.TemplatePolicies, account.TemplateSettings),
		Recording:   recording, Started: started,
	}, nil
}

// claimRecording hands out the session's recording key. A gateway fetches credentials per
// connection, so two fetches can mint at once; the store keeps the first key and the loser
// returns that one, or its uploads would fail forever.
func (s *Service) claimRecording(ctx context.Context, session *models.Session, backend models.StorageBackend) (*Recording, bool, error) {
	projectID, id := session.ProjectID(), session.ID()
	stored := session.EncryptedKey()
	if len(stored) == 0 {
		secrets, err := models.NewRecordingSecrets(projectID, id)
		if err != nil {
			return nil, false, errutil.InternalServer("Failed to create recording key").WithErrf("pamsession.claimRecording(session=%s): %w", id, err)
		}
		wrapped, err := s.deps.Keys.Encrypt(ctx, projectID, secrets.WrapPayload)
		if err != nil {
			return nil, false, err
		}
		claimed, found, err := s.deps.Store.ClaimRecordingSecrets(ctx, id, wrapped, secrets.UploadTokenHash)
		if err != nil {
			return nil, false, err
		}
		if !found || len(claimed) == 0 {
			return nil, false, errutil.NotFound("Session with ID '%s' was not found", id)
		}
		if string(claimed) == string(wrapped) {
			return &Recording{
				SessionKey:     base64.StdEncoding.EncodeToString(secrets.SessionKey),
				UploadToken:    base64.StdEncoding.EncodeToString(secrets.UploadToken),
				StorageBackend: backend, ProjectID: projectID, SessionID: id,
			}, true, nil
		}
		stored = claimed
	}
	key, err := s.unwrapKey(ctx, session, stored)
	if err != nil {
		return nil, false, err
	}
	return &Recording{
		SessionKey: base64.StdEncoding.EncodeToString(key), StorageBackend: backend, ProjectID: projectID, SessionID: id,
	}, false, nil
}

func (s *Service) unwrapKey(ctx context.Context, session *models.Session, wrapped []byte) ([]byte, error) {
	payload, err := s.deps.Keys.Decrypt(ctx, session.ProjectID(), wrapped)
	if err != nil {
		return nil, err
	}
	return models.UnwrapSessionKey(session.ProjectID(), session.ID(), payload)
}
