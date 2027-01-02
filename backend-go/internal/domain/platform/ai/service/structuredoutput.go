package service

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/infisical/api/internal/domain/platform/ai/anthropic"
)

// MaxTokens leaves room for thinking, which some models do before the tool call.
var StructuredOutputLimits = Limits{MaxRounds: 3, MaxLookups: 3, MaxTokens: 8192}

// StructuredOutputTool is the tool the model answers through. Validate returns one "path: message"
// per problem with an answer; an answer with none is returned to the caller.
type StructuredOutputTool struct {
	Name        string
	Description string
	Schema      map[string]any
	Validate    func(input json.RawMessage) []string
}

// LookupTool is a read-only lookup the model may call before it answers. Its result goes back to
// the model as is.
type LookupTool struct {
	Name        string
	Description string
	Schema      map[string]any
	Validate    func(input json.RawMessage) []string
	Run         func(ctx context.Context, input json.RawMessage) (string, error)
}

// runStructuredOutput returns the answer, or the message the user sees when there is none. The
// answer comes through a tool call because models with extended thinking reject a forced
// tool_choice: a reply without the call gets a nudge, an invalid call gets its problems back to fix.
func runStructuredOutput(call modelCall, model string, in StructuredOutputInput, lookups []LookupTool, limits Limits) (json.RawMessage, string) {
	tool := in.Tool
	modelTools := []anthropic.Tool{{Name: tool.Name, Description: tool.Description, InputSchema: tool.Schema}}
	lookupByName := make(map[string]*LookupTool, len(lookups))
	for i := range lookups {
		lookupByName[lookups[i].Name] = &lookups[i]
		modelTools = append(modelTools, anthropic.Tool{Name: lookups[i].Name, Description: lookups[i].Description, InputSchema: lookups[i].Schema})
	}
	messages := []anthropic.Message{{Role: "user", Content: in.Prompt}}
	maxRounds := limits.MaxRounds
	if len(lookups) > 0 {
		maxRounds += limits.MaxLookups
	}
	lookupsUsed := 0

	runLookup := func(use anthropic.ContentBlock, lookup *LookupTool) (string, bool) {
		if lookupsUsed >= limits.MaxLookups {
			return "Lookup limit reached. Answer now by calling " + tool.Name + ".", true
		}
		lookupsUsed++
		if issues := lookup.Validate(use.Input); len(issues) > 0 {
			return "Invalid input: " + strings.Join(issues, "; "), true
		}
		content, err := lookup.Run(call.ctx, use.Input)
		if err != nil {
			return "The lookup failed: " + err.Error(), true
		}
		return content, false
	}

	for round := range maxRounds {
		response, err := call.sendMessage(&anthropic.MessageRequest{
			Model: model, MaxTokens: limits.MaxTokens,
			// The system prompt and tools don't change between requests, so they're cached together.
			System:   []anthropic.SystemBlock{{Type: "text", Text: in.System, CacheControl: &anthropic.CacheControl{Type: "ephemeral"}}},
			Messages: messages, Tools: modelTools, ToolChoice: &anthropic.ToolChoice{Type: "auto"},
		})
		if err != nil {
			return nil, call.describeError(err)
		}
		switch response.StopReason {
		case "refusal":
			return nil, "The AI model declined to answer. Rephrase the question and try again."
		case "max_tokens":
			// A tool call cut off by max_tokens can still parse, missing the fields it never reached.
			return nil, "The AI model's answer was cut off. Ask a shorter question and try again."
		}

		uses := toolUseBlocks(response)
		// issues[i] is nil for a use that is not an answer, empty for a valid answer.
		issues := make([][]string, len(uses))
		var answer json.RawMessage
		asksLookup := false
		for i, use := range uses {
			if use.Name == tool.Name {
				issues[i] = append([]string{}, tool.Validate(use.Input)...)
				if len(issues[i]) == 0 && answer == nil {
					answer = use.Input
				}
			}
			if lookupByName[use.Name] != nil {
				asksLookup = true
			}
		}
		asksLookup = asksLookup && lookupsUsed < limits.MaxLookups && round < maxRounds-1
		if answer != nil && !asksLookup {
			return answer, ""
		}
		if len(response.Content) == 0 || call.ctx.Err() != nil {
			break
		}

		toolResults := make([]anthropic.ContentBlock, 0, len(uses))
		for i, use := range uses {
			var content string
			var isError bool
			switch lookup := lookupByName[use.Name]; {
			case lookup != nil:
				content, isError = runLookup(use, lookup)
			case issues[i] != nil && len(issues[i]) == 0:
				content = "Answer set aside until the lookup results above are read. Call " + tool.Name + " again."
			case issues[i] != nil:
				content, isError = "Invalid answer: "+strings.Join(issues[i], "; ")+". Call "+tool.Name+" again with a corrected answer.", true
			default:
				content, isError = "There is no tool named '"+use.Name+"'. Answer by calling "+tool.Name+".", true
			}
			toolResults = append(toolResults, anthropic.ContentBlock{Type: "tool_result", ToolUseID: use.ID, Content: content, IsError: &isError})
		}
		messages = append(messages, anthropic.Message{Role: "assistant", Content: response.Content})
		if len(toolResults) > 0 {
			messages = append(messages, anthropic.Message{Role: "user", Content: toolResults})
		} else {
			messages = append(messages, anthropic.Message{Role: "user", Content: "Answer by calling " + tool.Name + "."})
		}
	}
	return nil, "The AI model didn't return a usable answer. Rephrase the question and try again."
}
