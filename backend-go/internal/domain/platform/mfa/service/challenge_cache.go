package service

import (
	"context"

	"github.com/infisical/api/internal/platform/keystore"
)

func (s *Service) claimTotpCode(ctx context.Context, userID, code string) (bool, error) {
	claimed, err := s.deps.Keys.SetItemWithExpiryNX(ctx, keystore.PrefixUsedTotpCode(userID, code), keystore.TTLUsedTotpCode, "1")
	if err != nil {
		return false, cacheErr("check the TOTP code", err)
	}
	return claimed, nil
}

// claimEmailCodeSlot allows one emailed code per user per cooldown.
func (s *Service) claimEmailCodeSlot(ctx context.Context, userID string) (bool, error) {
	claimed, err := s.deps.Keys.SetItemWithExpiryNX(ctx, keystore.PrefixMfaCodeResendCooldown(userID), keystore.TTLMfaCodeResendCooldown, "1")
	if err != nil {
		return false, cacheErr("send the MFA code", err)
	}
	return claimed, nil
}

func (s *Service) releaseEmailCodeSlot(ctx context.Context, userID string) {
	_, _ = s.deps.Keys.DeleteItem(ctx, keystore.PrefixMfaCodeResendCooldown(userID))
}
