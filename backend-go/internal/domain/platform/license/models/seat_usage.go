package models

import (
	"fmt"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

// SeatUsage counts the seats an org holds. IdentitiesUsed is members plus machine identities.
type SeatUsage struct {
	MembersUsed    int
	IdentitiesUsed int
}

// SeatUsageFromBillableActors applies the rule that every member also takes an identity seat.
func SeatUsageFromBillableActors(users, identities int) SeatUsage {
	return SeatUsage{MembersUsed: users, IdentitiesUsed: users + identities}
}

// AssertAvailable refuses when the plan has no seat left for one more member. Read usage before
// the transaction that adds the member, then call this inside it. via (the provisioning method)
// shows in the refusal.
func (u SeatUsage) AssertAvailable(plan *Plan, via string) error {
	if !plan.Exceeds(LimitIdentities, u.IdentitiesUsed, 1) {
		return nil
	}
	method := ""
	if via != "" {
		method = " via " + strings.ToUpper(via)
	}
	return errutil.BadRequest("%s",
		fmt.Sprintf("Failed to create new member%s due to member limit reached. Upgrade plan to add more members.", method))
}
