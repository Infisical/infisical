package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"net/http"
	"time"

	"github.com/infisical/api/internal/domain/platform/ai/anthropic"
	"github.com/infisical/api/internal/domain/platform/ai/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	judgeTimeout            = 90 * time.Second
	messageTimeout          = 30 * time.Second
	structuredOutputTimeout = 60 * time.Second
	noAiModelMessage        = "Your organization has no AI model set up. An admin can choose one under Organization Settings > General."
	aiModelChangedMessage   = "Your organization's AI model changed. Start a new session to use AI."
)

type OrgAiAccess string

const (
	OrgAiAccessAllowed  OrgAiAccess = "allowed"
	OrgAiAccessNoModel  OrgAiAccess = "no-model"
	OrgAiAccessNoAccess OrgAiAccess = "no-access"
)

// AI is what AI features call: the judge and structured answers on the organization's model.
type AI struct {
	logger *slog.Logger
	deps   *Deps
}

func NewAI(logger *slog.Logger, deps *Deps) *AI { return &AI{logger: logger, deps: deps} }

// OrgAiModel has no permission check. Nil when AI is off or its connection stopped working.
func (s *AI) OrgAiModel(ctx context.Context, orgID string) (*models.OrgAiConfig, error) {
	return findOrgAiModel(ctx, s.deps, orgID)
}

type JudgeInput struct {
	OrgID        string
	Instructions string
	Request      JudgeRequest
	Tools        []Tool
	// Deadline caps the judge's time budget when set.
	Deadline time.Time
}

// RunJudge never fails: a judge that cannot decide returns a result that does not approve.
func (s *AI) RunJudge(ctx context.Context, in JudgeInput) JudgeResult {
	configured, err := s.OrgAiModel(ctx, in.OrgID)
	if err == nil && configured == nil {
		return FailedJudgeResult("The organization has no AI model set up", "", nil)
	}
	var connection *AnthropicConnection
	if err == nil {
		connection, err = s.deps.Connections.Reveal(ctx, configured.ConnectionID)
		if err == nil && connection == nil {
			return FailedJudgeResult("The organization's AI connection is no longer available", "", nil)
		}
	}
	if err != nil {
		s.logger.ErrorContext(ctx, fmt.Sprintf("Failed to load the organization's AI model [orgId=%s]", in.OrgID), "error", err)
		return FailedJudgeResult("Couldn't load the organization's AI model", "", nil)
	}

	timeout := judgeTimeout
	if !in.Deadline.IsZero() {
		timeout = min(timeout, in.Deadline.Sub(s.deps.Now()))
	}
	call, cancel := s.modelCall(ctx, modelCallOptions{
		connection: connection, timeout: timeout, messageTimeout: messageTimeout,
		timeoutMessage: fmt.Sprintf("The AI didn't decide within %d seconds", int(math.Round(timeout.Seconds()))),
		logMessage:     fmt.Sprintf("AI judge model call failed [orgId=%s] [connectionId=%s]", in.OrgID, connection.ID),
		toUserMessage:  func(message string) string { return message },
	})
	defer cancel()
	return runJudge(call, s.logger, configured.Model, in.Instructions, in.Request, in.Tools, JudgeLimits)
}

type StructuredOutputInput struct {
	System string
	Prompt string
	Tool   StructuredOutputTool
}

// GenerateStructuredOutput returns the model's answer to Tool, as the JSON Tool.Validate accepted. It
// fails with a user-readable error when the organization has no model or the model cannot answer.
func (s *AI) GenerateStructuredOutput(ctx context.Context, actor *auth.Identity, in StructuredOutputInput) (json.RawMessage, error) {
	orgID := actor.OrgID.String()
	configured, err := s.OrgAiModel(ctx, orgID)
	if err != nil {
		return nil, err
	}
	if configured == nil {
		return nil, errutil.BadRequest("%s", noAiModelMessage)
	}
	// The request spends the connection's key for this actor, so they need Connect on it.
	connection, err := s.deps.Connections.Connect(ctx, configured.ConnectionID, actor)
	if err != nil {
		return nil, err
	}
	return s.structuredOutput(ctx, orgID, connection, configured.Model, in, nil)
}

// OrgAiAccess says whether the actor may spend the organization model's connection, for a feature
// that checks once and calls GenerateStructuredOutputForOrg afterwards.
func (s *AI) OrgAiAccess(ctx context.Context, actor *auth.Identity) (OrgAiAccess, string, error) {
	configured, err := s.OrgAiModel(ctx, actor.OrgID.String())
	if err != nil {
		return "", "", err
	}
	if configured == nil {
		return OrgAiAccessNoModel, "", nil
	}
	if _, err := s.deps.Connections.Connect(ctx, configured.ConnectionID, actor); err != nil {
		var refused *errutil.Error
		if errors.As(err, &refused) && refused.Status == http.StatusForbidden {
			return OrgAiAccessNoAccess, configured.ConnectionID, nil
		}
		return "", "", err
	}
	return OrgAiAccessAllowed, configured.ConnectionID, nil
}

type StructuredOutputForOrgInput struct {
	OrgID string
	// ConnectionID is the connection OrgAiAccess checked for the caller.
	ConnectionID string
	StructuredOutputInput
	Lookups []LookupTool
}

// GenerateStructuredOutputForOrg has no permission check and refuses when the organization's
// connection is no longer ConnectionID. Cancelling ctx stops the call.
func (s *AI) GenerateStructuredOutputForOrg(ctx context.Context, in StructuredOutputForOrgInput) (json.RawMessage, error) {
	configured, err := s.OrgAiModel(ctx, in.OrgID)
	if err != nil {
		return nil, err
	}
	if configured == nil {
		return nil, errutil.BadRequest("%s", noAiModelMessage)
	}
	if configured.ConnectionID != in.ConnectionID {
		return nil, errutil.BadRequest("%s", aiModelChangedMessage)
	}
	connection, err := s.deps.Connections.Reveal(ctx, configured.ConnectionID)
	if err != nil {
		return nil, err
	}
	if connection == nil {
		return nil, errutil.BadRequest("%s", noAiModelMessage)
	}
	return s.structuredOutput(ctx, in.OrgID, connection, configured.Model, in.StructuredOutputInput, in.Lookups)
}

func (s *AI) structuredOutput(
	ctx context.Context, orgID string, connection *AnthropicConnection, model string, in StructuredOutputInput, lookups []LookupTool,
) (json.RawMessage, error) {
	call, cancel := s.modelCall(ctx, modelCallOptions{
		connection: connection, timeout: structuredOutputTimeout, messageTimeout: structuredOutputTimeout,
		timeoutMessage: fmt.Sprintf("The AI model didn't answer within %d seconds. Try again.", int(structuredOutputTimeout.Seconds())),
		logMessage:     fmt.Sprintf("AI structured output call failed [orgId=%s] [connectionId=%s]", orgID, connection.ID),
		toUserMessage:  func(message string) string { return "The AI model request failed: " + message },
	})
	defer cancel()
	data, failure := runStructuredOutput(call, model, in, lookups, StructuredOutputLimits)
	if failure != "" {
		return nil, errutil.BadRequest("%s", failure)
	}
	return data, nil
}

// modelCall is one budgeted conversation with the model.
type modelCall struct {
	ctx           context.Context
	sendMessage   func(body *anthropic.MessageRequest) (*anthropic.MessageResponse, error)
	describeError func(err error) string
}

type modelCallOptions struct {
	connection     *AnthropicConnection
	timeout        time.Duration
	messageTimeout time.Duration
	timeoutMessage string
	logMessage     string
	toUserMessage  func(message string) string
}

// modelCall stops after opts.timeout. Failed calls are logged; the user sees timeoutMessage when
// the budget ran out, a stop notice when the caller cancelled, else the client's error.
func (s *AI) modelCall(caller context.Context, opts modelCallOptions) (modelCall, context.CancelFunc) {
	ctx, cancel := context.WithTimeout(caller, max(opts.timeout, 0))
	return modelCall{
		ctx: ctx,
		sendMessage: func(body *anthropic.MessageRequest) (*anthropic.MessageResponse, error) {
			return s.deps.ModelClient.CreateMessage(ctx, opts.connection, body, opts.messageTimeout)
		},
		describeError: func(err error) string {
			if caller.Err() != nil {
				return "The request to the AI model was stopped."
			}
			if ctx.Err() != nil {
				return opts.timeoutMessage
			}
			described := s.deps.ModelClient.DescribeError(err)
			s.logger.WarnContext(ctx, opts.logMessage, "message", described.Message, "code", described.Code, "status", described.Status)
			return opts.toUserMessage(described.Message)
		},
	}, cancel
}

func toolUseBlocks(response *anthropic.MessageResponse) []anthropic.ContentBlock {
	var uses []anthropic.ContentBlock
	for _, block := range response.Content {
		if block.Type == "tool_use" {
			uses = append(uses, block)
		}
	}
	return uses
}

func toolResult(toolUseID, content string, isError bool) anthropic.ContentBlock {
	block := anthropic.ContentBlock{Type: "tool_result", ToolUseID: toolUseID, Content: content}
	if isError {
		block.IsError = &isError
	}
	return block
}
