package store

import (
	"context"
	"encoding/json"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/approvals/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// AutoApprovalStore persists a policy's request form fields and auto-approval rules.
type AutoApprovalStore interface {
	// FindByPolicyIDs returns only the policies that store inputs or rules.
	FindByPolicyIDs(ctx context.Context, policyIDs []string) (map[string]*models.AutoApprovalConfig, error)
	// Replace swaps the policy's inputs and rules for the given ones.
	Replace(ctx context.Context, policyID string, config *models.AutoApprovalConfig) error
}

type autoApprovalStore struct{ conn pgtx.Conn }

// NewAutoApprovalStore returns the AutoApprovalStore backed by the approval_policy_auto_approval_* tables.
func NewAutoApprovalStore(conn pgtx.Conn) AutoApprovalStore { return &autoApprovalStore{conn: conn} }

func autoApprovalErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query approval policy auto-approval rules").WithErrf("approvals.%s: %w", op, err)
}

func (s *autoApprovalStore) FindByPolicyIDs(ctx context.Context, policyIDs []string) (map[string]*models.AutoApprovalConfig, error) {
	out := map[string]*models.AutoApprovalConfig{}
	if len(policyIDs) == 0 {
		return out, nil
	}
	q := s.conn.Reader(pgtx.Replica)
	entry := func(policyID string) *models.AutoApprovalConfig {
		if out[policyID] == nil {
			out[policyID] = &models.AutoApprovalConfig{Inputs: []models.AutoApprovalInput{}, Rules: []models.AutoApprovalRule{}}
		}
		return out[policyID]
	}

	rows, err := q.Query(ctx, `SELECT id::text, "policyId"::text, "connectionId"::text, subject
		FROM approval_policy_auto_approval_inputs WHERE "policyId" = ANY(@ids::uuid[]) ORDER BY position`, pgx.NamedArgs{"ids": policyIDs})
	if err != nil {
		return nil, autoApprovalErr("AutoApprovalStore.FindByPolicyIDs", err)
	}
	inputByID := map[string]models.AutoApprovalInput{}
	var policyID string
	var input models.AutoApprovalInput
	if _, err := pgx.ForEachRow(rows, []any{&input.ID, &policyID, &input.ConnectionID, &input.Subject}, func() error {
		inputByID[input.ID] = input
		entry(policyID).Inputs = append(entry(policyID).Inputs, input)
		return nil
	}); err != nil {
		return nil, autoApprovalErr("AutoApprovalStore.FindByPolicyIDs", err)
	}

	rows, err = q.Query(ctx, `
		SELECT r.id::text, r."policyId"::text, r.name, c.id::text, c."inputId"::text, c."connectionId"::text, c."constraint",
			c."values", c.prompt,
			COALESCE((SELECT array_agg(x."connectionId"::text ORDER BY x."createdAt", x."connectionId")
				FROM approval_policy_auto_approval_condition_contexts x WHERE x."conditionId" = c.id), '{}')
		FROM approval_policy_auto_approval_rules r
		LEFT JOIN approval_policy_auto_approval_conditions c ON c."ruleId" = r.id
		WHERE r."policyId" = ANY(@ids::uuid[])
		ORDER BY r."policyId", r.position, c.position`, pgx.NamedArgs{"ids": policyIDs})
	if err != nil {
		return nil, autoApprovalErr("AutoApprovalStore.FindByPolicyIDs", err)
	}
	var (
		ruleID, ruleName                               string
		conditionID, inputID, connectionID, constraint *string
		values                                         json.RawMessage
		prompt                                         *string
		contexts                                       []string
	)
	if _, err := pgx.ForEachRow(rows, []any{&ruleID, &policyID, &ruleName, &conditionID, &inputID, &connectionID, &constraint, &values, &prompt, &contexts}, func() error {
		cfg := entry(policyID)
		if n := len(cfg.Rules); n == 0 || cfg.Rules[n-1].ID != ruleID {
			cfg.Rules = append(cfg.Rules, models.AutoApprovalRule{ID: ruleID, Name: ruleName, Conditions: []models.AutoApprovalCondition{}})
		}
		if conditionID == nil {
			return nil
		}
		condition := models.AutoApprovalCondition{
			ID: *conditionID, InputID: inputID, ConnectionID: connectionID, Constraint: *constraint, Prompt: prompt,
			Values: []string{}, ContextConnectionIDs: append([]string{}, contexts...),
		}
		var raw []any
		if json.Unmarshal(values, &raw) == nil {
			for _, v := range raw {
				if s, ok := v.(string); ok {
					condition.Values = append(condition.Values, s)
				}
			}
		}
		input, linked := models.AutoApprovalInput{}, false
		if inputID != nil {
			input, linked = inputByID[*inputID]
		}
		switch {
		case linked:
			condition.Subject, condition.ConnectionID = input.Subject, &input.ConnectionID
		case prompt != nil:
			condition.Subject = models.AutoApprovalSubjectAI
		case connectionID == nil && *constraint == "passes":
			condition.Subject = models.AutoApprovalSubjectDevicePosture
		default:
			condition.Subject = models.AutoApprovalSubjectRequester
		}
		rules := cfg.Rules
		rules[len(rules)-1].Conditions = append(rules[len(rules)-1].Conditions, condition)
		return nil
	}); err != nil {
		return nil, autoApprovalErr("AutoApprovalStore.FindByPolicyIDs", err)
	}
	return out, nil
}

func (s *autoApprovalStore) Replace(ctx context.Context, policyID string, config *models.AutoApprovalConfig) error {
	w := s.conn.Writer()
	args := pgx.NamedArgs{"policyId": policyID}
	if _, err := w.Exec(ctx, `DELETE FROM approval_policy_auto_approval_rules WHERE "policyId" = @policyId::uuid`, args); err != nil {
		return autoApprovalErr("AutoApprovalStore.Replace", err)
	}
	if _, err := w.Exec(ctx, `DELETE FROM approval_policy_auto_approval_inputs WHERE "policyId" = @policyId::uuid`, args); err != nil {
		return autoApprovalErr("AutoApprovalStore.Replace", err)
	}
	inputIDByKey := map[string]string{}
	for position, input := range config.Inputs {
		var id string
		if err := w.QueryRow(ctx, `INSERT INTO approval_policy_auto_approval_inputs ("policyId", position, "connectionId", subject)
			VALUES (@policyId::uuid, @position, @connectionId::uuid, @subject) RETURNING id::text`,
			pgx.NamedArgs{"policyId": policyID, "position": position, "connectionId": input.ConnectionID, "subject": input.Subject}).Scan(&id); err != nil {
			return autoApprovalErr("AutoApprovalStore.Replace", err)
		}
		inputIDByKey[input.ConnectionID+":"+input.Subject] = id
	}
	for rulePosition := range config.Rules {
		rule := &config.Rules[rulePosition]
		if err := w.QueryRow(ctx, `INSERT INTO approval_policy_auto_approval_rules (id, "policyId", position, name)
			VALUES (@id::uuid, @policyId::uuid, @position, @name) RETURNING id::text`,
			pgx.NamedArgs{"id": rule.ID, "policyId": policyID, "position": rulePosition, "name": rule.Name}).Scan(&rule.ID); err != nil {
			return autoApprovalErr("AutoApprovalStore.Replace", err)
		}
		for position := range rule.Conditions {
			if err := insertAutoApprovalCondition(ctx, w, rule.ID, position, &rule.Conditions[position], inputIDByKey); err != nil {
				return err
			}
		}
	}
	return nil
}

func insertAutoApprovalCondition(ctx context.Context, w pg.Querier, ruleID string, position int, c *models.AutoApprovalCondition, inputIDByKey map[string]string) error {
	var inputID, connectionID *string
	if c.ConnectionID != nil {
		if id, ok := inputIDByKey[*c.ConnectionID+":"+c.Subject]; ok {
			inputID = &id
		} else {
			connectionID = c.ConnectionID
		}
	}
	values, err := json.Marshal(c.Values)
	if err != nil {
		return autoApprovalErr("AutoApprovalStore.Replace", err)
	}
	if err := w.QueryRow(ctx, `INSERT INTO approval_policy_auto_approval_conditions
			(id, "ruleId", position, "inputId", "connectionId", "constraint", "values", prompt)
		VALUES (@id::uuid, @ruleId::uuid, @position, @inputId::uuid, @connectionId::uuid, @constraint, @values::jsonb, @prompt)
		RETURNING id::text`,
		pgx.NamedArgs{"id": c.ID, "ruleId": ruleID, "position": position, "inputId": inputID, "connectionId": connectionID,
			"constraint": c.Constraint, "values": string(values), "prompt": c.Prompt}).Scan(&c.ID); err != nil {
		return autoApprovalErr("AutoApprovalStore.Replace", err)
	}
	for _, contextConnectionID := range c.ContextConnectionIDs {
		if _, err := w.Exec(ctx, `INSERT INTO approval_policy_auto_approval_condition_contexts ("conditionId", "connectionId")
			VALUES (@conditionId::uuid, @connectionId::uuid)`, pgx.NamedArgs{"conditionId": c.ID, "connectionId": contextConnectionID}); err != nil {
			return autoApprovalErr("AutoApprovalStore.Replace", err)
		}
	}
	return nil
}
