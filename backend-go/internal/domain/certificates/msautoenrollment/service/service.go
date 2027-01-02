// Package service answers Microsoft certificate autoenrollment: MS-XCEP policy requests (CEP) and WS-Trust
// security token requests (CES) from Windows clients enrolling through a PKI application's profile.
package service

import (
	"context"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

type Service struct{ logger *slog.Logger }

func New(_ context.Context, logger *slog.Logger) *Service { return &Service{logger: logger} }

// Request is one SOAP call, authenticated by the client's Authorization header.
type Request struct {
	ApplicationID uuid.UUID
	ProfileID     uuid.UUID
	Authorization string
	Body          string
	ClientIP      string
}

// Response is the SOAP envelope and status the client receives, including SOAP faults.
type Response struct {
	StatusCode int
	Headers    map[string]string
	Body       string
}

// TODO(port): certificates-core — the SOAP/XCEP/WS-Trust handling needs the application enrollment
// credentials, the CA chain and issuance through the profile (microsoft-autoenrollment-service.ts).

func (s *Service) Policies(context.Context, Request) (*Response, error) {
	return nil, errutil.NotImplemented("Microsoft autoenrollment policy requests are not available yet")
}

func (s *Service) RequestSecurityToken(context.Context, Request) (*Response, error) {
	return nil, errutil.NotImplemented("Microsoft autoenrollment certificate requests are not available yet")
}
