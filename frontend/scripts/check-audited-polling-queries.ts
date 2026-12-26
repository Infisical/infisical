import path from "node:path";
import * as ts from "typescript/unstable/ast";
import type { Project } from "typescript/unstable/sync";

import {
  calleeName,
  checkError,
  EMPTY_ENV,
  type Env,
  Evaluator,
  type FindImplementations,
  type FunctionValue,
  isFunctionNode,
  isSignature,
  type ObjectValue,
  type Parts,
  runtimeArguments,
  textOf,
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
const HOOK_NAME = /^use[A-Z]/;
const COMPONENT_NAME = /^[A-Z]/;
const SCANNED = /\buse[A-Z]\w*[(<]|queryOptions|refetchInterval|setInterval/i;
/** A demo adapter answers from fixtures. */
const DEMO_FILE = /\/demo[\w-]*\.tsx?$/;
const MAX_REQUEST_DEPTH = 8;
const MAX_HOOK_DEPTH = 6;

/** How a read repeats. It may poll when a component takes the interval from a prop, since JSX is not followed. */
export type PollMode = "polls" | "may poll" | "repeats on a timer";

export type PolledRead = {
  mode: PollMode;
  file: string;
  /** The names around the query, such as `useGetPkiSync` or `secretsLive.useSecretSync`. */
  query: string;
  line: number;
  /** Where it starts in the file, which tells two identical polls apart. */
  position: number;
  /** An unresolved reason names no identifier, because it is part of the baseline and must survive a rename. */
  request: { method: ReadMethod; url: Parts } | { unresolved: string };
};

type Request = PolledRead["request"];

/** What a function does besides the requests that can be read from it. */
type Trail = {
  /** Calls that could not be followed. */
  opaque: ts.Node[];
  /** Set for a timer, whose callback can also repeat a read by refetching its query. */
  refetched?: ts.Node[];
  /** Calls to code of ours that need no following, such as a state setter. */
  others: ts.Node[];
};

/** Whether a call only runs in a branch that also stops the timer, so it runs once. */
const stopsTimer = (call: ts.Node) => {
  for (let node = call; node.parent && !isFunctionNode(node); node = node.parent)
    if (ts.isIfStatement(node.parent) && node.parent.thenStatement === node)
      if (/\bclearInterval\(/.test(node.getText())) return true;
  return false;
};

const isQueryCall = (node: ts.Node) =>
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
    .filter((file) => !DEMO_FILE.test(file))
    .sort();

  const sourceFile = (file: string) => {
    const source = project.program.getSourceFile(file);
    if (!source) throw checkError(`${file} is not in the frontend program.`);
    return source;
  };

  /** What the live modules define, by folder and name. */
  const liveMembers = new Map<string, ts.Node[]>();
  files
    .filter((file) => /\/live[\w-]*\.tsx?$/.test(file))
    .forEach((file) =>
      walk(sourceFile(file), (node) => {
        if (ts.isObjectLiteralElementLike(node) && !ts.isSpreadAssignment(node)) {
          const key = `${path.dirname(file)} ${node.name.getText()}`;
          liveMembers.set(key, [...(liveMembers.get(key) ?? []), node]);
        }
        return !isFunctionNode(node);
      })
    );

  // A page calls the adapter's contract; the request is made by the live module beside it.
  const liveImplementations: FindImplementations = (from, declaration) => {
    const { fileName } = declaration.getSourceFile();
    if (!isSignature(declaration) || !/\/contract[\w-]*\.ts$/.test(fileName)) return [];
    const members =
      liveMembers.get(`${path.dirname(fileName)} ${declaration.name.getText()}`) ?? [];
    return members.flatMap((member) => from.evaluateDeclaration(member, EMPTY_ENV, member));
  };

  const evaluator = new Evaluator(project, liveImplementations);

  const isOwnCode = (node: ts.Node | undefined) =>
    Boolean(node?.getSourceFile().fileName.startsWith(sourceRoot));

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

  /** Whether a value is the `refetch` of a query result, under any local name. */
  const isRefetch = (value: ts.Node) => {
    const name = ts.isBindingElement(value) ? (value.propertyName ?? value.name) : value;
    return /(?:^|\.)refetch\w*$/.test(name?.getText() ?? "");
  };

  /** Whether a fetch signs in as nobody, such as a download from storage: every audited route needs a signed-in caller. */
  const isAnonymous = (init: ts.Expression | undefined, env: Env) =>
    Boolean(init) &&
    evaluator
      .evaluate(init!, env)
      .every(
        (value) =>
          value.kind === "object" &&
          !value.props.has("headers") &&
          !value.props.has("...") &&
          evaluator
            .property(value, "credentials", init!)
            .every((credentials) => textOf(credentials) === "omit")
      );

  const readsIn = (root: ts.Node, env: Env, stack: readonly ts.Node[], trail: Trail): Request[] => {
    const requests: Request[] = [];
    walk(root, (node) => {
      if (!ts.isCallExpression(node) || (trail.refetched && stopsTimer(node))) return;
      const callee = unwrap(node.expression);
      const name = calleeName(node);
      const [first, second] = node.arguments;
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
        if (isAnonymous(second, env)) return;
        requests.push(
          ...evaluator
            .evaluate(first, env)
            .map((value) => ({ method: "GET" as const, url: evaluator.toParts(value, first) }))
        );
        return;
      }
      if (trail.refetched && REFRESH_BY_KEY.has(name ?? "")) {
        requests.push({ unresolved: "its timer refreshes queries by key" });
        return;
      }
      const callees = evaluator.evaluate(node.expression, env);
      callees.forEach((value) => {
        if (value.kind === "function") {
          if (!value.node.body || !isOwnCode(value.node) || stack.includes(value.node)) return;
          if (stack.length >= MAX_REQUEST_DEPTH) trail.opaque.push(node);
          else
            requests.push(
              ...readsIn(
                value.node.body,
                evaluator.bind(value, evaluator.argumentsOf(node, env)),
                [...stack, value.node],
                trail
              )
            );
          return;
        }
        if ("node" in value && trail.refetched && isRefetch(value.node)) {
          trail.refetched.push(value.node);
          return;
        }
        const target = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
        const declaration = evaluator.declarationOf(target);
        const isOurs = !declaration || isOwnCode(declaration);
        const isHidden =
          value.kind === "caller" ||
          (value.kind === "unknown" && declaration && isSignature(declaration));
        // A ref gets its function wherever it is assigned. Another library method, such as `ids.join`, reads nothing.
        const isUnread =
          target.getText() === "current" ? value.kind !== "unknown" : isHidden && isOurs;
        if (isUnread) trail.opaque.push(node);
        else if (isOwnCode(declaration)) trail.others.push(node);
      });
    });
    return requests;
  };

  const readsOfFunction = (fn: FunctionValue): Request[] => {
    if (!fn.node.body) return [];
    const trail: Trail = { opaque: [], others: [] };
    const env = evaluator.bind(fn, runtimeArguments(fn));
    const requests = readsIn(fn.node.body, env, [fn.node], trail);
    if (trail.opaque.length)
      requests.push({ unresolved: "its queryFn calls a function its caller supplies" });
    return requests;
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

  /** The queries that code creates, directly or through hooks. */
  const queriesIn = (root: ts.Node, env: Env, depth = 0) => {
    const found: { options: ObjectValue; node: ts.CallExpression }[] = [];
    walk(root, (node) => {
      if (!ts.isCallExpression(node)) return;
      if (isQueryCall(node))
        optionsOf(node, env).forEach((options) => {
          if (options.kind === "object") found.push({ options, node });
        });
      else if (depth <= MAX_HOOK_DEPTH && HOOK_NAME.test(calleeName(node) ?? ""))
        evaluator.functionsIn(node.expression, env).forEach((fn) => {
          if (!fn.node.body || !isOwnCode(fn.node)) return;
          const inner = evaluator.bind(fn, evaluator.argumentsOf(node, env));
          found.push(...queriesIn(fn.node.body, inner, depth + 1));
        });
    });
    return found;
  };

  const reads: PolledRead[] = [];
  const report = (
    mode: PollMode,
    at: ts.Node,
    requests: readonly Request[],
    query = nameOf(at)
  ) => {
    const source = at.getSourceFile();
    const file = path.relative(repoRoot, source.fileName);
    const position = at.getStart();
    const line = source.getLineAndCharacterOfPosition(position).line + 1;
    requests.forEach((request) => reads.push({ mode, file, query, line, position, request }));
  };

  /** Intervals whose query was found. Any other interval in the source is reported as unresolved. */
  const traced = new Set<ts.Node>();
  const accepting = new Map<ts.Node, boolean>();

  const acceptsInterval = (fn: FunctionValue) => {
    const known = accepting.get(fn.node);
    if (known !== undefined) return known;
    const args = fn.node.parameters.map((node): Value[] => [{ kind: "caller", node }]);
    const accepts = queriesIn(fn.node.body ?? fn.node, evaluator.bind(fn, args)).some(
      ({ options }) => intervalsOf(options).some(({ fromCaller }) => fromCaller)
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
        report("may poll", call, readsOfOptions(options, call));
    });

  const checkHookCall = (call: ts.CallExpression) => {
    if (!call.arguments.length) return;
    const args = evaluator.argumentsOf(call, EMPTY_ENV);
    const passed = args
      .flat()
      .flatMap((value) => (value.kind === "object" ? intervalsOf(value) : []))
      .filter(({ polls }) => polls);
    const hooks = evaluator
      .functionsIn(call.expression, EMPTY_ENV)
      .filter(({ node }) => isOwnCode(node));
    if (!passed.length && !hooks.some(acceptsInterval)) return;
    passed.forEach(({ node }) => traced.add(node));

    const polls = (options: Value) =>
      options.kind === "object" && intervalsOf(options).some((interval) => interval.polls);
    const queries = queriesIn(call, EMPTY_ENV);
    // Without an interval in the options, a query that polls by itself is reported where it is defined.
    const polled = queries.filter(
      ({ options, node }) =>
        polls(options) && (passed.length || !optionsOf(node, EMPTY_ENV).some(polls))
    );
    const isFromProp = !polled.length && !passed.length;
    if (isFromProp && !isSetByProps(call)) return;
    const asked = queries.filter(({ options }) =>
      intervalsOf(options).some(({ fromCaller }) => fromCaller)
    );
    const requests = (isFromProp ? asked : polled).flatMap(({ options, node }) =>
      readsOfOptions(options, node)
    );
    if (passed.length && !polled.length)
      requests.push({ unresolved: "the query of the hook it gives an interval was not found" });
    const own = passed.find(({ node }) => node.getSourceFile() === call.getSourceFile());
    const name = `${nameOf(call)} > ${calleeName(call)}`;
    report(isFromProp ? "may poll" : "polls", own?.node ?? call, requests, name);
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

  const refetchedQueries = (refetch: ts.Node) => {
    let declaration: ts.Node | undefined = ts.isPropertyAccessExpression(refetch)
      ? evaluator.declarationOf(unwrap(refetch.expression))
      : refetch;
    while (declaration && ts.isBindingElement(declaration)) declaration = declaration.parent.parent;
    const source =
      declaration && ts.isVariableDeclaration(declaration) && declaration.initializer
        ? unwrap(declaration.initializer)
        : undefined;
    return source && ts.isCallExpression(source) ? queriesIn(source, EMPTY_ENV) : [];
  };

  const UNREAD_TIMER: Request = { unresolved: "its timer runs a function that was not found" };

  /** What a timer repeats, and whether part of it could not be followed. */
  const timerReads = (timer: ts.CallExpression, env: Env) => {
    const [callback] = timer.arguments;
    const refetched: ts.Node[] = [];
    const trail: Trail = { opaque: [], refetched, others: [] };
    const requests = evaluator.evaluate(callback, env).flatMap((value) => {
      if (value.kind === "function") {
        if (!value.node.body || !isOwnCode(value.node)) return [];
        const inner = evaluator.bind(value, runtimeArguments(value));
        return readsIn(value.node.body, inner, [value.node], trail);
      }
      if ("node" in value && isRefetch(value.node)) refetched.push(value.node);
      else trail.opaque.push(callback);
      return [];
    });
    refetched.forEach((refetch) => {
      const queries = refetchedQueries(refetch);
      if (!queries.length) {
        trail.opaque.push(refetch);
        requests.push(UNREAD_TIMER);
      }
      queries.forEach(({ options, node }) => requests.push(...readsOfOptions(options, node)));
    });
    const isPartial = trail.opaque.length > 0;
    // A timer often calls back once it is done, so a callback only matters when calling it is all the timer does.
    if (isPartial && !requests.length && !trail.others.length) requests.push(UNREAD_TIMER);
    return { requests, isPartial };
  };

  /** Functions such as `useInterval`, whose timer runs a function that their caller passes. */
  const timerHosts: { name: string; timer: ts.CallExpression; requests: Request[] }[] = [];

  const checkTimer = (timer: ts.CallExpression) => {
    if (!timer.arguments.length) return;
    const { requests, isPartial } = timerReads(timer, EMPTY_ENV);
    const [name] = nameOf(timer).split(".");
    const isHost = isPartial && !COMPONENT_NAME.test(name);
    if (isHost) timerHosts.push({ name, timer, requests });
    else report("repeats on a timer", timer, requests);
  };

  const checkTimerHost = ({ name, timer, requests }: (typeof timerHosts)[number]) => {
    let isCalled = false;
    const check = (call: ts.Node) => {
      if (!ts.isCallExpression(call) || calleeName(call) !== name) return;
      evaluator.functionsIn(call.expression, EMPTY_ENV).forEach((fn) => {
        if (fn.node.getSourceFile() !== timer.getSourceFile()) return;
        isCalled = true;
        const env = evaluator.bind(fn, evaluator.argumentsOf(call, EMPTY_ENV));
        report(
          "repeats on a timer",
          call,
          timerReads(timer, env).requests,
          `${nameOf(call)} > ${name}`
        );
      });
    };
    files
      .filter((file) => readText(file).includes(`${name}(`))
      .forEach((file) => walk(sourceFile(file), check));
    if (!isCalled) report("repeats on a timer", timer, requests);
  };

  files
    .filter((file) => SCANNED.test(readText(file)))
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
  timerHosts.forEach(checkTimerHost);
  untracedIntervals
    .filter((node) => !traced.has(node))
    .forEach((node) =>
      report("polls", node, [{ unresolved: "the query that uses its interval was not found" }])
    );
  return reads;
};
