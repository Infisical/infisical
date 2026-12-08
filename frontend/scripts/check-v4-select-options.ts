import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseSync } from "oxc-parser";

import { SELECT_OPTION_LIMIT } from "../src/pages/v4/components/select-option-limit";

export { SELECT_OPTION_LIMIT };

type Node = { type: string; start: number; end: number; [key: string]: unknown };
type Count = { count: number } | { dynamic: string };

const root = path.resolve(import.meta.dirname, "..");
const programs = new Map<string, Node | null>();

const parse = (file: string, text?: string): Node | null => {
  if (!programs.has(file)) {
    const source = text ?? (existsSync(file) ? readFileSync(file, "utf8") : undefined);
    programs.set(
      file,
      source === undefined ? null : (parseSync(file, source).program as unknown as Node)
    );
  }
  return programs.get(file) ?? null;
};

const children = (node: Node): Node[] =>
  Object.values(node).flatMap((value) => {
    if (Array.isArray(value))
      return value.filter((item): item is Node => typeof item?.type === "string");
    return value && typeof value === "object" && typeof (value as Node).type === "string"
      ? [value as Node]
      : [];
  });

const walk = (node: Node, visit: (node: Node) => void) => {
  visit(node);
  children(node).forEach((child) => walk(child, visit));
};

const resolveImport = (from: string, source: string) => {
  const base = source.startsWith("@app/")
    ? path.join(root, "src", source.slice(5))
    : source.startsWith(".")
      ? path.resolve(path.dirname(from), source)
      : undefined;
  if (!base) return undefined;
  return ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]
    .map((suffix) => `${base}${suffix}`)
    .find((candidate) => existsSync(candidate) && /\.tsx?$/.test(candidate));
};

const boundNames = (pattern: Node | null | undefined): string[] => {
  if (!pattern) return [];
  switch (pattern.type) {
    case "Identifier":
      return [pattern.name as string];
    case "ObjectPattern":
      return (pattern.properties as Node[]).flatMap((item) =>
        boundNames((item.type === "RestElement" ? item.argument : item.value) as Node)
      );
    case "ArrayPattern":
      return (pattern.elements as (Node | null)[]).flatMap(boundNames);
    case "AssignmentPattern":
      return boundNames(pattern.left as Node);
    case "RestElement":
      return boundNames(pattern.argument as Node);
    case "TSParameterProperty":
      return boundNames(pattern.parameter as Node);
    default:
      return [];
  }
};

type Binding =
  | { kind: "value"; node: Node; file: string }
  | { kind: "enum"; size: number }
  | { kind: "input" };

/** Every binding of a name in a file: declarations, enums, imports, and parameters or destructured props. */
const bindings = (file: string, name: string, seen: Set<string>): Binding[] => {
  const program = parse(file);
  if (!program) return [];
  const found: Binding[] = [];
  walk(program, (node) => {
    if (node.type === "VariableDeclarator") {
      const id = node.id as Node & { name?: string };
      if (id.type === "Identifier" && id.name === name && node.init)
        found.push({ kind: "value", node: node.init as Node, file });
      else if (id.type !== "Identifier" && boundNames(id).includes(name))
        found.push({ kind: "input" });
    } else if (node.type === "TSEnumDeclaration" && (node.id as { name: string }).name === name) {
      const body = node.body as { members?: unknown[] } | undefined;
      found.push({
        kind: "enum",
        size: (body?.members ?? (node.members as unknown[]) ?? []).length
      });
    } else if (
      node.type === "FunctionDeclaration" &&
      (node.id as { name?: string } | null)?.name === name
    ) {
      found.push({ kind: "value", node, file });
    } else if (
      ["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"].includes(node.type)
    ) {
      const params = node.params as Node[];
      if (params.some((param) => boundNames(param).includes(name))) found.push({ kind: "input" });
    } else if (
      node.type === "ExportAllDeclaration" ||
      (node.type === "ExportNamedDeclaration" && node.source)
    ) {
      const specifier = (
        node.specifiers as { local: { name: string }; exported: { name: string } }[] | undefined
      )?.find((item) => item.exported.name === name);
      if (node.type === "ExportNamedDeclaration" && !specifier) return;
      const target = resolveImport(file, (node.source as { value: string }).value);
      const imported = specifier?.local.name ?? name;
      const key = `${target}#${imported}`;
      if (!target || seen.has(key)) return;
      seen.add(key);
      found.push(...bindings(target, imported, seen));
    } else if (node.type === "ImportDeclaration") {
      const specifier = (
        node.specifiers as (Node & { local: { name: string }; imported?: { name: string } })[]
      ).find((item) => item.local.name === name);
      if (!specifier) return;
      const target = resolveImport(file, (node.source as { value: string }).value);
      const key = `${target}#${specifier.imported?.name ?? name}`;
      if (!target) {
        found.push({ kind: "input" });
        return;
      }
      if (seen.has(key)) return;
      seen.add(key);
      found.push(...bindings(target, specifier.imported?.name ?? "default", seen));
    }
  });
  return found;
};

const most = (counts: Count[]): Count =>
  counts.find((item) => "dynamic" in item) ??
  counts.reduce<Count>(
    (best, item) => ("count" in item && "count" in best && item.count > best.count ? item : best),
    { count: 0 }
  );

const returned = (fn: Node): Node[] => {
  const body = fn.body as Node | undefined;
  if (!body) return [];
  if (body.type !== "BlockStatement") return [body];
  const out: Node[] = [];
  const visit = (node: Node) => {
    if (node.type === "ReturnStatement" && node.argument) out.push(node.argument as Node);
    else if (!/Function/.test(node.type)) children(node).forEach(visit);
  };
  children(body).forEach(visit);
  return out;
};

const keysOf = (binding: Binding): number | undefined => {
  if (binding.kind === "enum") return binding.size;
  if (binding.kind !== "value") return undefined;
  let node = binding.node;
  while (["TSAsExpression", "TSSatisfiesExpression", "ParenthesizedExpression"].includes(node.type))
    node = node.expression as Node;
  return node.type === "ObjectExpression" ? (node.properties as unknown[]).length : undefined;
};

const sourceText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");

/** How many options an expression holds: a count when it is written out in source, otherwise why it isn't. */
export const countOptions = (expression: Node, file: string, depth = 0): Count => {
  if (depth > 12) return { dynamic: "deep" };
  const text = () => sourceText(file).slice(expression.start, expression.end).replace(/\s+/g, " ");
  const again = (node: Node) => countOptions(node, file, depth + 1);
  switch (expression.type) {
    case "ParenthesizedExpression":
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSNonNullExpression":
      return again(expression.expression as Node);
    case "ObjectExpression":
      return { count: (expression.properties as unknown[]).length };
    case "ArrayExpression":
      return (expression.elements as (Node | null)[]).reduce<Count>(
        (total, element) => {
          if ("dynamic" in total) return total;
          if (element?.type !== "SpreadElement") return { count: total.count + 1 };
          const spread = again(element.argument as Node);
          return "dynamic" in spread ? spread : { count: total.count + spread.count };
        },
        { count: 0 }
      );
    case "ConditionalExpression":
      return most([again(expression.consequent as Node), again(expression.alternate as Node)]);
    case "LogicalExpression":
      return most([again(expression.left as Node), again(expression.right as Node)]);
    case "Identifier": {
      const name = expression.name as string;
      const found = bindings(file, name, new Set());
      if (!found.length || found.some((item) => item.kind === "input"))
        return { dynamic: `${name} comes from props or data` };
      return most(
        found.map((item) =>
          item.kind === "enum"
            ? { count: item.size }
            : item.kind === "value"
              ? countOptions(item.node, item.file, depth + 1)
              : { dynamic: name }
        )
      );
    }
    case "MemberExpression": {
      const object = expression.object as Node;
      if (object.type !== "Identifier") return { dynamic: text() };
      const key = expression.computed ? undefined : (expression.property as { name: string }).name;
      const records = bindings(file, object.name as string, new Set());
      if (!records.length || records.some((item) => item.kind !== "value"))
        return { dynamic: text() };
      return most(
        records.flatMap((item) => {
          let node = (item as { node: Node }).node;
          while (
            ["TSAsExpression", "TSSatisfiesExpression", "ParenthesizedExpression"].includes(
              node.type
            )
          )
            node = node.expression as Node;
          if (node.type !== "ObjectExpression") return [{ dynamic: text() }];
          return (node.properties as Node[])
            .filter((property) => property.type === "Property")
            .filter(
              (property) =>
                !key ||
                (property.key as { name?: string; value?: string }).name === key ||
                (property.key as { value?: string }).value === key
            )
            .map((property) =>
              countOptions(property.value as Node, (item as { file: string }).file, depth + 1)
            );
        })
      );
    }
    case "CallExpression": {
      const callee = expression.callee as Node;
      const args = expression.arguments as Node[];
      if (callee.type === "MemberExpression" && !callee.computed) {
        const method = (callee.property as { name: string }).name;
        const object = callee.object as Node;
        if (
          object.type === "Identifier" &&
          object.name === "Object" &&
          ["values", "keys", "entries"].includes(method)
        ) {
          const target = args[0];
          if (target?.type === "Identifier") {
            const sizes = bindings(file, target.name as string, new Set()).map(keysOf);
            if (sizes.length && sizes.every((size) => size !== undefined))
              return { count: Math.max(...(sizes as number[])) };
          }
          return { dynamic: text() };
        }
        if (
          ["map", "filter", "slice", "sort", "toSorted", "toReversed", "reverse"].includes(method)
        )
          return again(object);
        if (method === "concat") {
          const parts = [again(object), ...args.map(again)];
          const dynamic = parts.find((part) => "dynamic" in part);
          return (
            dynamic ?? {
              count: parts.reduce((sum, part) => sum + ("count" in part ? part.count : 0), 0)
            }
          );
        }
        return { dynamic: text() };
      }
      if (/Function/.test(callee.type)) return most(returned(callee).map(again));
      if (
        callee.type === "ParenthesizedExpression" &&
        /Function/.test((callee.expression as Node).type)
      )
        return most(returned(callee.expression as Node).map(again));
      if (callee.type === "Identifier") {
        if (["useMemo", "useCallback"].includes(callee.name as string) && args[0])
          return most(returned(args[0]).map(again));
        const found = bindings(file, callee.name as string, new Set());
        const fns = found.flatMap((item) =>
          item.kind === "value" && /Function/.test(item.node.type) ? [item] : []
        );
        if (fns.length) {
          const results = fns.flatMap((fn) =>
            returned(fn.node).map((node) => countOptions(node, fn.file, depth + 1))
          );
          if (results.length && results.every((item) => "count" in item)) return most(results);
          if (args[0]) return again(args[0]);
        }
        if (args[0]) return again(args[0]);
      }
      return { dynamic: text() };
    }
    default:
      return { dynamic: text() };
  }
};

const attribute = (element: Node, name: string) =>
  (element.attributes as Node[]).find(
    (item) => item.type === "JSXAttribute" && (item.name as { name: string }).name === name
  );

/** Each Select whose options are built from data, or written out past the limit. */
export const selectsOverLimit = (text: string, file: string) => {
  const absolute = path.join(root, file);
  programs.delete(absolute);
  const program = parse(absolute, text);
  if (!program) return [];
  const found: { index: number; text: string }[] = [];
  walk(program, (node) => {
    if (node.type !== "JSXElement") return;
    const opening = node.openingElement as Node;
    const name = opening.name as Node;
    if (name.type !== "JSXIdentifier" || name.name !== "Select") return;
    const options = attribute(opening, "options");
    const value = options?.value as Node | undefined;
    const counted: Count =
      value?.type === "JSXExpressionContainer"
        ? countOptions(value.expression as Node, absolute)
        : {
            count: text.slice(node.start, node.end).match(/<SelectItem\b/g)?.length ?? 0
          };
    const items = text.slice(node.start, node.end);
    const mappedItems = !options && /\.map\(/.test(items) && /<SelectItem\b/.test(items);
    if (mappedItems || "dynamic" in counted || counted.count > SELECT_OPTION_LIMIT)
      found.push({
        index: node.start,
        text:
          mappedItems || "dynamic" in counted
            ? `<Select> options from data`
            : `<Select> with ${counted.count} options`
      });
  });
  return found;
};
