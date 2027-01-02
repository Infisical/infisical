package service

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificate/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// DeletedSyncs tells the PKI syncs that held a deleted certificate, so auto-sync ones remove it from their
// destination.
type DeletedSyncs interface {
	CertificateDeleted(ctx context.Context, actor *auth.Identity, cert *models.Certificate, syncIDs []uuid.UUID)
}

// Deleted is a certificate the delete removed.
type Deleted struct {
	Certificate      *models.Certificate
	StatusAtDeletion models.Status
	ApplicationName  *string
}

func deletionSignerError() error {
	return errutil.BadRequest("Cannot delete certificate because it is currently in use by a code signing signer")
}

// Delete soft deletes a certificate: the row stays in the inventory and its body and private key go.
func (s *Service) Delete(ctx context.Context, actor *auth.Identity, l Lookup) (*Deleted, error) {
	cert, err := s.find(ctx, actor, l)
	if err != nil {
		return nil, err
	}
	// TODO(port): pki-applications — a certificate in an Application is deleted under the Application's
	// permissions and its deletion approval policy, neither of which is resolved here yet.
	if cert.ApplicationID() != nil {
		return nil, errutil.NotImplemented("Deleting a certificate in an Application is not available in this server yet")
	}
	if _, _, err := s.assertCanChange(ctx, actor, cert, ActionDelete); err != nil {
		return nil, err
	}
	if err := cert.AssertNotAlreadyDeleted(); err != nil {
		return nil, err
	}
	used, err := s.deps.Store.IsUsedBySigner(ctx, cert.ID())
	if err != nil {
		return nil, err
	}
	if used {
		return nil, deletionSignerError()
	}

	change := s.changeBy(ctx, actor)
	var deleted *models.Certificate
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		if err := st.Certificates.LockSerialNumber(ctx, cert.SerialNumber()); err != nil {
			return err
		}
		locked, err := st.Certificates.FindByIDForUpdate(ctx, cert.ID())
		if err != nil {
			return err
		}
		if locked == nil {
			return errutil.BadRequest("Certificate '%s' was already deleted.", cert.DisplayName())
		}
		if err := locked.AssertNotAlreadyDeleted(); err != nil {
			return err
		}
		if same, applicationChanged := cert.SameCoverage(locked); !same {
			what := "profile"
			if applicationChanged {
				what = "Application"
			}
			return errutil.BadRequest("The %s of certificate '%s' changed while it was being deleted, so it wasn't deleted. Delete it again.", what, cert.DisplayName())
		}
		used, err := st.Certificates.IsUsedBySigner(ctx, cert.ID())
		if err != nil {
			return err
		}
		if used {
			return deletionSignerError()
		}
		var syncIDs []uuid.UUID
		deleted, syncIDs, err = st.Certificates.SoftDelete(ctx, cert.ID(), change)
		if err != nil {
			return err
		}
		if deleted == nil {
			return errutil.BadRequest("Certificate '%s' was already deleted.", cert.DisplayName())
		}
		if len(syncIDs) > 0 {
			tx.AfterCommit(func(ctx context.Context) { s.deps.DeletedSyncs.CertificateDeleted(ctx, actor, deleted, syncIDs) })
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &Deleted{Certificate: deleted, StatusAtDeletion: deleted.StatusIgnoringDeletion(time.Now()), ApplicationName: nil}, nil
}

// changeBy attributes a change to the actor and the client the request came from. The name only labels the
// change, so failing to read it does not stop the change.
func (s *Service) changeBy(ctx context.Context, actor *auth.Identity) models.Change {
	var actorID *uuid.UUID
	var name *string
	if actor.Actor == auth.ActorTypeUser || actor.Actor == auth.ActorTypeIdentity {
		id := actor.ActorID
		actorID = &id
		n, err := s.deps.ActorNames.Name(ctx, string(actor.Actor), id.String())
		if err != nil {
			s.logger.WarnContext(ctx, "Failed to read the name of the actor changing a certificate", "actorType", actor.Actor, "error", err)
		}
		name = n
	}
	return models.NewChange(string(actor.Actor), actorID, name, viaOf(actor.UserAgentType))
}

func viaOf(userAgentType string) models.ChangeVia {
	switch auditlog.UserAgentType(userAgentType) {
	case auditlog.UserAgentTypeWeb:
		return models.ViaUI
	case auditlog.UserAgentTypeCLI:
		return models.ViaCLI
	case auditlog.UserAgentTypeK8Operator:
		return models.ViaKubernetesOperator
	case auditlog.UserAgentTypeTerraform:
		return models.ViaTerraform
	case auditlog.UserAgentTypePythonSDK, auditlog.UserAgentTypeNodeSDK:
		return models.ViaSDK
	default:
		return models.ViaAPI
	}
}
