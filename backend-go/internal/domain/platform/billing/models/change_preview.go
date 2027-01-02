package models

import "github.com/infisical/api/internal/platform/errutil"

// CommitmentChange sets the committed quantity of one dimension.
type CommitmentChange struct {
	DimensionKey string
	Quantity     int
}

// PlanUpgrade moves a held product to another plan.
type PlanUpgrade struct {
	ProductID string
	Plan      string
}

// ChangePreview is a subscription change to price before it is made. Empty fields are not part
// of the change.
type ChangePreview struct {
	AddProductID      string
	RemoveProductID   string
	CommitmentChanges []CommitmentChange
	Upgrade           *PlanUpgrade
}

// NewChangePreview validates what the buyer asked to price.
func NewChangePreview(addProductID, removeProductID string, commitmentChanges []CommitmentChange, upgradeProductID, upgradePlan string) (ChangePreview, error) {
	if addProductID == "" && removeProductID == "" && upgradeProductID == "" && len(commitmentChanges) == 0 {
		return ChangePreview{}, errutil.BadRequest("Provide a product to add, remove or upgrade, or a commitment change")
	}
	if upgradeProductID != "" && upgradePlan == "" {
		return ChangePreview{}, errutil.BadRequest("Provide the plan to upgrade to")
	}
	// A plan change already is a remove plus an add, so pairing it with either double-counts.
	if upgradeProductID != "" && (addProductID == upgradeProductID || removeProductID == upgradeProductID) {
		return ChangePreview{}, errutil.BadRequest("A plan change cannot be combined with adding or removing the same product")
	}
	preview := ChangePreview{AddProductID: addProductID, RemoveProductID: removeProductID, CommitmentChanges: commitmentChanges}
	if upgradeProductID != "" {
		preview.Upgrade = &PlanUpgrade{ProductID: upgradeProductID, Plan: upgradePlan}
	}
	return preview, nil
}
