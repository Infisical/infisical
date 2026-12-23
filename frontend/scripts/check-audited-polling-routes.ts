import {
  isCallExpression,
  isForOfStatement,
  isIdentifier,
  isInterfaceDeclaration,
  isObjectLiteralExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isPropertySignatureDeclaration,
  isShorthandPropertyAssignment,
  isSpreadAssignment,
  isVariableDeclarationList
} from "typescript/unstable/ast";
import type { CallExpression, Node, ObjectLiteralExpression } from "typescript/unstable/ast";
import type { Project } from "typescript/unstable/sync";

import {
  calleeName,
  EMPTY_ENV,
  type Env,
  Evaluator,
  type FindImplementations,
  type FunctionValue,
  isFunctionNode,
  joinParts,
  type Parts,
  textOf,
  unwrap,
  type Value,
  walk
} from "./check-audited-polling-eval";

const ROUTES_FILE = "src/server/routes/api-routes.ts";
const ROUTES_FUNCTION = "registerApiRoutes";
const SERVICES_FILE = "src/@types/fastify.d.ts";
const SERVICES_INTERFACE = "FastifyServices";

const AUDIT_WRITERS = new Set(["createAuditLog", "createCollapsedAuditLog"]);
const AUDIT_RECORDERS = new Set(["record", "recordResolved"]);
const MAX_HANDLER_DEPTH = 12;

/** Some reads are sent as POST because their filters do not fit in a URL. */
export const READ_METHODS = ["GET", "POST"] as const;
export type ReadMethod = (typeof READ_METHODS)[number];

export type ReadRoute = {
  method: ReadMethod;
  /** The full path as segments: `:name` for a parameter, `*` for the rest. */
  segments: readonly string[];
  /** Where the handler is, as `src/file.ts:line`. */
  source: string;
  /** The events the handler records on a successful read. */
  auditEvents: () => readonly string[];
};

const isAuditWrite = (call: CallExpression) => {
  const name = calleeName(call);
  if (!name) return false;
  if (AUDIT_WRITERS.has(name)) return true;
  const callee = unwrap(call.expression);
  return (
    AUDIT_RECORDERS.has(name) &&
    isPropertyAccessExpression(callee) &&
    /audit/i.test(callee.expression.getText())
  );
};

/** Every GET and POST route the API registers, found by following the registration code from its entry point. */
export const collectReadRoutes = (project: Project, backendRoot: string) => {
  const routes: ReadRoute[] = [];
  const problems: { file: string; line: number; reason: string }[] = [];
  const auditEvents = new Map<Node, readonly string[]>();
  const services = new Map<string, Node>();

  const servicesFile = project.program.getSourceFile(`${backendRoot}/${SERVICES_FILE}`);
  if (servicesFile)
    walk(servicesFile, (node) => {
      if (!isInterfaceDeclaration(node) || node.name.text !== SERVICES_INTERFACE) return;
      node.members.forEach((member) => {
        if (isPropertySignatureDeclaration(member))
          services.set(member.name.getText(), member.type);
      });
    });

  // `server.services` is typed by augmenting fastify, which CI does not install for this check.
  const serviceMethod: FindImplementations = (evaluator, _declaration, access) => {
    if (!isPropertyAccessExpression(access)) return [];
    const service = access.expression.getText().match(/\.services\.(\w+)$/)?.[1];
    const typeNode = service && services.get(service);
    if (!typeNode) return [];
    const { checker } = project;
    const type = checker.getTypeAtLocation(typeNode);
    const method = type && checker.getPropertyOfType(type, access.name.text);
    const found = evaluator.declarationOfSymbol(method);
    return found && found !== access ? [found] : [];
  };
  const evaluator = new Evaluator(project, serviceMethod);

  const locate = (node: Node) => {
    const source = node.getSourceFile();
    return {
      file: source.fileName.slice(backendRoot.length + 1),
      line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1
    };
  };

  const eventsIn = (root: Node, env: Env, depth: number, seen: Set<Node>): string[] => {
    const events: string[] = [];
    walk(root, (node) => {
      if (!isCallExpression(node)) return;
      if (isAuditWrite(node)) {
        const [recorded] = evaluator.argumentsOf(node, env).slice(-1);
        const types = (recorded ?? [])
          .flatMap((value) => evaluator.property(value, "event", node))
          .flatMap((event) => evaluator.property(event, "type", node))
          .flatMap((type) => (type.kind === "string" ? [type.enumMember ?? textOf(type)] : []))
          .filter((type) => type !== undefined);
        events.push(...(types.length ? types : ["an audit event"]));
        return;
      }
      if (depth >= MAX_HANDLER_DEPTH) return;
      evaluator.calledFunctions(node, env).forEach((fn) => {
        if (seen.has(fn.node) || !fn.node.body) return;
        seen.add(fn.node);
        events.push(
          ...eventsIn(
            fn.node.body,
            evaluator.bind(fn, evaluator.argumentsOf(node, env)),
            depth + 1,
            seen
          )
        );
      });
    });
    return events;
  };

  const addRoute = (
    method: ReadMethod,
    prefix: Parts,
    url: Value,
    urlNode: Node,
    handler: Node,
    env: Env
  ) => {
    const path = joinParts(prefix, evaluator.toParts(url, urlNode))
      .map((part) => (typeof part === "string" ? part : `:${part.hole}`))
      .join("");
    const at = locate(handler);
    routes.push({
      method,
      segments: path.split("/").filter(Boolean),
      source: `${at.file}:${at.line}`,
      auditEvents: () => {
        const known = auditEvents.get(handler);
        if (known) return known;
        const events = [...new Set(eventsIn(handler, env, 0, new Set()))].sort();
        auditEvents.set(handler, events);
        return events;
      }
    });
  };

  const addRouteObject = (server: Value, options: ObjectLiteralExpression, env: Env) => {
    if (server.kind !== "server") return;
    const [value] = evaluator.evaluate(options, env);
    const methods = evaluator
      .property(value, "method", options)
      .flatMap((method) => (method.kind === "array" ? method.items : [method]))
      .map(textOf);
    const named = (name: string) =>
      options.properties.find(
        (property) => !isSpreadAssignment(property) && property.name.getText() === name
      ) ?? options;
    const handler = named("handler");
    const url = named("url");
    evaluator
      .property(value, "url", options)
      .forEach((path) =>
        READ_METHODS.filter((method) => methods.includes(method)).forEach((method) =>
          addRoute(method, server.prefix, path, url, handler, env)
        )
      );
  };

  /** Whether an argument is a server, or an object that holds one. */
  const serverIn = (node: Node, env: Env): boolean => {
    const carriesServer = (value: Value): boolean =>
      value.kind === "server" ||
      (value.kind === "object" &&
        [...value.props.values()]
          .flat()
          .some((lazy) =>
            "values" in lazy ? lazy.values.some(carriesServer) : serverIn(lazy.node, lazy.env)
          ));
    const target = unwrap(node);
    if (isIdentifier(target)) return evaluator.evaluate(target, env).some(carriesServer);
    if (isCallExpression(target)) return calleeName(target) === "withRoutePrefix";
    if (isObjectLiteralExpression(target))
      return target.properties.some((property) => {
        if (isShorthandPropertyAssignment(property)) return serverIn(property.name, env);
        return isPropertyAssignment(property) && serverIn(property.initializer, env);
      });
    return false;
  };

  const enter = (fn: FunctionValue, args: readonly (readonly Value[])[]) =>
    fn.node.body ? [{ body: fn.node.body, env: evaluator.bind(fn, args) }] : [];

  const execute = (root: Node, env: Env) => {
    const run = (fn: FunctionValue, args: readonly (readonly Value[])[]) =>
      enter(fn, args).forEach(({ body, env: inner }) => execute(body, inner));

    walk(root, (node) => {
      if (isFunctionNode(node)) return false;
      if (isForOfStatement(node) && isVariableDeclarationList(node.initializer)) {
        const [variable] = node.initializer.declarations;
        const lists = evaluator.evaluate(node.expression, env);
        lists.forEach((list) => {
          if (list.kind !== "array") {
            problems.push({
              ...locate(node),
              reason: "registers routes in a loop over a list this check cannot read"
            });
            return;
          }
          list.items.forEach((item) => execute(node.statement, new Map(env).set(variable, [item])));
        });
        return false;
      }
      if (!isCallExpression(node)) return undefined;
      const callee = unwrap(node.expression);
      const name = calleeName(node);
      const [first, second] = node.arguments;
      if (isPropertyAccessExpression(callee) && serverIn(callee.expression, env)) {
        const servers = evaluator.evaluate(callee.expression, env);
        servers.forEach((server) => {
          if (server.kind !== "server" || !first) return;
          if (name === "route" && isObjectLiteralExpression(first))
            addRouteObject(server, first, env);
          else if ((name === "get" || name === "post") && node.arguments.length > 1) {
            const method = name === "get" ? "GET" : "POST";
            const handler = node.arguments[node.arguments.length - 1];
            evaluator
              .evaluate(first, env)
              .forEach((url) => addRoute(method, server.prefix, url, first, handler, env));
          } else if (name === "register") {
            const options = second ? evaluator.evaluate(second, env) : [];
            const prefixes = options
              .flatMap((option) => evaluator.property(option, "prefix", node))
              .filter((prefix) => prefix.kind === "string");
            const plugins = evaluator.functionsIn(first, env);
            plugins.forEach((plugin) =>
              (prefixes.length ? prefixes.map((prefix) => prefix.parts) : [[]]).forEach((prefix) =>
                run(plugin, [
                  [{ kind: "server", prefix: joinParts(server.prefix, prefix) }],
                  options
                ])
              )
            );
          }
        });
        return false;
      }
      if (
        isPropertyAccessExpression(callee) &&
        (name === "map" || name === "forEach") &&
        first &&
        isFunctionNode(unwrap(first))
      ) {
        const lists = evaluator.evaluate(callee.expression, env);
        evaluator.functionsIn(first, env).forEach((fn) =>
          lists.forEach((list) => {
            if (list.kind === "array") list.items.forEach((item) => run(fn, [[item]]));
          })
        );
        return false;
      }
      if (node.arguments.some((argument) => serverIn(argument, env))) {
        evaluator
          .calledFunctions(node, env)
          .forEach((fn) => run(fn, evaluator.argumentsOf(node, env)));
        return false;
      }
      return undefined;
    });
  };

  const entryFile = project.program.getSourceFile(`${backendRoot}/${ROUTES_FILE}`);
  let entry: Node | undefined;
  if (entryFile)
    walk(entryFile, (node) => {
      if (!entry && isIdentifier(node) && node.text === ROUTES_FUNCTION) entry = node;
      return !entry;
    });
  const [start] = entry ? evaluator.functionsIn(entry, EMPTY_ENV) : [];
  if (!start)
    throw new Error(
      `${ROUTES_FUNCTION} was not found in backend/${ROUTES_FILE}. If route registration moved, update ROUTES_FILE in frontend/scripts/check-audited-polling-routes.ts.`
    );
  enter(start, [[{ kind: "server", prefix: [] }]]).forEach(({ body, env }) => execute(body, env));
  return { routes, problems };
};
