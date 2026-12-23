import path from "node:path";
import * as ts from "typescript/unstable/ast";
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
  runtimeArguments,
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
const HOOK_NAME = /^use[A-Z]/;
const COMPONENT_NAME = /^[A-Z]/;
const SCANNED = /\buse[A-Z]\w*[(<]|queryOptions|refetchInterval|setInterval/i;
/** A demo adapter answers from fixtures. */
const DEMO_FILE = /\/demo[\w-]*\.tsx?$/;
const MAX_REQUEST_DEPTH = 8;
const MAX_HOOK_DEPTH = 6;

/**
 * - `polls`: the query sets an interval, or its caller passes one
 * - `timer`: a setInterval callback repeats the read
 */
export type PollMode = "polls" | "timer";

export type PolledRead = {
  mode: PollMode;
  file: string;
  /** The names around the query, such as `useGetPkiSync` or `secretsLive.useSecretSync`. */
  query: string;
  line: number;
  /** An unresolved reason names no identifier, because it is part of the baseline and must survive a rename. */
  request: { method: ReadMethod; url: Parts } | { unresolved: string };
};

type Request = PolledRead["request"];

export const isQueryCall = (node: ts.Node): node is ts.CallExpression =>
  ts.isCallExpression(node) && QUERY_CALLS.has(calleeName(node) ?? "");

/** Every read the frontend repeats, with the URL it requests. */
export const collectPolledReads = (
  project: Project,
  repoRoot: string,
  readText: (file: string) => string
): PolledRead[] => {
  const sourceRoot = `${repoRoot}/frontend/src/`;
  const files = project.rootFiles
    .filter((file) => !/\.(?:test|spec)\.tsx?$|\.d\.ts$/.test(file))
    .sort();
  const liveMembers = new Map<string, Map<string, ts.Node[]>>();

  const sourceFile = (file: string) => {
    const source = project.program.getSourceFile(file);
    if (!source) throw new Error(`${file} is not in the frontend program.`);
    return source;
  };

  const liveMembersIn = (directory: string) => {
    const known = liveMembers.get(directory);
    if (known) return known;
    const members = new Map<string, ts.Node[]>();
    files
      .filter((file) => path.dirname(file) === directory && /\/live[\w-]*\.tsx?$/.test(file))
      .forEach((file) =>
        walk(sourceFile(file), (node) => {
          if (isFunctionNode(node)) return false;
          if (ts.isObjectLiteralExpression(node))
            node.properties.forEach((property) => {
              const name = ts.isSpreadAssignment(property) ? undefined : property.name.getText();
              if (name) members.set(name, [...(members.get(name) ?? []), property]);
            });
          return undefined;
        })
      );
    liveMembers.set(directory, members);
    return members;
  };

  // A page calls the adapter's contract; the request is made by the live module beside it.
  const liveImplementations: FindImplementations = (from, declaration) => {
    if (
      !ts.isPropertySignatureDeclaration(declaration) &&
      !ts.isMethodSignatureDeclaration(declaration)
    )
      return [];
    const { fileName } = declaration.getSourceFile();
    if (!/\/contract[\w-]*\.ts$/.test(fileName)) return [];
    return (liveMembersIn(path.dirname(fileName)).get(declaration.name.getText()) ?? []).flatMap(
      (member) => from.evaluateDeclaration(member, EMPTY_ENV, member)
    );
  };

  const evaluator = new Evaluator(project, liveImplementations);

  const isOwnCode = (node: ts.Node | undefined) =>
    Boolean(node?.getSourceFile().fileName.startsWith(sourceRoot));

  const lineOf = (node: ts.Node) =>
    node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1;

  const holdsCode = ({ initializer }: ts.VariableDeclaration) => {
    const value = initializer && unwrap(initializer);
    return Boolean(value && (isFunctionNode(value) || ts.isObjectLiteralExpression(value)));
  };

  /** Leaves out variables that only hold a result, so renaming one does not make a known case look new. */
  const nameOf = (node: ts.Node) => {
    const names: string[] = [];
    for (let current: ts.Node | undefined = node; current; current = current.parent) {
      if (isQueryCall(current)) names.length = 0;
      if (
        (ts.isVariableDeclaration(current) && holdsCode(current)) ||
        ts.isFunctionDeclaration(current) ||
        ts.isPropertyAssignment(current) ||
        ts.isMethodDeclaration(current)
      ) {
        const name = current.name?.getText();
        if (name) names.unshift(name);
      }
    }
    return names.join(".") || "module";
  };

  const readsIn = (
    root: ts.Node,
    env: Env,
    stack: readonly ts.Node[],
    opaque: ts.Node[]
  ): Request[] => {
    const requests: Request[] = [];
    walk(root, (node) => {
      if (!ts.isCallExpression(node)) return;
      const callee = unwrap(node.expression);
      const name = calleeName(node);
      const [first] = node.arguments;
      const receiver = ts.isPropertyAccessExpression(callee)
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
        } else if (name === "request" || !ts.isPropertyAccessExpression(callee))
          requests.push({
            unresolved: "it does not request a URL through apiRequest.get or .post"
          });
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
          const target = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
          const declaration = evaluator.declarationOf(target);
          if (
            isOwnCode(declaration) &&
            declaration &&
            (ts.isPropertySignatureDeclaration(declaration) ||
              ts.isMethodSignatureDeclaration(declaration))
          )
            opaque.push(node);
        }
      });
    });
    return requests;
  };

  const readsOfFunction = (fn: FunctionValue): Request[] => {
    if (!fn.node.body) return [];
    const opaque: ts.Node[] = [];
    const requests = readsIn(
      fn.node.body,
      evaluator.bind(fn, runtimeArguments(fn)),
      [fn.node],
      opaque
    );
    if (requests.length || DEMO_FILE.test(fn.node.getSourceFile().fileName)) return requests;
    return [
      {
        unresolved: opaque.length
          ? "its queryFn calls a function its caller supplies"
          : "no request was found in its queryFn"
      }
    ];
  };

  const readsOfOptions = (options: ObjectValue, node: ts.Node): Request[] =>
    evaluator.property(options, "queryFn", node).flatMap((value): Request[] => {
      if (value.kind === "function") return readsOfFunction(value);
      if (value.kind === "unknown" && value.node.getText() === "skipToken") return [];
      return [{ unresolved: "its queryFn is not visible where the query is defined" }];
    });

  const optionsOf = (call: ts.CallExpression, env: Env): Value[] => {
    const [first] = call.arguments;
    if (!first) return [];
    const values = evaluator.evaluate(first, env);
    if (!/Queries$/.test(calleeName(call) ?? "")) return [...values];
    return values
      .flatMap((value) => evaluator.property(value, "queries", first))
      .flatMap((value) => (value.kind === "array" ? value.items : [value]));
  };

  /** The values an interval can have, running it when it is a function of the query. */
  const intervalValues = (values: readonly Value[]): readonly Value[] =>
    values.flatMap((value) =>
      value.kind === "function"
        ? intervalValues(evaluator.call(value, runtimeArguments(value)))
        : [value]
    );

  const intervalsOf = (options: ObjectValue) =>
    (options.props.get("refetchInterval") ?? []).map((lazy) => {
      const values = intervalValues(evaluator.force(lazy));
      return {
        node: lazy.node,
        polls: values.some(
          (value) => value.kind === "unknown" || (value.kind === "literal" && Boolean(value.value))
        ),
        fromCaller: values.some(({ kind }) => kind === "caller")
      };
    });

  const queriesIn = (
    fn: FunctionValue,
    args: readonly (readonly Value[])[],
    depth = 0
  ): { options: ObjectValue; node: ts.CallExpression }[] => {
    if (!fn.node.body || depth > MAX_HOOK_DEPTH) return [];
    const env = evaluator.bind(fn, args);
    const found: { options: ObjectValue; node: ts.CallExpression }[] = [];
    walk(fn.node.body, (node) => {
      if (!ts.isCallExpression(node)) return;
      if (isQueryCall(node))
        optionsOf(node, env).forEach((options) => {
          if (options.kind === "object") found.push({ options, node });
        });
      else if (HOOK_NAME.test(calleeName(node) ?? ""))
        evaluator.calledFunctions(node, env).forEach((called) => {
          if (isOwnCode(called.node))
            found.push(...queriesIn(called, evaluator.argumentsOf(node, env), depth + 1));
        });
    });
    return found;
  };

  const queriesOfCall = (call: ts.CallExpression) =>
    isQueryCall(call)
      ? optionsOf(call, EMPTY_ENV).flatMap((options) =>
          options.kind === "object" ? [{ options, node: call }] : []
        )
      : evaluator
          .calledFunctions(call, EMPTY_ENV)
          .flatMap((fn) => queriesIn(fn, evaluator.argumentsOf(call, EMPTY_ENV)));

  const reads: PolledRead[] = [];
  const report = (mode: PollMode, at: ts.Node, requests: readonly Request[], query = nameOf(at)) =>
    requests.forEach((request) =>
      reads.push({
        mode,
        file: path.relative(repoRoot, at.getSourceFile().fileName),
        query,
        line: lineOf(at),
        request
      })
    );

  /** Intervals whose query was found. Any other interval in the source is reported as unresolved. */
  const traced = new Set<ts.Node>();
  const accepting = new Map<ts.Node, boolean>();

  const acceptsInterval = (fn: FunctionValue) => {
    const known = accepting.get(fn.node);
    if (known !== undefined) return known;
    const args = fn.node.parameters.map((node): Value[] => [{ kind: "caller", node }]);
    const accepts = queriesIn(fn, args).some(({ options }) =>
      intervalsOf(options).some(({ fromCaller }) => fromCaller)
    );
    accepting.set(fn.node, accepts);
    return accepts;
  };

  // A component's props are set in JSX, which is not followed.
  const isSetByProps = (node: ts.Node) => COMPONENT_NAME.test(nameOf(node).split(".").at(-1) ?? "");

  const checkDefinition = (call: ts.CallExpression) =>
    optionsOf(call, EMPTY_ENV).forEach((options) => {
      if (options.kind !== "object") return;
      const intervals = intervalsOf(options);
      intervals.forEach(({ node }) => traced.add(node));
      const polling = intervals.find(({ polls }) => polls);
      if (polling) report("polls", polling.node, readsOfOptions(options, call));
      else if (intervals.some(({ fromCaller }) => fromCaller) && isSetByProps(call))
        report("polls", call, [{ unresolved: "its interval comes from a prop" }]);
    });

  const checkHookCall = (call: ts.CallExpression) => {
    if (!call.arguments.length) return;
    const args = evaluator.argumentsOf(call, EMPTY_ENV);
    const passed = args
      .flat()
      .flatMap((value) => (value.kind === "object" ? intervalsOf(value) : []))
      .filter(({ polls }) => polls);
    const hooks = evaluator.calledFunctions(call, EMPTY_ENV).filter(({ node }) => isOwnCode(node));
    if (!passed.length && !hooks.some(acceptsInterval)) return;

    const queries = hooks.flatMap((fn) => queriesIn(fn, args));
    const polled = queries.filter(({ options, node }) => {
      if (!intervalsOf(options).some(({ polls }) => polls)) return false;
      const pollsAnyway = optionsOf(node, EMPTY_ENV).some(
        (own) => own.kind === "object" && intervalsOf(own).some(({ polls }) => polls)
      );
      return passed.length > 0 || !pollsAnyway;
    });
    passed.forEach(({ node }) => traced.add(node));
    const own = passed.find(({ node }) => node.getSourceFile() === call.getSourceFile());
    const requests = polled.flatMap(({ options, node }) => readsOfOptions(options, node));
    const isFromProp =
      isSetByProps(call) &&
      queries.some(({ options }) => intervalsOf(options).some(({ fromCaller }) => fromCaller));
    if (!polled.length && passed.length)
      requests.push({ unresolved: "the query of the hook it gives an interval was not found" });
    else if (!polled.length && isFromProp)
      requests.push({ unresolved: "its interval comes from a prop" });
    report("polls", own?.node ?? call, requests, `${nameOf(call)} > ${calleeName(call)}`);
  };

  const untracedIntervals: ts.Node[] = [];
  const noteInterval = (property: ts.PropertyAssignment | ts.ShorthandPropertyAssignment) => {
    const node = ts.isPropertyAssignment(property) ? property.initializer : property.name;
    const [options] = evaluator.evaluate(property.parent, EMPTY_ENV);
    if (
      options.kind === "object" &&
      intervalsOf(options).some((interval) => interval.node === node && interval.polls)
    )
      untracedIntervals.push(node);
  };

  const refreshedQueries = (call: ts.CallExpression) => {
    const callee = unwrap(call.expression);
    const owner = ts.isPropertyAccessExpression(callee) ? unwrap(callee.expression) : callee;
    let declaration = evaluator.declarationOf(owner);
    while (declaration && ts.isBindingElement(declaration)) declaration = declaration.parent.parent;
    const source =
      declaration && ts.isVariableDeclaration(declaration) && declaration.initializer
        ? unwrap(declaration.initializer)
        : undefined;
    return source && ts.isCallExpression(source) ? queriesOfCall(source) : [];
  };

  const checkTimer = (timer: ts.CallExpression) => {
    const [callback] = timer.arguments;
    if (!callback) return;
    const functions = evaluator.functionsIn(callback, EMPTY_ENV);
    if (!functions.length && REFRESH_NAME.test(callback.getText()))
      report("timer", timer, [{ unresolved: "its timer repeats a function that was not found" }]);
    functions.forEach((fn) => {
      if (!fn.node.body || !isOwnCode(fn.node)) return;
      report(
        "timer",
        timer,
        readsIn(fn.node.body, evaluator.bind(fn, runtimeArguments(fn)), [fn.node], [])
      );
      walk(fn.node.body, (node) => {
        if (!ts.isCallExpression(node)) return;
        const name = calleeName(node) ?? "";
        if (REFRESH_BY_KEY.has(name)) {
          report("timer", timer, [{ unresolved: "its timer refreshes queries by key" }]);
          return;
        }
        if (!/^refetch/.test(name)) return;
        const queries = refreshedQueries(node);
        report(
          "timer",
          timer,
          queries.length
            ? queries.flatMap(({ options, node: query }) => readsOfOptions(options, query))
            : [{ unresolved: "its timer refetches a query that was not found" }]
        );
      });
    });
  };

  files
    .filter((file) => !DEMO_FILE.test(file) && SCANNED.test(readText(file)))
    .forEach((file) =>
      walk(sourceFile(file), (node) => {
        if (ts.isCallExpression(node)) {
          if (isQueryCall(node)) checkDefinition(node);
          else if (calleeName(node) === "setInterval") checkTimer(node);
          else if (HOOK_NAME.test(calleeName(node) ?? "")) checkHookCall(node);
        } else if (
          (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
          node.name.getText() === "refetchInterval"
        )
          noteInterval(node);
      })
    );
  untracedIntervals
    .filter((node) => !traced.has(node))
    .forEach((node) =>
      report("polls", node, [{ unresolved: "the query that uses its interval was not found" }])
    );
  return reads;
};
