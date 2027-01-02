package service

import (
	"context"
	"crypto/rsa"
	"crypto/x509"
	"time"

	"github.com/google/uuid"

	estmodels "github.com/infisical/api/internal/domain/certificates/est/models"
	"github.com/infisical/api/internal/domain/certificates/scep/models"
	"github.com/infisical/api/internal/domain/certificates/scep/pkimessage"
	"github.com/infisical/api/internal/platform/crypto/password"
	"github.com/infisical/api/internal/platform/errutil"
)

// RAKeys decrypts a SCEP configuration's RA private key with the project's certificate KMS key.
type RAKeys interface {
	DecryptRAKey(ctx context.Context, projectID string, encrypted []byte) ([]byte, error)
}

// Signers answers whether a client's signing certificate is a live, unrevoked certificate of the CA, which is
// what authorizes certificate-based renewal.
type Signers interface {
	IssuedByCA(ctx context.Context, caID uuid.UUID, signer *x509.Certificate) (bool, error)
}

// CertificateRequest is the state of the certificate request a SCEP transaction is waiting on.
type CertificateRequest struct {
	Status models.RequestStatus
	// Certificate is the issued DER certificate, nil until one is stored.
	Certificate []byte
}

type CertificateRequests interface {
	// FindRequest returns the request, or nil when it does not exist.
	FindRequest(ctx context.Context, projectID string, requestID uuid.UUID) (*CertificateRequest, error)
}

// Issuance is a verified enrollment or renewal to sign through the profile's CA.
type Issuance struct {
	ProfileID     uuid.UUID
	ProjectID     string
	ApplicationID *uuid.UUID
	Renewal       bool
	CSR           *x509.CertificateRequest
	Request       *pkimessage.Request
}

type Issuer interface {
	// Issue signs the request and returns the DER certificate.
	Issue(ctx context.Context, in Issuance) ([]byte, error)
}

// EnrollmentEvent is the outcome of a PKCSReq recorded in the project's audit log.
type EnrollmentEvent struct {
	ProjectID     string
	ProfileID     uuid.UUID
	ProfileSlug   string
	TransactionID string
	CSRSubject    string
	ChallengeType models.ChallengeType
	ClientIP      string
	FailReason    string
}

type Audit interface {
	EnrollmentFailed(ctx context.Context, e EnrollmentEvent)
}

// PKIOperation verifies and decrypts a pkiMessage and answers it with a signed CertRep.
func (s *Service) PKIOperation(ctx context.Context, scope Scope, message []byte, clientIP string) ([]byte, error) {
	ec, err := s.loadContext(ctx, scope)
	if err != nil {
		return nil, err
	}
	ra, err := s.registrationAuthority(ctx, ec)
	if err != nil {
		return nil, err
	}
	req, err := pkimessage.Parse(message, ra.Key)
	if err != nil {
		return nil, err
	}
	switch req.Type {
	case pkimessage.MessagePKCSReq:
		return s.enroll(ctx, scope, ec, ra, req, clientIP)
	case pkimessage.MessageRenewalReq:
		return s.renew(ctx, scope, ec, ra, req)
	case pkimessage.MessageGetCertInitial:
		return s.certInitial(ctx, ec, ra, req)
	default:
		return nil, errutil.BadRequest("Unsupported SCEP message type: %s", req.Type)
	}
}

func (s *Service) registrationAuthority(ctx context.Context, ec *enrollmentContext) (pkimessage.RA, error) {
	raCerts := estmodels.ParsePEMCertificates(ec.config.RACertificate)
	if len(raCerts) == 0 {
		return pkimessage.RA{}, errutil.InternalServer("Failed to parse the SCEP RA certificate")
	}
	keyDER, err := s.deps.RAKeys.DecryptRAKey(ctx, ec.profile.ProjectID, ec.config.EncryptedRAKey)
	if err != nil {
		return pkimessage.RA{}, err
	}
	key, err := parseRSAKey(keyDER)
	if err != nil {
		return pkimessage.RA{}, errutil.InternalServer("Failed to load the SCEP RA key").WithErrf("scep.registrationAuthority: %w", err)
	}
	return pkimessage.RA{Certificate: raCerts[0], Key: key}, nil
}

func parseRSAKey(der []byte) (*rsa.PrivateKey, error) {
	if key, err := x509.ParsePKCS1PrivateKey(der); err == nil {
		return key, nil
	}
	parsed, err := x509.ParsePKCS8PrivateKey(der)
	if err != nil {
		return nil, err
	}
	key, ok := parsed.(*rsa.PrivateKey)
	if !ok {
		return nil, errutil.InternalServer("The SCEP RA key is not an RSA key")
	}
	return key, nil
}

func (s *Service) enroll(ctx context.Context, scope Scope, ec *enrollmentContext, ra pkimessage.RA, req *pkimessage.Request, clientIP string) ([]byte, error) {
	csr, err := x509.ParseCertificateRequest(req.CSR)
	if err != nil {
		return nil, errutil.BadRequest("Invalid CSR in SCEP enrollment request")
	}
	valid, err := s.challengeValid(ctx, ec.config, pkimessage.ChallengePassword(csr.RawTBSCertificateRequest))
	if err != nil {
		return nil, err
	}
	if !valid {
		// Many clients (sscep among them) renew with PKCSReq, so a request signed by a live certificate of the
		// profile's CA is a renewal even without a challenge.
		if ec.config.AllowCertBasedRenewal && ec.ca.Internal {
			renewal, err := s.deps.Signers.IssuedByCA(ctx, *ec.profile.CaID, req.SignerCertificate)
			if err != nil {
				return nil, err
			}
			if renewal {
				return s.renew(ctx, scope, ec, ra, req)
			}
		}
		s.deps.Audit.EnrollmentFailed(ctx, EnrollmentEvent{
			ProjectID: ec.profile.ProjectID, ProfileID: ec.profile.ID, ProfileSlug: ec.profile.Slug,
			TransactionID: req.TransactionID, CSRSubject: csr.Subject.String(), ChallengeType: ec.config.ChallengeType,
			ClientIP: clientIP, FailReason: "Invalid challenge password",
		})
		return replyFailure(ra, req.ReplyTo(), pkimessage.FailBadRequest)
	}
	return s.issue(ctx, scope, ec, ra, req, csr, false)
}

func (s *Service) challengeValid(ctx context.Context, config *models.Config, challenge string) (bool, error) {
	switch config.ChallengeType {
	case models.ChallengeStatic:
		if challenge == "" || config.HashedChallengePassword == nil {
			return false, nil
		}
		ok, err := password.Compare(challenge, *config.HashedChallengePassword)
		if err != nil {
			return false, nil
		}
		return ok, nil
	case models.ChallengeDynamic:
		if challenge == "" {
			return false, nil
		}
		return s.deps.Store.ConsumeDynamicChallenge(ctx, config.ID, models.HashDynamicChallenge(challenge))
	case models.ChallengeMicrosoftIntune:
		return false, errutil.NotImplemented("SCEP Microsoft Intune challenge validation is not available yet")
	default:
		return false, errutil.BadRequest("Unsupported SCEP challenge type: %s", config.ChallengeType)
	}
}

func (s *Service) renew(ctx context.Context, scope Scope, ec *enrollmentContext, ra pkimessage.RA, req *pkimessage.Request) ([]byte, error) {
	if !ec.config.AllowCertBasedRenewal {
		return replyFailure(ra, req.ReplyTo(), pkimessage.FailBadRequest)
	}
	csr, err := x509.ParseCertificateRequest(req.CSR)
	if err != nil {
		return nil, errutil.BadRequest("Invalid CSR in SCEP renewal request")
	}
	return s.issue(ctx, scope, ec, ra, req, csr, true)
}

func (s *Service) issue(ctx context.Context, scope Scope, ec *enrollmentContext, ra pkimessage.RA, req *pkimessage.Request, csr *x509.CertificateRequest, renewal bool) ([]byte, error) {
	certDER, err := s.deps.Issuer.Issue(ctx, Issuance{
		ProfileID: ec.profile.ID, ProjectID: ec.profile.ProjectID, ApplicationID: scope.ApplicationID,
		Renewal: renewal, CSR: csr, Request: req,
	})
	if err != nil {
		return nil, err
	}
	out, err := pkimessage.Success(ra, req.ReplyTo(), certDER)
	if err != nil {
		return nil, errutil.InternalServer("Failed to build the SCEP response").WithErrf("scep.issue: %w", err)
	}
	return out, nil
}

// certInitial answers a client polling for a certificate that was pending when it enrolled.
func (s *Service) certInitial(ctx context.Context, ec *enrollmentContext, ra pkimessage.RA, req *pkimessage.Request) ([]byte, error) {
	reply := req.ReplyTo()
	transaction, err := s.deps.Store.FindTransaction(ctx, ec.profile.ID, req.TransactionID)
	if err != nil {
		return nil, err
	}
	if transaction == nil {
		return replyFailure(ra, reply, pkimessage.FailBadCertID)
	}
	if transaction.Expired(time.Now()) {
		return replyFailure(ra, reply, pkimessage.FailBadTime)
	}
	if transaction.CertificateRequestID == nil {
		return replyFailure(ra, reply, pkimessage.FailBadRequest)
	}
	request, err := s.deps.Requests.FindRequest(ctx, ec.profile.ProjectID, *transaction.CertificateRequestID)
	if err != nil {
		return nil, err
	}
	if request == nil {
		return replyFailure(ra, reply, pkimessage.FailBadRequest)
	}
	switch {
	case request.Status.Pending():
		out, err := pkimessage.Pending(ra, reply)
		if err != nil {
			return nil, errutil.InternalServer("Failed to build the SCEP response").WithErrf("scep.certInitial: %w", err)
		}
		return out, nil
	case request.Status == models.RequestIssued && request.Certificate != nil:
		if ec.config.ChallengeType == models.ChallengeMicrosoftIntune {
			return nil, errutil.NotImplemented("SCEP Microsoft Intune issuance notification is not available yet")
		}
		recipient, err := x509.ParseCertificate(transaction.SignerCertificateDER)
		if err != nil {
			return replyFailure(ra, reply, pkimessage.FailBadRequest)
		}
		reply.Certificate = recipient
		reply.CipherOID = ""
		if transaction.ClientCipherOID != nil {
			reply.CipherOID = *transaction.ClientCipherOID
		}
		out, err := pkimessage.Success(ra, reply, request.Certificate)
		if err != nil {
			return nil, errutil.InternalServer("Failed to build the SCEP response").WithErrf("scep.certInitial: %w", err)
		}
		return out, nil
	default:
		return replyFailure(ra, reply, pkimessage.FailBadRequest)
	}
}

func replyFailure(ra pkimessage.RA, to pkimessage.Recipient, info pkimessage.FailInfo) ([]byte, error) {
	out, err := pkimessage.Failure(ra, to, info)
	if err != nil {
		return nil, errutil.InternalServer("Failed to build the SCEP response").WithErrf("scep.replyFailure: %w", err)
	}
	return out, nil
}
