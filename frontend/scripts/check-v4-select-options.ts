import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { parseSync } from "oxc-parser";

import { SELECT_OPTION_LIMIT } from "../src/pages/v4/components/select-option-limit";

export { SELECT_OPTION_LIMIT };

type Node = { type: string; start: number; end: number; [key: string]: unknown };
type Count = { count: number } | { dynamic: string };

const root = path.resolve(import.meta.dirname, "..");
const sourceRoot = realpathSync(path.join(root, "src"));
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
    .find(
      (candidate) =>
        existsSync(candidate) &&
        /\.tsx?$/.test(candidate) &&
        realpathSync(candidate).startsWith(`${sourceRoot}${path.sep}`)
    );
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
  | { kind: "enum"; names: string[] }
  | { kind: "input" };
type Scoped = Binding & { scope: [number, number] };
type Env = ReadonlyMap<string, { node: Node; file: string; env: Env }>;
const noEnv: Env = new Map();

const isFunction = (node: Node) =>
  ["ArrowFunctionExpression", "FunctionExpression", "FunctionDeclaration"].includes(node.type);

/** Every binding of a name in a file with the scope it is visible in: declarations, enums, imports, and parameters or destructured props. Names imported from another file resolve to that file's top-level bindings. */
const scopedBindings = (file: string, name: string, seen: Set<string>): Scoped[] => {
  const program = parse(file);
  if (!program) return [];
  const found: Scoped[] = [];
  const top: [number, number] = [program.start, program.end];
  const follow = (target: string | undefined, imported: string) => {
    const key = `${target}#${imported}`;
    if (!target || seen.has(key)) return target ? [] : undefined;
    seen.add(key);
    return bindings(target, imported, seen);
  };
  const visit = (node: Node, scope: [number, number]) => {
    if (node.type === "VariableDeclarator") {
      const id = node.id as Node & { name?: string };
      if (id.type === "Identifier" && id.name === name && node.init)
        found.push({ kind: "value", node: node.init as Node, file, scope });
      else if (id.type !== "Identifier" && boundNames(id).includes(name))
        found.push({ kind: "input", scope });
    } else if (node.type === "TSEnumDeclaration" && (node.id as { name: string }).name === name) {
      const body = node.body as { members?: unknown[] } | undefined;
      found.push({
        kind: "enum",
        names: ((body?.members ?? []) as { id: { name?: string; value?: string } }[]).map(
          (member) => member.id.name ?? member.id.value ?? ""
        ),
        scope
      });
    } else if (
      node.type === "FunctionDeclaration" &&
      (node.id as { name?: string } | null)?.name === name
    ) {
      found.push({ kind: "value", node, file, scope });
    } else if (
      node.type === "ExportAllDeclaration" ||
      (node.type === "ExportNamedDeclaration" && node.source)
    ) {
      const specifier = (
        node.specifiers as { local: { name: string }; exported: { name: string } }[] | undefined
      )?.find((item) => item.exported.name === name);
      if (node.type === "ExportNamedDeclaration" && !specifier) return;
      const target = resolveImport(file, (node.source as { value: string }).value);
      follow(target, specifier?.local.name ?? name)?.forEach((item) =>
        found.push({ ...item, scope: top })
      );
      return;
    } else if (node.type === "ImportDeclaration") {
      const specifier = (
        node.specifiers as (Node & { local: { name: string }; imported?: { name: string } })[]
      ).find((item) => item.local.name === name);
      if (!specifier) return;
      const target = resolveImport(file, (node.source as { value: string }).value);
      const imported = follow(target, specifier.imported?.name ?? "default");
      if (!imported) found.push({ kind: "input", scope: top });
      else imported.forEach((item) => found.push({ ...item, scope: top }));
      return;
    }
    const inner: [number, number] = isFunction(node) ? [node.start, node.end] : scope;
    if (
      isFunction(node) &&
      (node.params as Node[]).some((param) => boundNames(param).includes(name))
    )
      found.push({ kind: "input", scope: inner });
    children(node).forEach((child) => visit(child, inner));
  };
  visit(program, top);
  return found;
};

/** The bindings of a name visible at a position: those in the innermost scope that encloses it. Without a position, the file's top-level bindings. */
const bindings = (file: string, name: string, seen: Set<string>, at?: number): Binding[] => {
  const all = scopedBindings(file, name, seen);
  const program = parse(file);
  const visible =
    at === undefined
      ? all.filter((item) => item.scope[0] === program?.start && item.scope[1] === program?.end)
      : all.filter((item) => item.scope[0] <= at && at < item.scope[1]);
  const innermost = Math.max(...visible.map((item) => item.scope[0]));
  return visible.filter((item) => item.scope[0] === innermost);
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
    else if (!isFunction(node)) children(node).forEach(visit);
  };
  children(body).forEach(visit);
  return out;
};

const unwrap = (node: Node) => {
  let current = node;
  while (
    [
      "TSAsExpression",
      "TSSatisfiesExpression",
      "ParenthesizedExpression",
      "TSNonNullExpression"
    ].includes(current.type)
  )
    current = current.expression as Node;
  return current;
};

const keyName = (property: Node, file: string) => {
  const key = property.key as { type: string; name?: string; value?: unknown; start: number };
  if (property.computed) return `${file}#${key.start}`;
  return key.name ?? String(key.value);
};

/** The keys a record holds, following spreads of other records; undefined when any part comes from data. */
const keyNames = (node: Node, file: string, depth: number): Set<string> | undefined => {
  const object = unwrap(node);
  if (depth > 40 || object.type !== "ObjectExpression") return undefined;
  const names = new Set<string>();
  for (const property of object.properties as Node[]) {
    if (property.type !== "SpreadElement") names.add(keyName(property, file));
    else {
      const argument = unwrap(property.argument as Node);
      let inner: Set<string> | undefined;
      if (argument.type === "ObjectExpression") inner = keyNames(argument, file, depth + 1);
      else if (argument.type === "Identifier") {
        const sets = bindings(file, argument.name as string, new Set(), argument.start).map(
          (item) => bindingKeys(item, depth + 1)
        );
        if (sets.length && sets.every((set) => set !== undefined))
          inner = (sets as Set<string>[]).reduce((largest, set) =>
            set.size > largest.size ? set : largest
          );
      }
      if (!inner) return undefined;
      inner.forEach((name) => names.add(name));
    }
  }
  return names;
};

const keyCount = (node: Node, file: string, depth: number) => keyNames(node, file, depth)?.size;

const bindingKeys = (binding: Binding, depth: number): Set<string> | undefined => {
  if (binding.kind === "enum") return new Set(binding.names);
  if (binding.kind !== "value") return undefined;
  return keyNames(binding.node, binding.file, depth);
};

/** The identifier a spread filters, so a list split into parts by filters is counted once. */
const spreadSource = (node: Node): string | undefined => {
  const current = unwrap(node);
  if (current.type === "Identifier") return current.name as string;
  if (current.type !== "CallExpression") return undefined;
  const callee = current.callee as Node;
  if (callee.type !== "MemberExpression" || callee.computed) return undefined;
  if ((callee.property as { name: string }).name !== "filter") return undefined;
  return spreadSource(callee.object as Node);
};

const sourceText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");

/** How many options an expression holds: a count when it is written out in source, otherwise why it isn't. */
export const countOptions = (
  expression: Node,
  file: string,
  depth = 0,
  env: Env = noEnv
): Count => {
  if (depth > 40) return { dynamic: "deep" };
  const text = () => sourceText(file).slice(expression.start, expression.end).replace(/\s+/g, " ");
  const again = (node: Node) => countOptions(node, file, depth + 1, env);
  switch (expression.type) {
    case "ParenthesizedExpression":
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSNonNullExpression":
      return again(expression.expression as Node);
    case "ObjectExpression": {
      const keys = keyCount(expression, file, depth);
      return keys === undefined ? { dynamic: text() } : { count: keys };
    }
    case "ArrayExpression": {
      const parts = new Map<string, Count>();
      let plain = 0;
      for (const element of expression.elements as (Node | null)[]) {
        if (element?.type !== "SpreadElement") plain += 1;
        else {
          const argument = element.argument as Node;
          const counted = again(argument);
          if ("dynamic" in counted) return counted;
          const key = spreadSource(argument) ?? `#${argument.start}`;
          parts.set(key, most([parts.get(key) ?? { count: 0 }, counted]));
        }
      }
      return {
        count: [...parts.values()].reduce(
          (sum, part) => sum + ("count" in part ? part.count : 0),
          plain
        )
      };
    }
    case "ConditionalExpression":
      return most([again(expression.consequent as Node), again(expression.alternate as Node)]);
    case "LogicalExpression":
      return most([again(expression.left as Node), again(expression.right as Node)]);
    case "Identifier": {
      const name = expression.name as string;
      const bound = env.get(name);
      if (bound) return countOptions(bound.node, bound.file, depth + 1, bound.env);
      const found = bindings(file, name, new Set(), expression.start);
      if (!found.length || found.some((item) => item.kind === "input"))
        return { dynamic: `${name} comes from props or data` };
      return most(
        found.map((item) => {
          if (item.kind === "enum") return { count: item.names.length };
          if (item.kind === "value")
            return countOptions(item.node, item.file, depth + 1, item.file === file ? env : noEnv);
          return { dynamic: name };
        })
      );
    }
    case "MemberExpression": {
      const object = expression.object as Node;
      if (object.type !== "Identifier") return { dynamic: text() };
      const key = expression.computed ? undefined : (expression.property as { name: string }).name;
      const records = bindings(file, object.name as string, new Set(), object.start);
      if (!records.length || records.some((item) => item.kind !== "value"))
        return { dynamic: text() };
      return most(
        records.flatMap((item) => {
          const record = unwrap((item as { node: Node }).node);
          if (record.type !== "ObjectExpression") return [{ dynamic: text() }];
          const properties = record.properties as Node[];
          if (properties.some((property) => property.type !== "Property"))
            return [{ dynamic: text() }];
          return properties
            .filter(
              (property) =>
                !key ||
                (property.key as { name?: string }).name === key ||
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
      const callFunction = (fn: Node, fnFile: string): Count => {
        const params = fn.params as Node[];
        const scope = new Map(env);
        if (fnFile !== file) scope.clear();
        params.forEach((param, index) => {
          if (param.type === "Identifier" && args[index])
            scope.set(param.name as string, { node: args[index], file, env });
        });
        const results = returned(fn).map((node) => countOptions(node, fnFile, depth + 1, scope));
        return results.length ? most(results) : { dynamic: text() };
      };
      if (callee.type === "MemberExpression" && !callee.computed) {
        const method = (callee.property as { name: string }).name;
        const object = callee.object as Node;
        if (
          object.type === "Identifier" &&
          object.name === "Object" &&
          ["values", "keys", "entries"].includes(method)
        ) {
          const target = args[0] && unwrap(args[0]);
          if (target?.type === "Identifier") {
            const bound = env.get(target.name as string);
            if (bound) {
              const keys = keyCount(bound.node, bound.file, depth + 1);
              if (keys !== undefined) return { count: keys };
              const named = unwrap(bound.node);
              if (named.type === "Identifier") {
                const sizes = bindings(
                  bound.file,
                  named.name as string,
                  new Set(),
                  named.start
                ).map((item) => bindingKeys(item, depth + 1)?.size);
                if (sizes.length && sizes.every((size) => size !== undefined))
                  return { count: Math.max(...(sizes as number[])) };
              }
              return { dynamic: text() };
            }
            const sizes = bindings(file, target.name as string, new Set(), target.start).map(
              (item) => bindingKeys(item, depth + 1)?.size
            );
            if (sizes.length && sizes.every((size) => size !== undefined))
              return { count: Math.max(...(sizes as number[])) };
          }
          if (target?.type === "ObjectExpression") {
            const keys = keyCount(target, file, depth + 1);
            if (keys !== undefined) return { count: keys };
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
      const inline = unwrap(callee);
      if (isFunction(inline)) return callFunction(inline, file);
      if (callee.type === "Identifier") {
        if (
          ["useMemo", "useCallback"].includes(callee.name as string) &&
          args[0] &&
          isFunction(args[0])
        )
          return most(returned(args[0]).map(again));
        const found = bindings(file, callee.name as string, new Set(), callee.start);
        const fns = found.flatMap((item) => {
          if (item.kind !== "value") return [];
          const fn = unwrap(item.node);
          return isFunction(fn) ? [{ fn, file: item.file }] : [];
        });
        if (fns.length && fns.length === found.length)
          return most(fns.map(({ fn, file: fnFile }) => callFunction(fn, fnFile)));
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
