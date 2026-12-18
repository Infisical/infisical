// Generates docs/cli/reference.mdx from docs/cli/reference-source/*.yaml.
// Run `make cli-reference` after editing the YAML; `--check` fails when the committed pages are stale.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

const docsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const sourceDir = path.join(docsDir, "cli", "reference-source");
const humanPagePath = path.join(docsDir, "cli", "reference.mdx");

const COMMAND_KEYS = ["id", "command", "heading", "usage", "body", "args", "flags", "inheritedFlags", "env", "examples"];
const ROW_KEYS = ["name", "short", "usage", "value", "type", "default", "required", "repeatable", "deprecated", "description"];
const EXAMPLE_KEYS = ["title", "code", "output"];
const ROW_LISTS = ["args", "flags", "inheritedFlags", "env"];

const errors = [];
const fail = (where, message) => errors.push(`${where}: ${message}`);

const readYaml = (file) => {
  const doc = YAML.parseDocument(fs.readFileSync(file, "utf8"), { prettyErrors: true });
  if (doc.errors.length) {
    for (const error of doc.errors) fail(path.relative(docsDir, file), error.message);
    return null;
  }
  return doc.toJS();
};

const checkKeys = (where, object, allowed) => {
  if (object === null || typeof object !== "object" || Array.isArray(object)) {
    fail(where, "must be a mapping");
    return false;
  }
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) fail(where, `unknown key \`${key}\` (allowed: ${allowed.join(", ")})`);
  }
  return true;
};

// The structural fields (command paths, flag names, types, defaults) are the part a cobra dump from
// the CLI could supply later; prose (descriptions, examples, body) stays in the YAML. Keep that split
// in mind when adding a field: everything is loaded here, so this is where a merge would go.
const loadSource = () => {
  const index = readYaml(path.join(sourceDir, "index.yaml"));
  if (!index) return null;
  checkKeys("cli/reference-source/index.yaml", index, ["title", "description", "groups", "movedAnchors"]);

  const onDisk = fs
    .readdirSync(sourceDir)
    .filter((file) => file.endsWith(".yaml") && file !== "index.yaml")
    .map((file) => file.slice(0, -".yaml".length));
  for (const group of onDisk) {
    if (!index.groups.includes(group)) fail(`cli/reference-source/${group}.yaml`, "not listed in `groups` in index.yaml");
  }

  const commands = [];
  for (const group of index.groups) {
    const file = path.join(sourceDir, `${group}.yaml`);
    if (!fs.existsSync(file)) {
      fail("cli/reference-source/index.yaml", `group \`${group}\` has no file cli/reference-source/${group}.yaml`);
      continue;
    }
    const data = readYaml(file);
    if (!data) continue;
    checkKeys(`cli/reference-source/${group}.yaml`, data, ["commands"]);
    for (const [i, command] of (data.commands || []).entries()) {
      const where = `cli/reference-source/${group}.yaml: commands[${i}]${command?.id ? ` (${command.id})` : ""}`;
      if (!checkKeys(where, command, COMMAND_KEYS)) continue;
      for (const key of ["id", "command"]) if (typeof command[key] !== "string") fail(where, `\`${key}\` is required`);
      if (command.heading === undefined && typeof command.command === "string") {
        if (command.command.split(" ")[0] !== group) {
          fail(where, `\`${command.command}\` belongs in cli/reference-source/${command.command.split(" ")[0]}.yaml`);
        }
        // In Markdown, a command's anchor comes from the slug of its heading, so it only matches
        // the human view's anchor when the id is the command with hyphens for spaces.
        const expectedId = command.command.replace(/ /g, "-");
        if (command.id !== expectedId) fail(where, `\`id\` must be \`${expectedId}\` to match its anchor in the Markdown version`);
      }
      for (const list of ROW_LISTS) {
        for (const [j, row] of (command[list] || []).entries()) {
          const rowWhere = `${where} ${list}[${j}]`;
          if (!checkKeys(rowWhere, row, ROW_KEYS)) continue;
          if (typeof row.name !== "string") fail(rowWhere, "`name` is required");
          if (typeof row.description !== "string") fail(rowWhere, "`description` is required");
        }
      }
      for (const [j, example] of (command.examples || []).entries()) {
        const exampleWhere = `${where} examples[${j}]`;
        if (!checkKeys(exampleWhere, example, EXAMPLE_KEYS)) continue;
        if (typeof example.title !== "string" || typeof example.code !== "string") {
          fail(exampleWhere, "`title` and `code` are required");
        }
      }
      commands.push(command);
    }
  }

  const seen = new Set();
  for (const command of commands) {
    if (seen.has(command.id)) fail(`command ${command.id}`, "duplicate id");
    seen.add(command.id);
  }
  return { index, commands };
};

const GENERATED_NOTICE =
  "{/* Generated from cli/reference-source/*.yaml by `make cli-reference`. Edit the YAML, not this file. */}";

const jsString = (value) => JSON.stringify(value);
const jsValue = (value) => (typeof value === "string" ? jsString(value) : String(value));
const jsObject = (object, keys) =>
  `{ ${keys
    .filter((key) => object[key] !== undefined)
    .map((key) => `${key}: ${jsValue(object[key])}`)
    .join(", ")} }`;
// Mintlify's validator reads `<command>` in a quoted attribute as an unclosed tag, so values with
// angle brackets are written as expressions too.
const attrString = (name, value) =>
  /["<>]/.test(value) ? `  ${name}={${jsString(value)}}` : `  ${name}="${value}"`;
const attrList = (name, items, keys) =>
  [`  ${name}={[`, ...items.map((item) => `    ${jsObject(item, keys)},`), "  ]}"].join("\n");

const renderHumanCommand = (command) => {
  const lines = ["<CLICommand", attrString("id", command.id), attrString("command", command.command)];
  if (command.heading !== undefined) lines.push(attrString("heading", command.heading));
  if (command.usage !== undefined) lines.push(attrString("usage", command.usage));
  for (const list of ROW_LISTS) {
    if (command[list]?.length) lines.push(attrList(list, command[list], ROW_KEYS));
  }
  if (command.examples?.length) lines.push(attrList("examples", command.examples, EXAMPLE_KEYS));
  lines.push(">", "");
  if (command.body) lines.push(command.body.trimEnd(), "");
  lines.push("</CLICommand>");
  return lines.join("\n");
};

const renderHumanPage = ({ index, commands }) => {
  const moved = Object.entries(index.movedAnchors || {})
    .map(([from, to]) => `${/^[a-zA-Z_$][\w$]*$/.test(from) ? from : jsString(from)}: ${jsString(to)}`)
    .join(", ");
  return [
    "---",
    'title: "CLI reference"',
    'description: "Every Infisical CLI command, with its flags and examples."',
    'mode: "frame"',
    "---",
    "",
    GENERATED_NOTICE,
    "",
    'import { CLIPage, CLICommand } from "/snippets/CLIPage.jsx";',
    "",
    // Mintlify's Markdown export (the .md route, llms-full.txt, the assistant) drops the props the
    // human view is built from, so agents get the same reference as plain Markdown. Browsers still
    // download it, which measured about 50 KB compressed: cheaper than a second page agents and
    // search have to find.
    '<Visibility for="agents">',
    "",
    renderAgentContent({ index, commands }),
    "",
    "</Visibility>",
    "",
    // Vale misreads the quotes inside JSX props and flags code as prose. Every piece of prose below
    // is also in the agents block above as plain Markdown, where Vale checks it.
    "{/* vale off */}",
    "",
    '<Visibility for="humans">',
    "",
    "<CLIPage",
    attrString("title", index.title),
    attrString("description", index.description),
    `  movedAnchors={{ ${moved} }}`,
    ">",
    "",
    commands.map(renderHumanCommand).join("\n\n"),
    "",
    "</CLIPage>",
    "",
    "</Visibility>",
    "",
  ].join("\n");
};

// The agents block is plain Markdown, so links into the reference become same-page anchors and the
// HTML the human view needs for its sticky layout becomes Markdown headings.
const agentBody = (body) =>
  body
    .replace(/\]\(\/cli\/reference#/g, "](#")
    .replace(/^<br \/>\n/gm, "")
    .replace(/^<h3 id="[^"]*">(.*)<\/h3>$/gm, "### $1");

const rowAnnotations = (row, kind) => {
  const notes = [];
  if (row.short) notes.push(`\`${row.short}\``);
  if (row.required) notes.push("required");
  else if (kind === "arg") notes.push("optional");
  if (row.default !== undefined) notes.push(`default \`${row.default}\``);
  if (row.repeatable) notes.push("repeatable");
  if (row.deprecated) notes.push("deprecated");
  return notes.length ? ` (${notes.join(", ")})` : "";
};

const renderRows = (title, rows, kind) => {
  if (!rows?.length) return [];
  return [
    `### ${title}`,
    "",
    ...rows.map((row) => {
      const label = kind === "flag" && row.value ? `${row.name} ${row.value}` : row.name;
      return `- \`${label}\`${rowAnnotations(row, kind)}: ${agentBody(row.description)}`;
    }),
    "",
  ];
};

const renderAgentCommand = (command) => {
  const lines = [command.heading ? `## ${command.heading}` : `## \`${command.command}\``, ""];
  if (!command.heading) {
    lines.push("```text", `infisical ${command.command}${command.usage ? ` ${command.usage}` : ""}`, "```", "");
  }
  if (command.body) lines.push(agentBody(command.body.trimEnd()), "");
  lines.push(...renderRows("Arguments", command.args, "arg"));
  lines.push(...renderRows("Flags", command.flags, "flag"));
  lines.push(...renderRows("Inherited flags", command.inheritedFlags, "flag"));
  lines.push(...renderRows("Environment variables", command.env, "env"));
  if (command.examples?.length) {
    lines.push("### Examples", "");
    for (const example of command.examples) {
      lines.push(example.title, "", "```bash", example.code, "```", "");
      if (example.output) lines.push("Output:", "", "```text", example.output, "```", "");
    }
  }
  return lines.join("\n");
};

const renderAgentContent = ({ index, commands }) =>
  [
    "This is the CLI reference in Markdown: every Infisical CLI command, with its arguments, flags, environment variables, and examples. Each command's heading has the anchor the CLI reference links use, the command without `infisical` and with hyphens for spaces, such as `#secrets-manager-run` for `infisical secrets-manager run`.",
    "",
    "Links can also point to a command's argument, flag, or environment variable, such as `#secrets-manager-run--flag-path`. The part before `--` is the command's heading, and the item is listed under it: `#secrets-manager-run--flag-path` is the `--path` flag under `#secrets-manager-run`.",
    "",
    "Some commands moved, so a link can use an anchor that no longer exists. To find where an old anchor points now:",
    "",
    "1. If the command's heading exists, use the anchor as it is",
    "2. Otherwise, find the longest old anchor in the list of moved anchors that the link's anchor starts with, and replace that part with its new anchor: `#<old>-<rest>` becomes `#<new>-<rest>`",
    "3. If the result doesn't exist because the command no longer has that argument or flag, use the command's anchor, the part before `--`",
    "",
    "The moved anchors:",
    "",
    ...Object.entries(index.movedAnchors || {}).map(([from, to]) => `- \`#${from}\` is now \`#${to}\``),
    "",
    commands.map(renderAgentCommand).join("\n").trimEnd(),
  ].join("\n");

const source = loadSource();
if (errors.length) {
  console.error(`The CLI reference source has ${errors.length} problem(s):\n${errors.map((e) => `- ${e}`).join("\n")}`);
  process.exit(1);
}

const outputs = [[humanPagePath, renderHumanPage(source)]];

if (process.argv.includes("--check")) {
  const stale = outputs.filter(([file, content]) => !fs.existsSync(file) || fs.readFileSync(file, "utf8") !== content);
  if (stale.length) {
    console.error(
      `${stale.map(([file]) => path.relative(docsDir, file)).join(" and ")} ${stale.length === 1 ? "is" : "are"} out of date with docs/cli/reference-source/. Run \`make cli-reference\` and commit the result.`,
    );
    process.exit(1);
  }
  console.log("The CLI reference pages match docs/cli/reference-source/.");
} else {
  for (const [file, content] of outputs) fs.writeFileSync(file, content);
  console.log(`Wrote ${outputs.map(([file]) => path.relative(docsDir, file)).join(" and ")}.`);
}
