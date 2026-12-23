import path from "node:path";
import {
  isBindingElement,
  isCallExpression,
  isFunctionDeclaration,
  isMethodDeclaration,
  isMethodSignatureDeclaration,
  isObjectLiteralExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isPropertySignatureDeclaration,
  isShorthandPropertyAssignment,
  isSpreadAssignment,
  isVariableDeclaration
} from "typescript/unstable/ast";
import type { CallExpression, Node, VariableDeclaration } from "typescript/unstable/ast";
import type { Project } from "typescript/unstable/sync";

import {
  calleeName,
  EMPTY_ENV,
  type Env,
  Evaluator,
  type FindImplementations,
  type FunctionValue,
  isFunctionNode,
  type ObjectValue,
  type Parts,
  unwrap,
  type Value,
  walk
} from "./check-audited-polling-eval";
import type { ReadMethod } from "./check-audited-polling-routes";

const QUERY_CALLS = new Set([
  "useQuery",
  "useInfiniteQuery",
  "useSuspenseQuery",
  "useSuspenseInfiniteQuery",
  "useQueries",
  "useSuspenseQueries",
  "queryOptions",
  "infiniteQueryOptions"
]);
const HTTP_CLIENT = /(?:^|\.)(?:apiRequest|axios)$/;
const READ_CALLS = new Map<string, ReadMethod>([
  ["get", "GET"],
  ["post", "POST"]
]);
const REFRESH_BY_KEY = new Set(["invalidateQueries", "refetchQueries", "resetQueries"]);
const REFRESH_NAME = /refetch|refresh|reload|invalidate|poll/i;
const SCANNED = new RegExp(`\\b(?:${[...QUERY_CALLS].join("|")}|refetchInterval|setInterval)\\b`);
/** A demo adapter answers from fixtures. */
const DEMO_FILE = /\/demo[\w-]*\.tsx?$/;
const MAX_REQUEST_DEPTH = 8;
const MAX_HOOK_DEPTH = 6;

/**
 * - `polls`: the query or page sets an interval itself
 * - `accepts`: the hook lets its caller set one
 * - `timer`: a setInterval callback repeats the read
 */
export type PollMode = "polls" | "accepts" | "timer";

export type PolledRead = {
  mode: PollMode;
  file: string;
  /** The names around the query, such as `useGetPkiSync` or `secretsLive.useSecretSync`. */
  query: string;
  line: number;
  request: { method: ReadMethod; url: Parts } | { unresolved: string };
};

type Request = PolledRead["request"];

export const isQueryCall = (node: Node): node is CallExpression =>
  isCallExpression(node) && QUERY_CALLS.has(calleeName(node) ?? "");

/** Every read the frontend repeats, or lets a caller repeat, with the URL it requests. */
export const collectPolledReads = (
  project: Project,
  frontendRoot: string,
  readText: (file: string) => string
): PolledRead[] => {
  const files = project.rootFiles
    .filter((file) => !/\.(?:test|spec)\.tsx?$|\.d\.ts$/.test(file))
    .sort();
  const liveMembers = new Map<string, Map<string, Node[]>>();

  const sourceFile = (file: string) => {
    const source = project.program.getSourceFile(file);
    if (!source) throw new Error(`${file} is not in the frontend program.`);
    return source;
  };

  const liveMembersIn = (directory: string) => {
    const known = liveMembers.get(directory);
    if (known) return known;
    const members = new Map<string, Node[]>();
    files
      .filter((file) => path.dirname(file) === directory && /\/live[\w-]*\.tsx?$/.test(file))
      .forEach((file) =>
        walk(sourceFile(file), (node) => {
          if (isFunctionNode(node)) return false;
          if (isObjectLiteralExpression(node))
            node.properties.forEach((property) => {
              const name = isSpreadAssignment(property) ? undefined : property.name.getText();
              if (name) members.set(name, [...(members.get(name) ?? []), property]);
            });
          return undefined;
        })
      );
    liveMembers.set(directory, members);
    return members;
  };

  // A page calls the adapter's contract; the request is made by the live module beside it.
  const liveImplementations: FindImplementations = (_evaluator, declaration) => {
    if (!isPropertySignatureDeclaration(declaration) && !isMethodSignatureDeclaration(declaration))
      return [];
    const { fileName } = declaration.getSourceFile();
    if (!/\/contract[\w-]*\.ts$/.test(fileName)) return [];
    return liveMembersIn(path.dirname(fileName)).get(declaration.name.getText()) ?? [];
  };

  const evaluator = new Evaluator(project, liveImplementations);

  const isOwnCode = (node: Node | undefined) =>
    Boolean(node?.getSourceFile().fileName.startsWith(`${frontendRoot}/src/`));

  const lineOf = (node: Node) =>
    node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1;

  const enclosing = (node: Node, matches: (candidate: Node) => boolean) => {
    let current: Node | undefined = node;
    while (current && !matches(current)) current = current.parent;
    return current;
  };

  const holdsCode = ({ initializer }: VariableDeclaration) => {
    const value = initializer && unwrap(initializer);
    return Boolean(value && (isFunctionNode(value) || isObjectLiteralExpression(value)));
  };

  /** Leaves out variables that only hold a result, so renaming one does not make a known case look new. */
  const nameOf = (node: Node) => {
    const names: string[] = [];
    let current: Node | undefined = enclosing(node, isQueryCall) ?? node;
    while (current) {
      if (
        (isVariableDeclaration(current) && holdsCode(current)) ||
        isFunctionDeclaration(current) ||
        isPropertyAssignment(current) ||
        isMethodDeclaration(current)
      ) {
        const name = current.name?.getText();
        if (name) names.unshift(name);
      }
      current = current.parent;
    }
    return names.join(".") || "module";
  };

  const readsIn = (root: Node, env: Env, stack: readonly Node[], opaque: Node[]): Request[] => {
    const requests: Request[] = [];
    walk(root, (node) => {
      if (!isCallExpression(node)) return;
      const callee = unwrap(node.expression);
      const name = calleeName(node);
      const [first] = node.arguments;
      const receiver = isPropertyAccessExpression(callee)
        ? callee.expression.getText()
        : callee.getText();
      if (HTTP_CLIENT.test(receiver)) {
        const method = READ_CALLS.get(name ?? "");
        if (method && first) {
          const urls = evaluator
            .evaluate(first, env)
            .map((value) => evaluator.toParts(value, first));
          // `id ?? ""` keeps a disabled query's URL valid; that variant is never requested.
          const complete = urls.filter(
            (url) =>
              !/[^:]\/\//.test(url.map((part) => (typeof part === "string" ? part : "x")).join(""))
          );
          requests.push(...(complete.length ? complete : urls).map((url) => ({ method, url })));
        } else if (name === "request" || !isPropertyAccessExpression(callee))
          requests.push({ unresolved: `requests through ${callee.getText()}(), not .get(url)` });
        return;
      }
      if (receiver === "fetch" && first) {
        evaluator.evaluate(first, env).forEach((value) => {
          const parts = evaluator.toParts(value, first);
          if (typeof parts[0] === "string" && parts[0].startsWith("/"))
            requests.push({ method: "GET", url: parts });
        });
        return;
      }
      const callees = evaluator.evaluate(node.expression, env);
      callees.forEach((value) => {
        if (value.kind === "function") {
          if (!value.node.body || !isOwnCode(value.node) || stack.includes(value.node)) return;
          if (stack.length >= MAX_REQUEST_DEPTH) opaque.push(node);
          else
            requests.push(
              ...readsIn(
                value.node.body,
                evaluator.bind(value, evaluator.argumentsOf(node, env)),
                [...stack, value.node],
                opaque
              )
            );
        } else if (value.kind === "caller") opaque.push(node);
        else if (value.kind === "unknown") {
          const target = isPropertyAccessExpression(callee) ? callee.name : callee;
          const declaration = evaluator.declarationOf(target);
          if (
            isOwnCode(declaration) &&
            declaration &&
            (isPropertySignatureDeclaration(declaration) ||
              isMethodSignatureDeclaration(declaration))
          )
            opaque.push(node);
        }
      });
    });
    return requests;
  };

  const readsOfFunction = (fn: FunctionValue): Request[] => {
    if (!fn.node.body) return [];
    const opaque: Node[] = [];
    const requests = readsIn(fn.node.body, evaluator.bind(fn, []), [fn.node], opaque);
    if (requests.length || DEMO_FILE.test(fn.node.getSourceFile().fileName)) return requests;
    if (!opaque.length) return [{ unresolved: "no request was found in its queryFn" }];
    return [
      { unresolved: `calls ${opaque[0].getText().split("(")[0]}(), which its caller supplies` }
    ];
  };

  const readsOfOptions = (options: ObjectValue, node: Node): Request[] =>
    evaluator.property(options, "queryFn", node).flatMap((value): Request[] => {
      if (value.kind === "function") return readsOfFunction(value);
      if (value.kind === "unknown" && value.node.getText() === "skipToken") return [];
      return [{ unresolved: "its queryFn is not visible where the query is defined" }];
    });

  const optionsOf = (call: CallExpression, env: Env): Value[] => {
    const [first] = call.arguments;
    if (!first) return [];
    const values = evaluator.evaluate(first, env);
    if (!/Queries$/.test(calleeName(call) ?? "")) return [...values];
    return values
      .flatMap((value) => evaluator.property(value, "queries", first))
      .flatMap((value) => (value.kind === "array" ? value.items : [value]));
  };

  /** Whether an interval value makes the query repeat, and who decides. */
  const intervalMode = (values: readonly Value[]): "polls" | "accepts" | undefined => {
    const modes = values.map((value) => {
      if (value.kind === "literal") return value.value ? "polls" : undefined;
      if (value.kind === "caller") return "accepts";
      return value.kind === "function" ? intervalMode(evaluator.call(value, [])) : "polls";
    });
    return modes.find((mode) => mode === "polls") ?? modes.find((mode) => mode === "accepts");
  };

  const intervalOf = (options: ObjectValue) => {
    const sources = (options.props.get("refetchInterval") ?? []).flatMap((lazy) => {
      const mode = intervalMode(evaluator.force(lazy));
      return mode ? [{ mode, node: lazy.node }] : [];
    });
    return sources.find(({ mode }) => mode === "polls") ?? sources[0];
  };

  const queriesIn = (
    fn: FunctionValue,
    args: readonly (readonly Value[])[],
    depth = 0
  ): { options: ObjectValue; node: Node }[] => {
    if (!fn.node.body || depth > MAX_HOOK_DEPTH) return [];
    const env = evaluator.bind(fn, args);
    const found: { options: ObjectValue; node: Node }[] = [];
    walk(fn.node.body, (node) => {
      if (!isCallExpression(node)) return;
      if (isQueryCall(node))
        optionsOf(node, env).forEach((options) => {
          if (options.kind === "object") found.push({ options, node });
        });
      else if (/^use[A-Z]/.test(calleeName(node) ?? ""))
        evaluator.calledFunctions(node, env).forEach((called) => {
          if (isOwnCode(called.node))
            found.push(...queriesIn(called, evaluator.argumentsOf(node, env), depth + 1));
        });
    });
    return found;
  };

  const queriesOfCall = (call: CallExpression) =>
    isQueryCall(call)
      ? optionsOf(call, EMPTY_ENV).flatMap((options) =>
          options.kind === "object" ? [{ options, node: call as Node }] : []
        )
      : evaluator
          .calledFunctions(call, EMPTY_ENV)
          .flatMap((fn) => queriesIn(fn, evaluator.argumentsOf(call, EMPTY_ENV)));

  const reads: PolledRead[] = [];
  const report = (mode: PollMode, at: Node, requests: readonly Request[], query = nameOf(at)) =>
    requests.forEach((request) =>
      reads.push({
        mode,
        file: path.relative(frontendRoot, at.getSourceFile().fileName),
        query,
        line: lineOf(at),
        request
      })
    );

  const checkDefinition = (call: CallExpression) => {
    const [first] = call.arguments;
    optionsOf(call, EMPTY_ENV).forEach((options) => {
      if (options.kind === "object") {
        const interval = intervalOf(options);
        if (interval) report(interval.mode, interval.node, readsOfOptions(options, call));
      } else if (first && evaluator.typeAllows(first, "refetchInterval"))
        report("accepts", call, [{ unresolved: "all of its options come from its caller" }]);
    });
  };

  const checkCallSite = (property: Node) => {
    const literal = property.parent;
    let owner: Node = literal;
    while (owner.parent && !isCallExpression(owner.parent) && !isFunctionNode(owner.parent)) {
      if (isVariableDeclaration(owner.parent)) break;
      owner = owner.parent;
    }
    const call = owner.parent;
    if (enclosing(literal, isQueryCall) && isCallExpression(call) && isQueryCall(call)) return;
    const interval = intervalOf(evaluator.evaluate(literal, EMPTY_ENV)[0] as ObjectValue);
    if (interval?.mode !== "polls") return;
    if (!isCallExpression(call)) return;
    const queries = queriesOfCall(call).filter(({ options }) => intervalOf(options));
    if (queries.length)
      report(
        "polls",
        property,
        queries.flatMap(({ options, node }) => readsOfOptions(options, node)),
        `${nameOf(call)} > ${calleeName(call)}`
      );
    else
      report("polls", property, [
        { unresolved: `sets refetchInterval on ${calleeName(call)}(), whose query was not found` }
      ]);
  };

  const refreshedQueries = (call: CallExpression) => {
    const callee = unwrap(call.expression);
    const owner = isPropertyAccessExpression(callee) ? unwrap(callee.expression) : callee;
    let declaration = evaluator.declarationOf(owner);
    while (declaration && isBindingElement(declaration)) declaration = declaration.parent.parent;
    const source =
      declaration && isVariableDeclaration(declaration) && declaration.initializer
        ? unwrap(declaration.initializer)
        : undefined;
    return source && isCallExpression(source) ? queriesOfCall(source) : [];
  };

  const checkTimer = (timer: CallExpression) => {
    const [callback] = timer.arguments;
    if (!callback) return;
    const functions = evaluator.functionsIn(callback, EMPTY_ENV);
    if (!functions.length && REFRESH_NAME.test(callback.getText()))
      report("timer", timer, [{ unresolved: `repeats ${callback.getText()} on a timer` }]);
    functions.forEach((fn) => {
      if (!fn.node.body || !isOwnCode(fn.node)) return;
      report("timer", timer, readsIn(fn.node.body, evaluator.bind(fn, []), [fn.node], []));
      walk(fn.node.body, (node) => {
        if (!isCallExpression(node)) return;
        const name = calleeName(node) ?? "";
        if (REFRESH_BY_KEY.has(name)) {
          report("timer", timer, [{ unresolved: `calls ${name} on a timer` }]);
          return;
        }
        if (!/^refetch/.test(name)) return;
        const queries = refreshedQueries(node);
        report(
          "timer",
          timer,
          queries.length
            ? queries.flatMap(({ options, node: query }) => readsOfOptions(options, query))
            : [{ unresolved: `calls ${name} on a timer` }]
        );
      });
    });
  };

  files
    .filter((file) => SCANNED.test(readText(file)))
    .forEach((file) =>
      walk(sourceFile(file), (node) => {
        if (isQueryCall(node)) checkDefinition(node);
        else if (isCallExpression(node) && calleeName(node) === "setInterval") checkTimer(node);
        else if (
          (isPropertyAssignment(node) || isShorthandPropertyAssignment(node)) &&
          node.name.getText() === "refetchInterval"
        )
          checkCallSite(node);
      })
    );
  return reads;
};
