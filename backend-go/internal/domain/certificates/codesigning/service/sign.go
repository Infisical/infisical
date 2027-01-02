package service

import (
	"context"
	"encoding/base64"
	"errors"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/crypto/sign"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Signature is a signature made with a signer's key.
type Signature struct {
	Signer    *models.Signer
	Signature string
}

// Sign signs data with the signer's key and records the signing operation.
func (s *Service) Sign(ctx context.Context, actor *auth.Identity, signerID uuid.UUID, in *models.SigningInput) (*Signature, error) {
	signer, err := s.authorize(ctx, actor, signerID, models.ActionSign)
	if err != nil {
		return nil, err
	}
	detail, err := s.deps.Store.FindDetail(ctx, signerID)
	if err != nil {
		return nil, err
	}
	if detail == nil {
		return nil, models.NotFoundError(signerID.String())
	}
	signer = detail.Signer
	if err := detail.AssertCanSign(s.deps.Now()); err != nil {
		return nil, err
	}
	if err := in.Validate(); err != nil {
		return nil, err
	}
	material, err := s.certificateMaterial(ctx, *signer.CertificateID())
	if err != nil {
		return nil, err
	}
	if material.IsHSM() {
		if material.KeyAlgorithm == nil {
			return nil, errutil.BadRequest("HSM-backed certificate is missing keyAlgorithm; re-issue the certificate.")
		}
		return nil, errutil.NotImplemented("Signing with an HSM-backed signer is not implemented yet")
	}
	privateKeyPEM, err := s.privateKey(ctx, signer, material)
	if err != nil {
		return nil, err
	}
	key, err := models.ParsePrivateKeyPEM(privateKeyPEM)
	if err != nil {
		return nil, errutil.InternalServer("Failed to parse the signer private key").WithErrf("codesigning.Sign(%s): %w", signerID, err)
	}
	family, err := models.KeyFamily(key)
	if err != nil {
		return nil, err
	}
	if err := models.AssertSigningAlgorithmFits(in.SigningAlgorithm, family); err != nil {
		return nil, err
	}
	if policyID := signer.Record().ApprovalPolicyID; policyID != nil {
		steps, err := s.deps.Store.CountApprovalPolicySteps(ctx, *policyID)
		if err != nil {
			return nil, err
		}
		if steps > 0 {
			return nil, errutil.NotImplemented("Signing with a signer that has an approval policy is not implemented yet")
		}
	}
	if in.ActorName, err = s.actorName(ctx, actor); err != nil {
		return nil, err
	}

	signature, signErr := sign.New(sign.KeyAlgorithm(family)).Sign(ctx, in.Data, privateKeyPEM, sign.SigningAlgorithm(in.SigningAlgorithm), in.IsDigest)
	op := models.NewSigningOperation(signer, string(actor.Actor), actor.ActorID, in, signErr, s.deps.Now())
	if signErr != nil {
		s.logger.ErrorContext(ctx, "code signing failed", "signer", signer.Name(), "error", signErr)
		if err := s.deps.Store.CreateOperation(ctx, &op); err != nil {
			s.logger.WarnContext(ctx, "failed to record signing-operation failure row", "error", err)
		}
		var e *errutil.Error
		if errors.As(signErr, &e) {
			return nil, e
		}
		return nil, errutil.InternalServer("Code signing failed").WithErrf("codesigning.Sign(%s): %w", signerID, signErr)
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if err := st.Signers.CreateOperation(ctx, &op); err != nil {
			return err
		}
		return st.Signers.MarkSigned(ctx, signerID, s.deps.Now())
	})
	if err != nil {
		return nil, err
	}
	return &Signature{Signer: signer, Signature: base64.StdEncoding.EncodeToString(signature)}, nil
}

// actorName is the name recorded on the operation: a signed-in user's full name, or the identity's name.
func (s *Service) actorName(ctx context.Context, actor *auth.Identity) (*string, error) {
	if actor.AuthMode == auth.AuthModeIdentityAccessToken && actor.Name != "" {
		return &actor.Name, nil
	}
	if actor.AuthMode != auth.AuthModeJWT || actor.Actor != auth.ActorTypeUser {
		return nil, nil
	}
	details, err := s.deps.Store.ActorDetails(ctx, models.MemberUser, []uuid.UUID{actor.ActorID})
	if err != nil {
		return nil, err
	}
	if d := details[actor.ActorID]; d != nil {
		return d.Name, nil
	}
	return nil, nil
}
