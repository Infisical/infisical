package service

import (
	"context"
	"crypto/sha256"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"syscall"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/acme/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/errutil"
)

// ChallengeAttempts is how many times the queue tries a challenge before it is marked invalid.
const ChallengeAttempts = 3

const http01Timeout = 10 * time.Second

// maxHTTP01Body bounds the challenge response read; a key authorization is well under 1 KiB.
const maxHTTP01Body = 64 << 10

// ValidateChallenge checks a processing challenge's response. retryCount starts at 1; the attempt
// numbered ChallengeAttempts-1 or later that fails marks the challenge, its authorization and its
// orders invalid.
func (s *Service) ValidateChallenge(ctx context.Context, challengeID uuid.UUID, retryCount int) error {
	target, err := s.deps.Store.FindChallengeTarget(ctx, challengeID)
	if err != nil {
		return err
	}
	if target == nil {
		return errutil.NotFound("ACME challenge not found")
	}
	if target.Challenge.Status != models.ChallengeProcessing {
		return errutil.BadRequest("ACME challenge is %s instead of %s", target.Challenge.Status, models.ChallengeProcessing)
	}
	actor := accountActor(target.ProfileID, target.AccountID)
	var validationErr error
	switch target.Challenge.Type {
	case models.ChallengeHTTP01:
		validationErr = s.validateHTTP01(ctx, target)
	case models.ChallengeDNS01:
		validationErr = s.validateDNS01(ctx, target)
	case models.ChallengeTLSALPN01:
		validationErr = errutil.BadRequest("Unsupported challenge type: %s", target.Challenge.Type)
	default:
		validationErr = errutil.BadRequest("Unsupported challenge type: %s", target.Challenge.Type)
	}
	if validationErr == nil {
		if err := s.deps.Store.MarkChallengeValid(ctx, challengeID); err != nil {
			validationErr = err
		} else {
			return s.deps.Audit.Record(ctx, AuditEntry{
				ProjectID: target.ProjectID, Actor: actor,
				Event: auditlog.Event{Type: auditlog.EventTypePassAcmeChallenge, Metadata: auditlog.PassedAcmeChallengeEventMetadata{
					ChallengeID: challengeID.String(), Type: string(target.Challenge.Type),
				}},
			})
		}
	}
	finalAttempt := retryCount >= ChallengeAttempts-1
	if finalAttempt {
		s.logger.WarnContext(ctx, "Last attempt to validate ACME challenge response failed, marking challenge as invalid",
			"challengeId", challengeID, "err", validationErr)
		if err := s.deps.Store.MarkChallengeInvalid(ctx, challengeID); err != nil {
			return err
		}
	}
	eventType := auditlog.EventTypeAttemptAcmeChallenge
	var metadata any = auditlog.AttemptAcmeChallengeEventMetadata{
		ChallengeID: challengeID.String(), Type: string(target.Challenge.Type), RetryCount: retryCount, ErrorMessage: errorMessage(validationErr),
	}
	if finalAttempt {
		eventType = auditlog.EventTypeFailAcmeChallenge
		metadata = auditlog.FailAcmeChallengeEventMetadata{
			ChallengeID: challengeID.String(), Type: string(target.Challenge.Type), RetryCount: retryCount, ErrorMessage: errorMessage(validationErr),
		}
	}
	if err := s.deps.Audit.Record(ctx, AuditEntry{ProjectID: target.ProjectID, Actor: actor, Event: auditlog.Event{Type: eventType, Metadata: metadata}}); err != nil {
		return err
	}
	return classifyValidationError(validationErr)
}

func errorMessage(err error) string {
	var p *models.Problem
	if errors.As(err, &p) {
		return p.Detail
	}
	var e *errutil.Error
	if errors.As(err, &e) {
		return e.Message
	}
	return err.Error()
}

// classifyValidationError turns a network failure into the ACME problem the TS backend reports.
func classifyValidationError(err error) error {
	var p *models.Problem
	if errors.As(err, &p) {
		return err
	}
	var dnsErr *net.DNSError
	switch {
	case errors.As(err, &dnsErr) && dnsErr.IsNotFound:
		return models.DNSFailure()
	case errors.Is(err, syscall.ECONNREFUSED):
		return models.ConnectionError("Connection refused")
	case errors.Is(err, syscall.ECONNRESET):
		return models.ConnectionError("Connection reset by peer")
	case errors.Is(err, context.DeadlineExceeded) || isTimeout(err):
		return models.ConnectionError("Connection timed out")
	default:
		return err
	}
}

func isTimeout(err error) bool {
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}

func (s *Service) validateHTTP01(ctx context.Context, target *models.ChallengeTarget) error {
	host := target.IdentifierValue
	if override, ok := s.deps.Config.HTTP01HostOverrides[host]; ok && override != "" {
		s.logger.WarnContext(ctx, "Using ACME development HTTP-01 challenge host override", "srcHost", host, "dstHost", override)
		host = override
	}
	hostHeader := target.IdentifierValue
	if ip := net.ParseIP(host); ip != nil && strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	if ip := net.ParseIP(hostHeader); ip != nil && strings.Contains(hostHeader, ":") {
		hostHeader = "[" + hostHeader + "]"
	}
	ctx, cancel := context.WithTimeout(ctx, http01Timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+host+"/.well-known/acme-challenge/"+target.AuthToken, nil)
	if err != nil {
		return err
	}
	req.Host = hostHeader
	resp, err := s.deps.HTTPClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return models.IncorrectResponse("ACME challenge response is not 200: %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxHTTP01Body))
	if err != nil {
		return err
	}
	if strings.TrimRight(string(body), " \t\r\n") != target.KeyAuthorization() {
		return models.IncorrectResponse("ACME HTTP-01 challenge response is not correct")
	}
	return nil
}

func (s *Service) validateDNS01(ctx context.Context, target *models.ChallengeTarget) error {
	records, err := s.deps.Resolver.LookupTXT(ctx, "_acme-challenge."+target.IdentifierValue)
	if err != nil {
		return err
	}
	digest := sha256.Sum256([]byte(target.KeyAuthorization()))
	expected := b64.EncodeToString(digest[:])
	for _, record := range records {
		if strings.TrimSpace(record) == expected {
			return nil
		}
	}
	return models.IncorrectResponse("ACME DNS-01 challenge response is not correct")
}
