package handler

import (
	"context"
	"net/http"
	"slices"
	"strings"
	"time"

	kmsmodels "github.com/infisical/api/internal/domain/platform/kmscore/models"
	kmsservice "github.com/infisical/api/internal/domain/platform/kmscore/service"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type RootKeys interface {
	ListEncryptionStrategies(ctx context.Context) ([]kmsservice.EncryptionStrategyOption, error)
	UpdateEncryptionStrategy(ctx context.Context, strategy kmsmodels.RootKeyEncryptionStrategy) error
	Status(ctx context.Context) (*kmsmodels.RootKeyStatus, error)
	ListRotations(ctx context.Context, offset, limit int) ([]*kmsmodels.KekHistoryEntry, int, error)
	StageRotation(ctx context.Context, replaceStaged bool, name *string) (*kmsservice.StagedRotation, error)
	RenameKey(ctx context.Context, label string, name *string) (*string, error)
	DiscardStagedKey(ctx context.Context, label string) error
	RemoveExpiringKey(ctx context.Context, label string, force bool) error
}

type InstancePlan interface {
	InstanceEntitlements() *licensemodels.InstanceEntitlements
}

type EncryptionHandler struct {
	rootKeys RootKeys
	license  InstancePlan
}

func NewEncryption(rootKeys RootKeys, license InstancePlan) *EncryptionHandler {
	return &EncryptionHandler{rootKeys: rootKeys, license: license}
}

type encryptionStrategy struct {
	Strategy kmsmodels.RootKeyEncryptionStrategy `json:"strategy"`
	Enabled  bool                                `json:"enabled"`
}

type encryptionStrategiesRes struct {
	Strategies []encryptionStrategy `json:"strategies"`
}

type updateEncryptionStrategyReq struct {
	Body struct {
		Strategy kmsmodels.RootKeyEncryptionStrategy `json:"strategy" validate:"required,oneof=SOFTWARE HSM" enum:"SOFTWARE,HSM"`
	}
}

type rootKeyActive struct {
	Label       *string   `json:"label"`
	Name        *string   `json:"name"`
	ActivatedAt time.Time `json:"activatedAt"`
}

type rootKeyStaged struct {
	Label     *string   `json:"label"`
	Name      *string   `json:"name"`
	CreatedAt time.Time `json:"createdAt"`
}

type rootKeyExpiring struct {
	Label          *string    `json:"label"`
	Name           *string    `json:"name"`
	SupersededAt   time.Time  `json:"supersededAt"`
	LastResolvedAt *time.Time `json:"lastResolvedAt"`
	ExpiresAt      time.Time  `json:"expiresAt"`
}

type rootKeyStatus struct {
	EncryptionStrategy *kmsmodels.RootKeyEncryptionStrategy `json:"encryptionStrategy"`
	Active             rootKeyActive                        `json:"active"`
	Staged             *rootKeyStaged                       `json:"staged"`
	Expiring           *rootKeyExpiring                     `json:"expiring"`
}

type rootKeyRes struct {
	RootKey rootKeyStatus `json:"rootKey"`
}

type listRotationsReq struct {
	Offset int `query:"offset" default:"0" validate:"min=0"`
	Limit  int `query:"limit" default:"20" validate:"min=1,max=100"`
}

type rotationEntry struct {
	Label        string     `json:"label"`
	Name         *string    `json:"name"`
	ActivatedAt  time.Time  `json:"activatedAt"`
	SupersededAt *time.Time `json:"supersededAt"`
	RetiredAt    *time.Time `json:"retiredAt"`
}

type listRotationsRes struct {
	Rotations  []rotationEntry `json:"rotations"`
	TotalCount int             `json:"totalCount"`
}

type createRotationReq struct {
	Body struct {
		ReplaceStaged bool    `json:"replaceStaged"`
		Name          *string `json:"name"`
	}
}

type removedExpiringKey struct {
	Label          *string    `json:"label"`
	Name           *string    `json:"name"`
	LastResolvedAt *time.Time `json:"lastResolvedAt"`
}

type createdRotation struct {
	Label              string              `json:"label"`
	Name               *string             `json:"name"`
	Key                string              `json:"key"`
	RemovesExpiringKey *removedExpiringKey `json:"removesExpiringKey,omitempty"`
}

type createRotationRes struct {
	Rotation createdRotation `json:"rotation"`
}

type renameRotationReq struct {
	Label string `path:"label"`
	Body  struct {
		Name nullableString `json:"name"`
	}
}

type renamedRotation struct {
	Label string  `json:"label"`
	Name  *string `json:"name"`
}

type renameRotationRes struct {
	Rotation renamedRotation `json:"rotation"`
}

type discardStagedReq struct {
	Body struct {
		Label string `json:"label"`
	}
}

type removeExpiringReq struct {
	Body struct {
		Label string `json:"label"`
		Force bool   `json:"force"`
	}
}

const rotationLabelMaxLength = 64

func validateLabel(label *string, path string) error {
	*label = strings.TrimSpace(*label)
	switch {
	case *label == "":
		return errutil.Invalid("String must contain at least 1 character(s)", path)
	case len([]rune(*label)) > rotationLabelMaxLength:
		return errutil.Invalid("String must contain at most 64 character(s)", path)
	}
	return nil
}

func validateRotationName(name *string, path string) error {
	if name == nil {
		return nil
	}
	*name = strings.TrimSpace(*name)
	if len([]rune(*name)) > rotationLabelMaxLength {
		return errutil.Invalid("String must contain at most 64 character(s)", path)
	}
	return nil
}

func (h *EncryptionHandler) Register(r *route.Router) {
	route.Register(r, route.Route[route.Empty, encryptionStrategiesRes]{
		Method: http.MethodGet, Path: "/encryption-strategies", OperationID: "getAdminEncryptionStrategies",
		RateLimit: route.ReadLimit, Auth: adminConsoleAuth, Handler: h.listStrategies,
	})
	route.Register(r, route.Route[updateEncryptionStrategyReq, route.Empty]{
		Method: http.MethodPatch, Path: "/encryption-strategies", OperationID: "updateAdminEncryptionStrategy",
		RateLimit: route.WriteLimit, Auth: adminConsoleAuth, Handler: h.updateStrategy,
	})
	route.Register(r, route.Route[route.Empty, rootKeyRes]{
		Method: http.MethodGet, Path: "/encryption/root-key", OperationID: "getAdminEncryptionRootKey",
		RateLimit: route.ReadLimit, Auth: adminConsoleAuth, Handler: h.rootKey,
	})
	route.Register(r, route.Route[listRotationsReq, listRotationsRes]{
		Method: http.MethodGet, Path: "/encryption/root-key/rotations", OperationID: "listAdminEncryptionKeyRotations",
		RateLimit: route.ReadLimit, Auth: adminConsoleAuth, Handler: h.listRotations,
	})
	route.Register(r, route.Route[createRotationReq, createRotationRes]{
		Method: http.MethodPost, Path: "/encryption/root-key/rotations", OperationID: "createAdminEncryptionKeyRotation",
		RateLimit: route.WriteLimit, Auth: adminConsoleAuth, Status: http.StatusCreated,
		Validate: func(_ context.Context, req *createRotationReq) error {
			return validateRotationName(req.Body.Name, "name")
		},
		Handler: h.createRotation,
	})
	route.Register(r, route.Route[renameRotationReq, renameRotationRes]{
		Method: http.MethodPatch, Path: "/encryption/root-key/rotations/{label}", OperationID: "updateAdminEncryptionKeyRotation",
		RateLimit: route.WriteLimit, Auth: adminConsoleAuth,
		Validate: func(_ context.Context, req *renameRotationReq) error {
			if err := validateLabel(&req.Label, "label"); err != nil {
				return err
			}
			if !req.Body.Name.Set {
				return &errutil.ValidationError{Issues: []errutil.Issue{errutil.Required("string", "name")}}
			}
			return validateRotationName(req.Body.Name.Value, "name")
		},
		Handler: h.renameRotation,
	})
	route.Register(r, route.Route[discardStagedReq, route.Empty]{
		Method: http.MethodDelete, Path: "/encryption/root-key/staged", OperationID: "deleteAdminStagedEncryptionKey",
		RateLimit: route.WriteLimit, Auth: adminConsoleAuth, Status: http.StatusNoContent,
		Validate: func(_ context.Context, req *discardStagedReq) error { return validateLabel(&req.Body.Label, "label") },
		Handler:  h.discardStaged,
	})
	route.Register(r, route.Route[removeExpiringReq, route.Empty]{
		Method: http.MethodDelete, Path: "/encryption/root-key/expiring", OperationID: "deleteAdminExpiringEncryptionKey",
		RateLimit: route.WriteLimit, Auth: adminConsoleAuth, Status: http.StatusNoContent,
		Validate: func(_ context.Context, req *removeExpiringReq) error { return validateLabel(&req.Body.Label, "label") },
		Handler:  h.removeExpiring,
	})
}

func (h *EncryptionHandler) listStrategies(ctx context.Context, _ *route.Empty) (*encryptionStrategiesRes, error) {
	if err := requireServerAdmin(ctx); err != nil {
		return nil, err
	}
	options, err := h.rootKeys.ListEncryptionStrategies(ctx)
	if err != nil {
		return nil, err
	}
	strategies := make([]encryptionStrategy, len(options))
	for i, option := range options {
		strategies[i] = encryptionStrategy{Strategy: option.Strategy, Enabled: option.Enabled}
	}
	return &encryptionStrategiesRes{Strategies: strategies}, nil
}

func (h *EncryptionHandler) updateStrategy(ctx context.Context, req *updateEncryptionStrategyReq) (*route.Empty, error) {
	if err := requireServerAdmin(ctx); err != nil {
		return nil, err
	}
	if !h.license.InstanceEntitlements().Plan().Has(licensemodels.FeatureHsm) {
		return nil, errutil.BadRequest("Failed to update encryption strategy due to plan restriction. Upgrade to Infisical's Enterprise plan.")
	}
	options, err := h.rootKeys.ListEncryptionStrategies(ctx)
	if err != nil {
		return nil, err
	}
	i := slices.IndexFunc(options, func(o kmsservice.EncryptionStrategyOption) bool { return o.Strategy == req.Body.Strategy })
	if i < 0 {
		return nil, errutil.BadRequest("Invalid encryption strategy")
	}
	if options[i].Enabled {
		return nil, errutil.BadRequest("The selected encryption strategy is already enabled")
	}
	return &route.Empty{}, h.rootKeys.UpdateEncryptionStrategy(ctx, req.Body.Strategy)
}

func (h *EncryptionHandler) rootKey(ctx context.Context, _ *route.Empty) (*rootKeyRes, error) {
	if err := requireServerAdmin(ctx); err != nil {
		return nil, err
	}
	status, err := h.rootKeys.Status(ctx)
	if err != nil {
		return nil, err
	}
	res := &rootKeyRes{RootKey: rootKeyStatus{
		EncryptionStrategy: status.EncryptionStrategy,
		Active:             rootKeyActive{Label: status.Active.Label, Name: status.Active.Name, ActivatedAt: status.Active.ActivatedAt},
	}}
	if staged := status.Staged; staged != nil {
		res.RootKey.Staged = &rootKeyStaged{Label: staged.Label, Name: staged.Name, CreatedAt: staged.CreatedAt}
	}
	if expiring := status.Expiring; expiring != nil {
		res.RootKey.Expiring = &rootKeyExpiring{
			Label: expiring.Label, Name: expiring.Name, SupersededAt: expiring.SupersededAt,
			LastResolvedAt: expiring.LastResolvedAt, ExpiresAt: expiring.ExpiresAt,
		}
	}
	return res, nil
}

func (h *EncryptionHandler) listRotations(ctx context.Context, req *listRotationsReq) (*listRotationsRes, error) {
	if err := requireServerAdmin(ctx); err != nil {
		return nil, err
	}
	entries, total, err := h.rootKeys.ListRotations(ctx, req.Offset, req.Limit)
	if err != nil {
		return nil, err
	}
	rotations := make([]rotationEntry, len(entries))
	for i, e := range entries {
		rotations[i] = rotationEntry{Label: e.KekLabel, Name: e.KekName, ActivatedAt: e.ActivatedAt, SupersededAt: e.SupersededAt, RetiredAt: e.RetiredAt}
	}
	return &listRotationsRes{Rotations: rotations, TotalCount: total}, nil
}

func (h *EncryptionHandler) createRotation(ctx context.Context, req *createRotationReq) (*createRotationRes, error) {
	if err := requireServerAdmin(ctx); err != nil {
		return nil, err
	}
	staged, err := h.rootKeys.StageRotation(ctx, req.Body.ReplaceStaged, req.Body.Name)
	if err != nil {
		return nil, err
	}
	// The key appears in this response and nowhere else, so nothing along the way may cache it.
	route.ResponseWriter(ctx).Header().Set("Cache-Control", "no-store")
	rotation := createdRotation{Label: staged.Label, Name: staged.Name, Key: staged.Key}
	if removed := staged.RemovesExpiringKey; removed != nil {
		rotation.RemovesExpiringKey = &removedExpiringKey{Label: removed.KekLabel, Name: removed.KekName, LastResolvedAt: removed.LastResolvedAt}
	}
	return &createRotationRes{Rotation: rotation}, nil
}

func (h *EncryptionHandler) renameRotation(ctx context.Context, req *renameRotationReq) (*renameRotationRes, error) {
	if err := requireServerAdmin(ctx); err != nil {
		return nil, err
	}
	name, err := h.rootKeys.RenameKey(ctx, req.Label, req.Body.Name.Value)
	if err != nil {
		return nil, err
	}
	return &renameRotationRes{Rotation: renamedRotation{Label: req.Label, Name: name}}, nil
}

func (h *EncryptionHandler) discardStaged(ctx context.Context, req *discardStagedReq) (*route.Empty, error) {
	if err := requireServerAdmin(ctx); err != nil {
		return nil, err
	}
	return &route.Empty{}, h.rootKeys.DiscardStagedKey(ctx, req.Body.Label)
}

func (h *EncryptionHandler) removeExpiring(ctx context.Context, req *removeExpiringReq) (*route.Empty, error) {
	if err := requireServerAdmin(ctx); err != nil {
		return nil, err
	}
	return &route.Empty{}, h.rootKeys.RemoveExpiringKey(ctx, req.Body.Label, req.Body.Force)
}
