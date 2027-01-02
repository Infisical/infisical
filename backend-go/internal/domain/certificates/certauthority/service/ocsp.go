package service

import (
	"bytes"
	"context"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// OcspCache is the shared cache of signed single-certificate OCSP responses; reads go to the primary
// so a revocation is never answered from a stale replica.
type OcspCache interface {
	GetPrimary(ctx context.Context, key string) (string, bool, error)
	SetWithExpiry(ctx context.Context, key string, ttl time.Duration, value string) error
}

// OcspCertificate is a certificate's revocation state as the OCSP responder reads it.
type OcspCertificate struct {
	SerialNumber     string
	Revoked          bool
	RevokedAt        *time.Time
	RevocationReason *int
}

// OcspCertificates reads, from the primary, the CA's certificates with any of the serial numbers.
type OcspCertificates interface {
	BySerialNumbers(ctx context.Context, caID uuid.UUID, serialNumbers []string) ([]OcspCertificate, error)
}

// OcspResult is the DER body and how long a client may cache it (0: not at all).
type OcspResult struct {
	Response []byte
	MaxAge   time.Duration
}

type ocspCached struct {
	DER        string `json:"der"`
	ExpiresAt  int64  `json:"expiresAt"`
	CertStatus string `json:"certStatus"`
	Generation string `json:"generation"`
}

type ocspFlight struct {
	done   chan struct{}
	result OcspResult
}

// ocspState is the responder's process-wide state: the signing limiter and the in-flight misses.
type ocspState struct {
	limiter *keyedLimiter
	mu      sync.Mutex
	flights map[string]*ocspFlight
}

func newOcspState() *ocspState {
	return &ocspState{limiter: newKeyedLimiter(4, 2, 5*time.Second, 64, 256, 512), flights: map[string]*ocspFlight{}}
}

func ocspError(status OcspResponseStatus) OcspResult {
	return OcspResult{Response: BuildOcspErrorResponse(status)}
}

// Ocsp answers an RFC 6960 request for the CA. Every outcome is a DER OCSPResponse; err is only for
// failures the caller turns into internalError.
func (s *Service) Ocsp(ctx context.Context, caID uuid.UUID, der []byte) (OcspResult, error) {
	req := parseOcspRequest(der)
	if req == nil {
		return ocspError(OcspMalformedRequest), nil
	}
	ca, err := s.deps.Store.FindByID(ctx, pgtx.Primary, caID)
	if err != nil {
		return OcspResult{}, err
	}
	if ca == nil || !ca.IsInternal() || !ca.Internal().IsOcspEnabled || ca.Internal().ActiveCaCertID == nil {
		return ocspError(OcspUnauthorized), nil
	}
	internal := ca.Internal()
	row, err := s.deps.Store.FindCert(ctx, pgtx.Primary, *internal.ActiveCaCertID)
	if err != nil {
		return OcspResult{}, err
	}
	if row == nil {
		return ocspError(OcspUnauthorized), nil
	}
	certDER, err := s.deps.Keys.Decrypt(ctx, ca.ProjectID(), row.EncryptedCertificate)
	if err != nil {
		return OcspResult{}, err
	}
	caCert, err := x509.ParseCertificate(certDER)
	if err != nil {
		return OcspResult{}, err
	}
	for _, e := range req.Entries {
		nameHash, keyHash, ok := ocspIdentifiers(caCert, e.HashOID)
		if !ok || !bytes.Equal(nameHash, e.IssuerNameHash) || !bytes.Equal(keyHash, e.IssuerKeyHash) {
			return ocspError(OcspUnauthorized), nil
		}
	}
	generation := strconv.FormatInt(internal.OcspGeneration, 10)

	cacheKey := ""
	if req.Nonce == nil && len(req.Entries) == 1 && s.deps.OcspCache != nil {
		cacheKey = fmt.Sprintf("ocsp-response:%s:%s:%s", row.ID, req.Entries[0].HashOID, req.Entries[0].SerialNumber)
		raw, found, err := s.deps.OcspCache.GetPrimary(ctx, cacheKey)
		if err != nil {
			return OcspResult{}, err
		}
		var cached ocspCached
		if found && json.Unmarshal([]byte(raw), &cached) == nil {
			remaining := time.Duration((cached.ExpiresAt-s.deps.Now().UnixMilli())/1000) * time.Second
			if remaining > 0 && cached.Generation == generation {
				if body, err := base64.StdEncoding.DecodeString(cached.DER); err == nil {
					return OcspResult{Response: body, MaxAge: remaining}, nil
				}
			}
		}
	}

	produce := func() (OcspResult, error) {
		thisUpdate := s.deps.Now().UTC().Truncate(time.Second)
		validity := ocspResponseValidity
		var response []byte
		var certStatus string
		admitted, err := s.ocsp.limiter.run(ctx, caID.String(), func() error {
			statuses, err := s.ocspStatuses(ctx, caID, req.Entries)
			if err != nil {
				return err
			}
			certStatus = ocspCertStatusLabel(statuses)
			if certStatus == "unknown" {
				validity = ocspUnknownResponseValidity
			}
			signer, _, err := s.caSigner(ctx, pgtx.Primary, ca)
			if err != nil {
				return err
			}
			response, err = buildSignedOcspResponse(signer, caCert, statuses, req.Nonce, thisUpdate, thisUpdate.Add(validity))
			return err
		})
		if err != nil {
			return OcspResult{}, err
		}
		if !admitted {
			return ocspError(OcspTryLater), nil
		}
		if cacheKey != "" {
			value, _ := json.Marshal(ocspCached{
				DER: base64.StdEncoding.EncodeToString(response), ExpiresAt: thisUpdate.Add(validity).UnixMilli(),
				Generation: generation, CertStatus: certStatus,
			})
			if err := s.deps.OcspCache.SetWithExpiry(ctx, cacheKey, validity, string(value)); err != nil {
				return OcspResult{}, err
			}
		}
		if req.Nonce != nil {
			return OcspResult{Response: response}, nil
		}
		return OcspResult{Response: response, MaxAge: validity}, nil
	}
	if cacheKey == "" {
		return produce()
	}
	return s.ocsp.coalesce(cacheKey+":"+generation, produce)
}

// coalesce runs produce once for concurrent callers with the same key.
func (o *ocspState) coalesce(key string, produce func() (OcspResult, error)) (OcspResult, error) {
	o.mu.Lock()
	if f, ok := o.flights[key]; ok {
		o.mu.Unlock()
		<-f.done
		return f.result, nil
	}
	f := &ocspFlight{done: make(chan struct{})}
	o.flights[key] = f
	o.mu.Unlock()
	defer func() {
		o.mu.Lock()
		delete(o.flights, key)
		o.mu.Unlock()
		close(f.done)
	}()
	result, err := produce()
	if err != nil {
		f.result = ocspError(OcspInternalError)
		return OcspResult{}, err
	}
	f.result = result
	return result, nil
}

func ocspCertStatusLabel(statuses []ocspStatusEntry) string {
	label := "good"
	for _, s := range statuses {
		switch s.Status.State {
		case ocspRevoked:
			return "revoked"
		case ocspUnknown:
			label = "unknown"
		case ocspGood:
		}
	}
	return label
}

// ocspStatuses looks each serial up in its stored (40 hex), raw and zero-stripped forms, keeping the
// earliest revocation when a serial matches more than one row.
func (s *Service) ocspStatuses(ctx context.Context, caID uuid.UUID, entries []ocspRequestEntry) ([]ocspStatusEntry, error) {
	seen := map[string]bool{}
	var serials []string
	for _, e := range entries {
		for _, serial := range []string{e.RawSerialNumber, e.SerialNumber, strings.Repeat("0", max(0, storedSerialHexLength-len(e.SerialNumber))) + e.SerialNumber} {
			if !seen[serial] {
				seen[serial] = true
				serials = append(serials, serial)
			}
		}
	}
	certs, err := s.deps.OcspCertificates.BySerialNumbers(ctx, caID, serials)
	if err != nil {
		return nil, err
	}
	bySerial := map[string]OcspCertificate{}
	for _, c := range certs {
		serial := normalizeSerialNumber(c.SerialNumber)
		kept, ok := bySerial[serial]
		earlier := c.Revoked && (!kept.Revoked || (c.RevokedAt != nil && kept.RevokedAt != nil && c.RevokedAt.Before(*kept.RevokedAt)))
		if !ok || earlier {
			bySerial[serial] = c
		}
	}
	out := make([]ocspStatusEntry, len(entries))
	for i, e := range entries {
		out[i].Entry = e
		c, ok := bySerial[e.SerialNumber]
		switch {
		case !ok:
			out[i].Status = ocspCertStatus{State: ocspUnknown}
		case c.Revoked:
			at := time.Unix(0, 0).UTC()
			if c.RevokedAt != nil {
				at = *c.RevokedAt
			}
			out[i].Status = ocspCertStatus{State: ocspRevoked, RevokedAt: at, Reason: c.RevocationReason}
		default:
			out[i].Status = ocspCertStatus{State: ocspGood}
		}
	}
	return out, nil
}
