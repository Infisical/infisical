// What an MCP client sends back or checks, which masking leaves as sent: a masked tool name, schema, URI, cursor or
// progress token makes the client reject a whole list or ask for something that doesn't exist. Ported field for field
// from the CLI's mcpBodyShape (mask.go), and matched on the message's shape, since a reply doesn't say which method it
// answers. A field left as sent keeps a JSON key rule's value too.
export type TMcpJsonShape = {
  // Fields written as sent.
  kept?: ReadonlySet<string>;
  // Fields whose value has a shape of its own.
  fields?: ReadonlyMap<string, TMcpJsonShape>;
  // The shape of each entry, when the value is an array.
  items?: TMcpJsonShape;
  // A JSON-RPC message, whose jsonrpc, id and method are written as sent when they hold what JSON-RPC allows there.
  envelope?: boolean;
};

// The fields a JSON-RPC client matches a reply by.
export const JSON_RPC_ENVELOPE_KEYS: ReadonlySet<string> = new Set(["jsonrpc", "id", "method"]);

const keep = (...names: string[]): ReadonlySet<string> => new Set(names);

// A content block, alone as in a prompt's message or in a list as in a tool result. A resource link's URI is one the
// client may read next.
const content: TMcpJsonShape = {
  kept: keep("type", "uri", "mimeType", "_meta"),
  fields: new Map([["resource", { kept: keep("uri", "mimeType", "_meta") }]])
};
content.items = content;

const result: TMcpJsonShape = {
  // The initialize result, and the paging and state fields a client sends back. The instructions are the server
  // author's, the same for every user.
  kept: keep(
    "protocolVersion",
    "capabilities",
    "serverInfo",
    "instructions",
    "nextCursor",
    "requestState",
    "isError",
    "_meta"
  ),
  fields: new Map<string, TMcpJsonShape>([
    ["tools", { items: { kept: keep("name", "inputSchema", "outputSchema", "_meta") } }],
    [
      "prompts",
      {
        items: {
          kept: keep("name", "_meta"),
          fields: new Map([["arguments", { items: { kept: keep("name", "required") } }]])
        }
      }
    ],
    ["resources", { items: { kept: keep("uri", "mimeType", "_meta") } }],
    ["resourceTemplates", { items: { kept: keep("uriTemplate", "mimeType", "_meta") } }],
    ["contents", { items: { kept: keep("uri", "mimeType", "_meta") } }],
    ["content", content],
    ["messages", { items: { kept: keep("role"), fields: new Map([["content", content]]) } }],
    ["completion", { kept: keep("total", "hasMore") }]
  ])
};

// A request or notification from the server, such as progress, a cancellation, or an elicitation's schema.
const params: TMcpJsonShape = {
  kept: keep(
    "progressToken",
    "progress",
    "total",
    "requestId",
    "requestedSchema",
    "cursor",
    "requestState",
    "uri",
    "level",
    "_meta"
  )
};

const messageFields = new Map<string, TMcpJsonShape>([
  ["result", result],
  ["params", params],
  ["error", { kept: keep("code") }]
]);

// The top-level value of an MCP reply: one message, or a batch of them.
export const MCP_BODY_SHAPE: TMcpJsonShape = {
  envelope: true,
  fields: messageFields,
  items: { envelope: true, fields: messageFields }
};
