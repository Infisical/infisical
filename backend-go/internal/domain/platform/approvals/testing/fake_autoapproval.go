package approvalstest

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
)

type fakeAutoApproval struct{ f *Fake }

func cloneAutoApprovalConfig(in *models.AutoApprovalConfig) *models.AutoApprovalConfig {
	out := &models.AutoApprovalConfig{Inputs: append([]models.AutoApprovalInput{}, in.Inputs...), Rules: make([]models.AutoApprovalRule, len(in.Rules))}
	for i, rule := range in.Rules {
		rule.Conditions = append([]models.AutoApprovalCondition{}, rule.Conditions...)
		for j := range rule.Conditions {
			rule.Conditions[j].Values = append([]string{}, rule.Conditions[j].Values...)
			rule.Conditions[j].ContextConnectionIDs = append([]string{}, rule.Conditions[j].ContextConnectionIDs...)
		}
		out.Rules[i] = rule
	}
	return out
}

func (s fakeAutoApproval) FindByPolicyIDs(_ context.Context, policyIDs []string) (map[string]*models.AutoApprovalConfig, error) {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	out := map[string]*models.AutoApprovalConfig{}
	for _, id := range policyIDs {
		if config, ok := s.f.autoApproval[id]; ok && !config.IsEmpty() {
			out[id] = cloneAutoApprovalConfig(config)
		}
	}
	return out, nil
}

func (s fakeAutoApproval) Replace(_ context.Context, policyID string, config *models.AutoApprovalConfig) error {
	s.f.mu.Lock()
	defer s.f.mu.Unlock()
	stored := cloneAutoApprovalConfig(config)
	for i := range stored.Inputs {
		stored.Inputs[i].ID = uuid.NewString()
	}
	for i := range stored.Rules {
		if stored.Rules[i].ID == "" {
			stored.Rules[i].ID = uuid.NewString()
		}
		for j := range stored.Rules[i].Conditions {
			if stored.Rules[i].Conditions[j].ID == "" {
				stored.Rules[i].Conditions[j].ID = uuid.NewString()
			}
		}
	}
	s.f.autoApproval[policyID] = stored
	return nil
}
