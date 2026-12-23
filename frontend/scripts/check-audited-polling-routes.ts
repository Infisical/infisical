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
  joinParts,
  type Lazy,
  type Parts,
  runtimeArguments,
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
const REGISTERING = new Set(["route", "register", "get", "post"]);
const SERVICE_CALL = /(?:[sS]ervice|\.services\.\w+)\??\.\w+$/;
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
  /** The events the handler records on a successful read, or undefined when its code could not be followed. */
  auditEvents: () => readonly string[] | undefined;
};

export type UnreadLoop = { file: string; line: number };

const isAuditWrite = (call: ts.CallExpression) => {
  const name = calleeName(call);
  if (!name) return false;
  if (AUDIT_WRITERS.has(name)) return true;
  const callee = unwrap(call.expression);
  return (
    AUDIT_RECORDERS.has(name) &&
    ts.isPropertyAccessExpression(callee) &&
    /audit/i.test(callee.expression.getText())
  );
};

/** Every GET and POST route the API registers, found by following the registration code from its entry point. */
export const collectReadRoutes = (
  project: Project,
  backendRoot: string,
  readText: (file: string) => string
) => {
  const routes: ReadRoute[] = [];
  /** Functions already followed to the end without finding an audit write. */
  const silent = new Set<ts.Node>();
  /** Handler bodies that call a service whose code was not found. */
  const unread = new Set<ts.Node>();
  const unreadLoops: UnreadLoop[] = [];
  const auditEvents = new Map<ts.Node, readonly string[] | undefined>();
  const services = new Map<string, ts.Node>();

  const servicesFile = project.program.getSourceFile(`${backendRoot}/${SERVICES_FILE}`);
  if (servicesFile)
    walk(servicesFile, (node) => {
      if (!ts.isPropertySignatureDeclaration(node)) return;
      if (ts.isInterfaceDeclaration(node.parent) && node.parent.name.text === SERVICES_INTERFACE)
        services.set(node.name.getText(), node.type);
    });
  if (!services.size)
    throw new Error(
      `${SERVICES_INTERFACE} was not found in backend/${SERVICES_FILE}, so audit events written in services would be missed. If it moved, update SERVICES_FILE in frontend/scripts/check-audited-polling-routes.ts.`
    );

  /** A service is typed by an interface that a class implements or a factory returns, so index files by its name. */
  const implementing = new Map<string, Set<string>>();
  project.rootFiles
    .filter((file) => file.startsWith(`${backendRoot}/src/`) && !file.endsWith(".test.ts"))
    .forEach((file) =>
      [...readText(file).matchAll(/\bimplements\s+([^{]+)\{|\):\s*(\w+)\s*=>/g)]
        .flatMap(([, implemented, returned]) => implemented?.match(/\w+/g) ?? [returned])
        .forEach((name) =>
          implementing.set(name, (implementing.get(name) ?? new Set<string>()).add(file))
        )
    );

  const implementationsOf = (evaluator: Evaluator, signature: ts.Node, name: string) => {
    let owner: ts.Node | undefined = signature.parent;
    while (owner && !ts.isInterfaceDeclaration(owner) && !ts.isTypeAliasDeclaration(owner))
      owner = owner.parent;
    const isOwner = (type: ts.Node) => evaluator.declarationOf(type) === owner;
    const found: Value[] = [];
    [...((owner && implementing.get(owner.name.text)) ?? [])].forEach((file) =>
      project.program.getSourceFile(file)?.forEachChild((statement) => {
        if (ts.isClassDeclaration(statement)) {
          const parents = statement.heritageClauses?.flatMap(({ types }) => [...types]) ?? [];
          if (!parents.some(({ expression }) => isOwner(expression))) return;
          statement.members
            .filter((member) => ts.isMethodDeclaration(member) || ts.isPropertyDeclaration(member))
            .filter((member) => member.name.getText() === name)
            .forEach((member) =>
              found.push(...evaluator.evaluateDeclaration(member, EMPTY_ENV, member))
            );
        } else if (ts.isVariableStatement(statement))
          statement.declarationList.declarations.forEach(({ initializer }) => {
            const factory = initializer && unwrap(initializer);
            if (!factory || !isFunctionNode(factory) || !factory.type) return;
            if (!ts.isTypeReferenceNode(factory.type) || !isOwner(factory.type.typeName)) return;
            const fn: FunctionValue = { kind: "function", node: factory, env: EMPTY_ENV };
            evaluator
              .call(fn, runtimeArguments(fn))
              .forEach((service) => found.push(...evaluator.property(service, name, factory)));
          });
      })
    );
    return found.filter((value) => value.kind === "function");
  };

  const findImplementations: FindImplementations = (evaluator, declaration, access) => {
    if (
      ts.isPropertySignatureDeclaration(declaration) ||
      ts.isMethodSignatureDeclaration(declaration)
    )
      return implementationsOf(evaluator, declaration, declaration.name.getText());
    // `server.services` is typed by augmenting fastify, which CI does not install for this check.
    if (!ts.isPropertyAccessExpression(access)) return [];
    const service = access.expression.getText().match(/\.services\.(\w+)$/)?.[1] ?? "";
    const typeNode = services.get(service);
    if (!typeNode) return [];
    const { checker } = project;
    const type = checker.getTypeAtLocation(typeNode);
    const method = type && checker.getPropertyOfType(type, access.name.text);
    const found = evaluator.declarationOfSymbol(method);
    return found && found !== declaration
      ? evaluator.evaluateDeclaration(found, EMPTY_ENV, access)
      : [];
  };
  const evaluator = new Evaluator(project, findImplementations);

  const locate = (node: ts.Node) => {
    const source = node.getSourceFile();
    return {
      file: source.fileName.slice(backendRoot.length + 1),
      line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1
    };
  };

  const enter = (fn: FunctionValue, args: readonly (readonly Value[])[]) =>
    fn.node.body ? [{ body: fn.node.body, env: evaluator.bind(fn, args) }] : [];

  const eventsIn = (root: ts.Node, env: Env, depth: number, seen: Set<ts.Node>): string[] => {
    const events: string[] = [];
    walk(root, (node) => {
      if (!ts.isCallExpression(node)) return;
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
      const called = evaluator.calledFunctions(node, env);
      if (!called.length && depth === 0 && SERVICE_CALL.test(node.expression.getText()))
        unread.add(root);
      called.forEach((fn) => {
        if (seen.has(fn.node) || silent.has(fn.node) || !fn.node.body) return;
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

  const handlerEvents = (handler: Lazy | undefined) => {
    if (!handler) return undefined;
    const bodies = evaluator
      .force(handler)
      .flatMap((value) => (value.kind === "function" ? enter(value, runtimeArguments(value)) : []));
    if (!bodies.length && "env" in handler) {
      // A library wrapper hides what it returns, but a handler written inside the call is still visible.
      walk(handler.node, (node) => {
        if (!isFunctionNode(node) || !node.body) return true;
        bodies.push({ body: node.body, env: handler.env });
        return false;
      });
    }
    const seen = new Set<ts.Node>();
    const events = bodies.flatMap(({ body, env }) => eventsIn(body, env, 0, seen));
    if (events.length) return [...new Set(events)];
    seen.forEach((node) => silent.add(node));
    return bodies.length && !bodies.some(({ body }) => unread.has(body)) ? [] : undefined;
  };

  const addRoute = (
    method: ReadMethod,
    prefix: Parts,
    url: Value,
    at: ts.Node,
    handler: Lazy | undefined
  ) => {
    const path = joinParts(prefix, evaluator.toParts(url, at))
      .map((part) => (typeof part === "string" ? part : `:${part.hole}`))
      .join("");
    const key = handler?.node ?? at;
    const { file, line } = locate(key);
    routes.push({
      method,
      segments: path.split("/").filter(Boolean),
      source: `${file}:${line}`,
      auditEvents: () => {
        if (!auditEvents.has(key)) auditEvents.set(key, handlerEvents(handler));
        return auditEvents.get(key);
      }
    });
  };

  const addRouteObject = (server: Value, options: ts.ObjectLiteralExpression, env: Env) => {
    if (server.kind !== "server") return;
    const [value] = evaluator.evaluate(options, env);
    if (value.kind !== "object") return;
    const methods = evaluator
      .property(value, "method", options)
      .flatMap((method) => (method.kind === "array" ? method.items : [method]))
      .map(textOf);
    evaluator
      .property(value, "url", options)
      .forEach((url) =>
        READ_METHODS.filter((method) => methods.includes(method)).forEach((method) =>
          addRoute(method, server.prefix, url, options, value.props.get("handler")?.[0])
        )
      );
  };

  /** Whether an argument is a server, or an object that holds one. */
  const serverIn = (node: ts.Node, env: Env): boolean => {
    const carriesServer = (value: Value): boolean =>
      value.kind === "server" ||
      (value.kind === "object" &&
        [...value.props.values()]
          .flat()
          .some((lazy) =>
            "values" in lazy ? lazy.values.some(carriesServer) : serverIn(lazy.node, lazy.env)
          ));
    const target = unwrap(node);
    if (ts.isIdentifier(target)) return evaluator.evaluate(target, env).some(carriesServer);
    if (ts.isCallExpression(target)) return calleeName(target) === "withRoutePrefix";
    if (ts.isObjectLiteralExpression(target))
      return target.properties.some((property) => {
        if (ts.isShorthandPropertyAssignment(property)) return serverIn(property.name, env);
        return ts.isPropertyAssignment(property) && serverIn(property.initializer, env);
      });
    return false;
  };

  const registersRoutes = (root: ts.Node, env: Env, seen: readonly ts.Node[] = []): boolean => {
    let registers = false;
    walk(root, (node) => {
      if (registers || !ts.isCallExpression(node)) return !registers;
      const callee = unwrap(node.expression);
      if (ts.isPropertyAccessExpression(callee) && serverIn(callee.expression, env))
        registers = REGISTERING.has(callee.name.text);
      else if (node.arguments.some((argument) => serverIn(argument, env))) {
        const called = evaluator.calledFunctions(node, env);
        // A router taken from the list itself cannot be read, so assume it registers routes.
        registers =
          !called.length ||
          called.some(
            (fn) =>
              !seen.includes(fn.node) &&
              enter(fn, evaluator.argumentsOf(node, env)).some((inner) =>
                registersRoutes(inner.body, inner.env, [...seen, fn.node])
              )
          );
      }
      return !registers;
    });
    return registers;
  };

  const execute = (root: ts.Node, env: Env) => {
    const run = (fn: FunctionValue, args: readonly (readonly Value[])[]) =>
      enter(fn, args).forEach(({ body, env: inner }) => execute(body, inner));
    const loop = (at: ts.Node, list: ts.Node, body: ts.Node, step: (item: Value) => void) =>
      evaluator.evaluate(list, env).forEach((value) => {
        if (value.kind === "array") value.items.forEach(step);
        else if (registersRoutes(body, env)) unreadLoops.push(locate(at));
      });

    walk(root, (node) => {
      if (isFunctionNode(node)) return false;
      if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)) {
        const [variable] = node.initializer.declarations;
        loop(node, node.expression, node.statement, (item) =>
          execute(node.statement, new Map(env).set(variable, [item]))
        );
        return false;
      }
      if (!ts.isCallExpression(node)) return undefined;
      const callee = unwrap(node.expression);
      const name = calleeName(node);
      const [first, second] = node.arguments;
      if (ts.isPropertyAccessExpression(callee) && serverIn(callee.expression, env)) {
        const servers = evaluator.evaluate(callee.expression, env);
        servers.forEach((server) => {
          if (server.kind !== "server" || !first) return;
          if (name === "route" && ts.isObjectLiteralExpression(first))
            addRouteObject(server, first, env);
          else if ((name === "get" || name === "post") && node.arguments.length > 1) {
            const method = name === "get" ? "GET" : "POST";
            const handler = node.arguments[node.arguments.length - 1];
            evaluator
              .evaluate(first, env)
              .forEach((url) =>
                addRoute(method, server.prefix, url, first, { node: handler, env })
              );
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
        ts.isPropertyAccessExpression(callee) &&
        (name === "map" || name === "forEach") &&
        first &&
        isFunctionNode(unwrap(first))
      ) {
        evaluator
          .functionsIn(first, env)
          .forEach((fn) => loop(node, callee.expression, first, (item) => run(fn, [[item]])));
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

  let entry: ts.Node | undefined;
  project.program.getSourceFile(`${backendRoot}/${ROUTES_FILE}`)?.forEachChild((statement) =>
    walk(statement, (node) => {
      if (!entry && ts.isIdentifier(node) && node.text === ROUTES_FUNCTION) entry = node;
    })
  );
  const [start] = entry ? evaluator.functionsIn(entry, EMPTY_ENV) : [];
  if (!start)
    throw new Error(
      `${ROUTES_FUNCTION} was not found in backend/${ROUTES_FILE}. If route registration moved, update ROUTES_FILE in frontend/scripts/check-audited-polling-routes.ts.`
    );
  const [, ...deps] = runtimeArguments(start);
  enter(start, [[{ kind: "server", prefix: [] }], ...deps]).forEach(({ body, env }) =>
    execute(body, env)
  );
  return { routes, unreadLoops };
};
