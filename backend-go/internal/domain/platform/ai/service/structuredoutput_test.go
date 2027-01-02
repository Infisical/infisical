package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"github.com/infisical/api/internal/domain/platform/ai/anthropic"
	"github.com/infisical/api/internal/domain/platform/ai/service"
)

const unusable = "The AI model didn't return a usable answer. Rephrase the question and try again."

func generate(w *world, lookups ...service.LookupTool) (json.RawMessage, error) {
	return w.ai().GenerateStructuredOutputForOrg(context.Background(), service.StructuredOutputForOrgInput{
		OrgID: orgID.String(), ConnectionID: connectionID, StructuredOutputInput: structuredInput(), Lookups: lookups,
	})
}

func folderLookup(runs *int) service.LookupTool {
	return service.LookupTool{
		Name: "list_folders", Description: "List folders", Schema: map[string]any{"type": "object"},
		Validate: func(json.RawMessage) []string { return nil },
		Run: func(context.Context, json.RawMessage) (string, error) {
			*runs++
			if *runs == 2 {
				return "", errors.New("folder service down")
			}
			return `["/app","/db"]`, nil
		},
	}
}

func TestStructuredOutputRounds(t *testing.T) {
	valid := toolUse("a1", answerToolName, `{"value":"ok"}`)

	t.Run("returns the first valid answer", func(t *testing.T) {
		w := newWorld()
		w.client.Replies = []*anthropic.MessageResponse{reply(valid, toolUse("a2", answerToolName, `{"value":"second"}`))}
		answer, err := generate(w)
		if err != nil || string(answer) != `{"value":"ok"}` || len(w.client.Requests) != 1 {
			t.Fatalf("answer = %s, err = %v", answer, err)
		}
	})

	t.Run("nudges a reply without the tool call", func(t *testing.T) {
		w := newWorld()
		w.client.Replies = []*anthropic.MessageResponse{reply(text("env=prod")), reply(valid)}
		if _, err := generate(w); err != nil {
			t.Fatal(err)
		}
		if nudge := w.client.Requests[1].Messages[2]; nudge.Content != "Answer by calling answer." {
			t.Fatalf("nudge = %+v", nudge)
		}
	})

	t.Run("sends validation errors back and answers every tool call", func(t *testing.T) {
		w := newWorld()
		w.client.Replies = []*anthropic.MessageResponse{
			reply(toolUse("a1", answerToolName, `{}`), toolUse("x1", "search_web", `{}`)),
			reply(valid),
		}
		if _, err := generate(w); err != nil {
			t.Fatal(err)
		}
		sent := results(t, w.client.Requests[1])
		if len(sent) != 2 || !*sent[0].IsError || !*sent[1].IsError ||
			sent[0].Content != "Invalid answer: value: Required. Call answer again with a corrected answer." ||
			sent[1].Content != "There is no tool named 'search_web'. Answer by calling answer." {
			t.Fatalf("results = %+v", sent)
		}
	})

	t.Run("gives up after the round limit", func(t *testing.T) {
		w := newWorld()
		for range 3 {
			w.client.Replies = append(w.client.Replies, reply(toolUse("a1", answerToolName, `{}`)))
		}
		_, err := generate(w)
		wantError(t, err, 400, unusable)
		if len(w.client.Requests) != 3 {
			t.Fatalf("requests = %d", len(w.client.Requests))
		}
	})

	t.Run("rejects a refusal, a cut-off answer and an empty reply", func(t *testing.T) {
		cases := map[string]string{
			"refusal":    "The AI model declined to answer. Rephrase the question and try again.",
			"max_tokens": "The AI model's answer was cut off. Ask a shorter question and try again.",
			"end_turn":   unusable,
		}
		for stopReason, message := range cases {
			w := newWorld()
			w.client.Replies = []*anthropic.MessageResponse{{StopReason: stopReason}}
			if stopReason == "max_tokens" {
				w.client.Replies[0].Content = []anthropic.ContentBlock{valid}
			}
			_, err := generate(w)
			wantError(t, err, 400, message)
		}
	})
}

func TestStructuredOutputLookups(t *testing.T) {
	valid := toolUse("a1", answerToolName, `{"value":"ok"}`)
	lookup := func(id string) anthropic.ContentBlock { return toolUse(id, "list_folders", `{}`) }

	t.Run("runs lookups, returns their results, then takes the answer", func(t *testing.T) {
		w, runs := newWorld(), 0
		w.client.Replies = []*anthropic.MessageResponse{reply(lookup("l1")), reply(lookup("l2")), reply(valid)}
		answer, err := generate(w, folderLookup(&runs))
		if err != nil || string(answer) != `{"value":"ok"}` || runs != 2 {
			t.Fatalf("answer = %s, err = %v, runs = %d", answer, err, runs)
		}
		first, second := results(t, w.client.Requests[1]), results(t, w.client.Requests[2])
		if first[0].Content != `["/app","/db"]` || *first[0].IsError {
			t.Fatalf("lookup result = %+v", first[0])
		}
		if second[0].Content != "The lookup failed: folder service down" || !*second[0].IsError {
			t.Fatalf("failed lookup = %+v", second[0])
		}
		if len(w.client.Requests[0].Tools) != 2 {
			t.Fatal("the lookup should be offered to the model")
		}
	})

	t.Run("runs a lookup asked for alongside an answer before taking an answer", func(t *testing.T) {
		w, runs := newWorld(), 0
		w.client.Replies = []*anthropic.MessageResponse{reply(lookup("l1"), valid), reply(toolUse("a2", answerToolName, `{"value":"final"}`))}
		answer, err := generate(w, folderLookup(&runs))
		if err != nil || string(answer) != `{"value":"final"}` || runs != 1 {
			t.Fatalf("answer = %s, err = %v", answer, err)
		}
		sent := results(t, w.client.Requests[1])
		if sent[1].Content != "Answer set aside until the lookup results above are read. Call answer again." || *sent[1].IsError {
			t.Fatalf("set aside = %+v", sent[1])
		}
	})

	t.Run("stops running lookups past the limit and asks for the answer", func(t *testing.T) {
		w, runs := newWorld(), 0
		w.client.Replies = []*anthropic.MessageResponse{
			reply(lookup("l1"), lookup("l2"), lookup("l3"), lookup("l4")),
			reply(lookup("l5"), valid),
		}
		answer, err := generate(w, folderLookup(&runs))
		if err != nil || string(answer) != `{"value":"ok"}` || runs != 3 {
			t.Fatalf("answer = %s, err = %v, runs = %d", answer, err, runs)
		}
		sent := results(t, w.client.Requests[1])
		if sent[3].Content != "Lookup limit reached. Answer now by calling answer." || !*sent[3].IsError {
			t.Fatalf("over limit = %+v", sent[3])
		}
	})
}
