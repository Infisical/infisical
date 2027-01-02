package handler

import (
	"context"
	"net/http"
	"strings"

	"github.com/infisical/api/internal/domain/pam/account/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
)

type sshCARes struct {
	PublicKey string `json:"publicKey"`
}

// sshCASetupScript is the plain-text bash script that makes a host trust the account's CA.
type sshCASetupScript struct{ body string }

func (s *sshCASetupScript) Respond(w http.ResponseWriter, _ *http.Request) error {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, err := w.Write([]byte(s.body))
	return err
}

func (h *Handler) getOrCreateSSHCA(ctx context.Context, req *idReq) (*service.SSHCA, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	ca, err := h.svc.GetOrCreateSSHCA(ctx, actor, req.AccountID)
	if err != nil {
		return nil, err
	}
	if ca.Created {
		h.audit.Record(ctx, actor, &audit.RecordInput{ProjectID: ca.ProjectID, Event: audit.Event{
			Type:     audit.EventTypePamAccountSshCaCreate,
			Metadata: audit.PamAccountSshCaCreateEventMetadata{AccountID: req.AccountID.String(), KeyAlgorithm: ca.KeyAlgorithm},
		}})
	}
	return ca, nil
}

func (h *Handler) sshCA(ctx context.Context, req *idReq) (*sshCARes, error) {
	ca, err := h.getOrCreateSSHCA(ctx, req)
	if err != nil {
		return nil, err
	}
	return &sshCARes{PublicKey: ca.PublicKey}, nil
}

func (h *Handler) sshCASetup(ctx context.Context, req *idReq) (*sshCASetupScript, error) {
	ca, err := h.getOrCreateSSHCA(ctx, req)
	if err != nil {
		return nil, err
	}
	// A trailing newline would make the script's echo/grep see a blank line and skip later keys.
	return &sshCASetupScript{body: strings.ReplaceAll(sshCASetupTemplate, "{{CA_PUBLIC_KEY}}", strings.TrimSpace(ca.PublicKey))}, nil
}
