import * as ts from "typescript/unstable/ast";
import { SymbolFlags } from "typescript/unstable/sync";
import type { Project, Symbol as TsSymbol } from "typescript/unstable/sync";

/** A failure with a known cause, whose message says what to do. */
export const checkError = (message: string) =>
  Object.assign(new Error(message), { name: "CheckError" });

export type FunctionNode =
  | ts.ArrowFunction
  | ts.FunctionExpression
  | ts.FunctionDeclaration
  | ts.MethodDeclaration;

/** A part of a string that is only known when the code runs, with its possible values when its type lists them. */
export type Hole = { hole: string; options?: readonly string[] };
export type Parts = readonly (string | Hole)[];

export type Env = ReadonlyMap<ts.Node, readonly Value[]>;
/** A property's value, evaluated when something reads it. */
export type Lazy = { node: ts.Node; env: Env } | { values: readonly Value[]; node: ts.Node };

export type ObjectValue = { kind: "object"; props: ReadonlyMap<string, readonly Lazy[]> };
export type FunctionValue = { kind: "function"; node: FunctionNode; env: Env };

/** What an expression can evaluate to without running it. An expression has one value per branch. */
export type Value =
  | { kind: "string"; parts: Parts; enumMember?: string }
  | { kind: "literal"; value: number | boolean | null | undefined }
  | ObjectValue
  | { kind: "array"; items: readonly Value[] }
  | FunctionValue
  /** A Fastify server, with the prefix its routes are registered under. */
  | { kind: "server"; prefix: Parts }
  /** Chosen by whoever calls the function under analysis. */
  | { kind: "caller"; node: ts.Node }
  | { kind: "unknown"; node: ts.Node };

const MAX_VALUES = 64;
const MAX_CALL_DEPTH = 24;
const MAX_NESTING = 200;

export const EMPTY_ENV: Env = new Map();

export const isFunctionNode = (node: ts.Node): node is FunctionNode =>
  ts.isArrowFunction(node) ||
  ts.isFunctionExpression(node) ||
  ts.isFunctionDeclaration(node) ||
  ts.isMethodDeclaration(node);

/** A member that a type declares, whose code is somewhere else. */
export const isSignature = (
  node: ts.Node
): node is ts.PropertySignatureDeclaration | ts.MethodSignatureDeclaration =>
  ts.isPropertySignatureDeclaration(node) || ts.isMethodSignatureDeclaration(node);

export const unwrap = (node: ts.Node): ts.Node => {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isAwaitExpression(current)
  )
    current = current.expression;
  return current;
};

/** The last name of a call's target: `get` for both `get()` and `client.get()`. */
export const calleeName = (call: ts.CallExpression) => {
  const callee = unwrap(call.expression);
  if (ts.isIdentifier(callee)) return callee.text;
  return ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
};

/** Visits every node below and including `root`; returning false skips a node's children. */
export const walk = (root: ts.Node, visit: (node: ts.Node) => boolean | void) => {
  if (visit(root) === false) return;
  root.forEachChild((child) => {
    walk(child, visit);
  });
};

export const textOf = (value: Value) =>
  value.kind === "string" && value.parts.every((part) => typeof part === "string")
    ? value.parts.join("")
    : undefined;

export const joinParts = (left: Parts, right: Parts): Parts => {
  const last = left.at(-1);
  const [first, ...rest] = right;
  return typeof last === "string" && typeof first === "string"
    ? [...left.slice(0, -1), last + first, ...rest]
    : [...left, ...right];
};

const isNullish = (value: Value) =>
  value.kind === "literal" && (value.value === null || value.value === undefined);
const isFalsy = (value: Value) =>
  (value.kind === "literal" && !value.value) || textOf(value) === "";
const UNDEFINED: Value = { kind: "literal", value: undefined };

/** Finds what the types alone cannot reach, such as the live side of an adapter. */
export type FindImplementations = (
  evaluator: Evaluator,
  declaration: ts.Node,
  access: ts.Node
) => readonly Value[];

/** Arguments for a function that a library calls, so their values are never in the source. */
export const runtimeArguments = (fn: FunctionValue): Value[][] =>
  fn.node.parameters.map((node) => [{ kind: "unknown", node }]);

export class Evaluator {
  private readonly symbols = new Map<ts.Node, ts.Node | undefined>();
  private readonly active = new Map<FunctionNode, number>();
  private depth = 0;
  private nesting = 0;

  constructor(
    readonly project: Project,
    private readonly findImplementations: FindImplementations
  ) {}

  private resolveSymbol(node: ts.Node): TsSymbol | undefined {
    const { checker } = this.project;
    const symbol =
      node.parent && ts.isShorthandPropertyAssignment(node.parent)
        ? checker.getShorthandAssignmentValueSymbol(node.parent)
        : checker.getSymbolAtLocation(node);
    // oxlint-disable-next-line no-bitwise
    const isAlias = symbol && (symbol.flags & SymbolFlags.Alias) !== 0;
    return isAlias ? checker.getAliasedSymbol(symbol) : symbol;
  }

  declarationOfSymbol(symbol: TsSymbol | undefined): ts.Node | undefined {
    return (symbol?.valueDeclaration ?? symbol?.declarations[0])?.resolve(this.project);
  }

  /** The node that declares what a name refers to, through imports and re-exports. */
  declarationOf(name: ts.Node): ts.Node | undefined {
    if (!this.symbols.has(name))
      this.symbols.set(name, this.declarationOfSymbol(this.resolveSymbol(name)));
    return this.symbols.get(name);
  }

  /** Whether the type of a spread value lets its author set `name`. */
  typeAllows(node: ts.Node, name: string) {
    const type = this.project.checker.getTypeAtLocation(node);
    if (!type) return false;
    const { checker } = this.project;
    const present = checker.getNonNullableType(type) ?? type;
    const branches = present.isUnionType() ? (present.getTypes() ?? [present]) : [present];
    return branches.some((branch) => {
      const property = checker.getPropertyOfType(branch, name);
      if (!property) return false;
      const propertyType = checker.getTypeOfSymbol(property);
      return !propertyType || checker.typeToString(propertyType) !== "undefined";
    });
  }

  private hole(node: ts.Node): Hole {
    const name =
      node
        .getText()
        .replace(/\?\./g, ".")
        .match(/([A-Za-z_$][\w$]*)\W*$/)?.[1] ?? "value";
    const type = this.project.checker.getTypeAtLocation(node);
    const members = (type?.isUnionType() ? type.getTypes() : type && [type]) ?? [];
    const options = members.flatMap((member) =>
      member.isStringLiteralType() ? [String(member.value)] : []
    );
    return members.length && options.length === members.length
      ? { hole: name, options }
      : { hole: name };
  }

  /** Reads a value as text, leaving a hole where the code decides it at run time. */
  toParts(value: Value, node: ts.Node): Parts {
    if (value.kind === "string") return value.parts;
    if (value.kind === "literal") return [String(value.value)];
    return [this.hole(node)];
  }

  force(lazy: Lazy): readonly Value[] {
    return "values" in lazy ? lazy.values : this.evaluate(lazy.node, lazy.env);
  }

  property(value: Value, name: string, node: ts.Node): readonly Value[] {
    if (value.kind === "object")
      return (
        value.props.get(name)?.flatMap((lazy) => this.force(lazy)) ??
        (value.props.has("...") ? [{ kind: "caller", node }] : [UNDEFINED])
      );
    if (value.kind === "caller") return [{ kind: "caller", node }];
    if (isNullish(value)) return [UNDEFINED];
    return [{ kind: "unknown", node }];
  }

  private propertyName(name: ts.PropertyName, env: Env): string | undefined {
    if (ts.isComputedPropertyName(name)) {
      const [value] = this.evaluate(name.expression, env);
      return value && textOf(value);
    }
    return "text" in name ? String(name.text) : undefined;
  }

  private evaluateObject(node: ts.ObjectLiteralExpression, env: Env): ObjectValue {
    const props = new Map<string, readonly Lazy[]>();
    const addMaybe = (name: string, lazies: readonly Lazy[]) =>
      props.set(name, [...(props.get(name) ?? []), ...lazies]);
    node.properties.forEach((property) => {
      if (ts.isSpreadAssignment(property)) {
        const values = this.evaluate(property.expression, env);
        values.forEach((value) => {
          if (value.kind === "object") {
            value.props.forEach((lazies, name) => {
              if (values.length === 1 && name !== "...") props.set(name, lazies);
              else addMaybe(name, lazies);
            });
          } else if (value.kind === "caller" || value.kind === "unknown") {
            const open: Lazy = {
              node: property,
              values: [{ kind: value.kind, node: property.expression }]
            };
            addMaybe("...", [open]);
            ["queryFn", "refetchInterval"].forEach((name) => {
              if (this.typeAllows(property.expression, name)) addMaybe(name, [open]);
            });
          }
        });
        return;
      }
      const name = property.name && this.propertyName(property.name, env);
      if (name === undefined) return;
      if (ts.isPropertyAssignment(property)) props.set(name, [{ node: property.initializer, env }]);
      else if (ts.isShorthandPropertyAssignment(property))
        props.set(name, [{ node: property.name, env }]);
      else if (ts.isMethodDeclaration(property))
        props.set(name, [{ node: property, values: [{ kind: "function", node: property, env }] }]);
    });
    return { kind: "object", props };
  }

  private evaluateBinding(element: ts.BindingElement, env: Env): readonly Value[] {
    const pattern = element.parent as ts.BindingPattern;
    const owner = pattern.parent;
    const source = ts.isBindingElement(owner)
      ? this.evaluateBinding(owner, env)
      : this.evaluateDeclaration(owner, env, owner);
    if (element.dotDotDotToken) {
      const taken = pattern.elements.map((sibling) =>
        ts.isBindingElement(sibling) ? (sibling.propertyName ?? sibling.name)?.getText() : ""
      );
      return source.map((value) => {
        if (value.kind !== "object") return value;
        const rest = [...value.props].filter(([name]) => !taken.includes(name));
        return { kind: "object", props: new Map(rest) };
      });
    }
    const values =
      pattern.kind === ts.SyntaxKind.ArrayBindingPattern
        ? source.map((value): Value => {
            const index = pattern.elements.findIndex((sibling) => sibling === element);
            return value.kind === "array"
              ? (value.items[index] ?? UNDEFINED)
              : { kind: value.kind === "caller" ? "caller" : "unknown", node: element };
          })
        : source.flatMap((value) =>
            this.property(value, (element.propertyName ?? element.name)?.getText() ?? "", element)
          );
    if (!element.initializer) return values;
    const known = values.filter(
      (value) => !(value.kind === "literal" && value.value === undefined)
    );
    const settled = known.length === values.length && known.every((v) => v.kind !== "caller");
    return settled ? known : [...known, ...this.evaluate(element.initializer, env)];
  }

  evaluateDeclaration(declaration: ts.Node, env: Env, access: ts.Node): readonly Value[] {
    const bound = env.get(declaration);
    if (bound) return bound;
    if (isFunctionNode(declaration)) return [{ kind: "function", node: declaration, env }];
    if (ts.isVariableDeclaration(declaration) || ts.isPropertyDeclaration(declaration))
      return declaration.initializer
        ? this.evaluate(declaration.initializer, env)
        : [{ kind: "unknown", node: access }];
    if (ts.isParameterDeclaration(declaration))
      return [
        { kind: "caller", node: access },
        ...(declaration.initializer ? this.evaluate(declaration.initializer, env) : [])
      ];
    if (ts.isBindingElement(declaration)) return this.evaluateBinding(declaration, env);
    if (ts.isPropertyAssignment(declaration)) return this.evaluate(declaration.initializer, env);
    if (ts.isShorthandPropertyAssignment(declaration)) return this.evaluate(declaration.name, env);
    if (ts.isEnumMember(declaration)) {
      const [value] = declaration.initializer ? this.evaluate(declaration.initializer, env) : [];
      return value?.kind === "string"
        ? [{ ...value, enumMember: declaration.name.getText() }]
        : [{ kind: "unknown", node: access }];
    }
    const implementations = this.findImplementations(this, declaration, access);
    return implementations.length ? implementations : [{ kind: "unknown", node: access }];
  }

  private evaluateMember(node: ts.Node, object: ts.Node, name: string, env: Env): readonly Value[] {
    const known = this.evaluate(object, env).flatMap((value) => {
      const [first, ...rest] = this.property(value, name, node);
      return first && !(value.kind === "unknown" && first.kind === "unknown")
        ? [first, ...rest]
        : [];
    });
    if (known.length && known.some((value) => value.kind !== "caller")) return known;
    const declaration = this.declarationOf(ts.isPropertyAccessExpression(node) ? node.name : node);
    if (declaration) {
      const values = this.evaluateDeclaration(declaration, EMPTY_ENV, node);
      if (values.some((value) => value.kind !== "unknown")) return values;
    } else {
      const implementations = this.findImplementations(this, node, node);
      if (implementations.length) return implementations;
    }
    return known.length ? known : [{ kind: "unknown", node }];
  }

  private evaluateBuiltIn(node: ts.CallExpression, env: Env): readonly Value[] | undefined {
    const callee = unwrap(node.expression);
    const name = calleeName(node);
    const [first, second] = node.arguments;
    if (ts.isPropertyAccessExpression(callee)) {
      const target = callee.expression.getText();
      if (target === "Object" && first && (name === "entries" || name === "values")) {
        return this.evaluate(first, env).map((value): Value => {
          if (value.kind !== "object" || value.props.has("...")) return { kind: "unknown", node };
          return {
            kind: "array",
            items: [...value.props].flatMap(([key, lazies]) =>
              lazies
                .flatMap((lazy) => this.force(lazy))
                .map((item): Value =>
                  name === "values"
                    ? item
                    : { kind: "array", items: [{ kind: "string", parts: [key] }, item] }
                )
            )
          };
        });
      }
      if ((name === "map" || name === "flatMap") && first) {
        const mappers = this.functionsIn(first, env);
        if (!mappers.length) return undefined;
        return this.evaluate(callee.expression, env).map((list) => ({
          kind: "array",
          items: (list.kind === "array"
            ? list.items
            : [{ kind: "unknown", node: callee.expression } as const]
          ).flatMap((item) => mappers.flatMap((mapper) => this.call(mapper, [[item]])))
        }));
      }
      return undefined;
    }
    if (name === "withRoutePrefix" && first && second)
      return this.evaluate(first, env).flatMap((server) =>
        server.kind === "server"
          ? this.evaluate(second, env).map((prefix): Value => ({
              kind: "server",
              prefix: joinParts(server.prefix, this.toParts(prefix, second))
            }))
          : [{ kind: "unknown", node }]
      );
    if (
      (name === "queryOptions" || name === "infiniteQueryOptions" || name === "useCallback") &&
      first
    )
      return this.evaluate(first, env);
    if ((name === "encodeURIComponent" || name === "String") && first)
      return this.evaluate(first, env).map((value) =>
        value.kind === "string" ? value : { kind: "string", parts: this.toParts(value, first) }
      );
    if (name === "useRef") {
      const current: Lazy = first
        ? { node: first, env }
        : { node, values: [{ kind: "literal", value: undefined }] };
      return [{ kind: "object", props: new Map([["current", [current]]]) }];
    }
    if (name === "useMemo" && first)
      return this.functionsIn(first, env).flatMap((fn) => this.call(fn, []));
    return undefined;
  }

  /** The functions an expression can be, when the source shows them. */
  functionsIn(node: ts.Node, env: Env): FunctionValue[] {
    return this.evaluate(node, env).filter((value) => value.kind === "function");
  }

  argumentsOf(node: ts.CallExpression, env: Env): Value[][] {
    return node.arguments.map((argument) => [
      ...this.evaluate(ts.isSpreadElement(argument) ? argument.expression : argument, env)
    ]);
  }

  bind(fn: FunctionValue, args: readonly (readonly Value[])[]): Env {
    const env = new Map(fn.env);
    fn.node.parameters.forEach((parameter: ts.ParameterDeclaration, index: number) => {
      const given = args[index]?.some((v) => v.kind !== "literal" || v.value !== undefined)
        ? args[index]
        : undefined;
      env.set(
        parameter,
        given ??
          (parameter.initializer ? this.evaluate(parameter.initializer, fn.env) : [UNDEFINED])
      );
    });
    return env;
  }

  /** What a function can return for these arguments. */
  call(fn: FunctionValue, args: readonly (readonly Value[])[]): readonly Value[] {
    const running = this.active.get(fn.node) ?? 0;
    if (running > 1 || this.depth > MAX_CALL_DEPTH || !fn.node.body)
      return [{ kind: "unknown", node: fn.node }];
    this.active.set(fn.node, running + 1);
    this.depth += 1;
    try {
      const env = this.bind(fn, args);
      const body = fn.node.body as ts.Expression | ts.Block;
      if (!ts.isBlock(body)) return this.evaluate(body, env);
      const returned: Value[] = [];
      walk(body, (node) => {
        if (isFunctionNode(node)) return false;
        if (ts.isReturnStatement(node))
          returned.push(...(node.expression ? this.evaluate(node.expression, env) : [UNDEFINED]));
        return undefined;
      });
      return returned.slice(0, MAX_VALUES);
    } finally {
      this.active.set(fn.node, running);
      this.depth -= 1;
    }
  }

  evaluate(expression: ts.Node, env: Env): readonly Value[] {
    const node = unwrap(expression);
    if (this.nesting > MAX_NESTING) return [{ kind: "unknown", node }];
    this.nesting += 1;
    try {
      return this.evaluateNode(node, env);
    } finally {
      this.nesting -= 1;
    }
  }

  /** Every left value followed by every right one, as text. */
  private concat(
    lefts: readonly Value[],
    rights: readonly Value[],
    leftNode: ts.Node,
    rightNode: ts.Node,
    end = ""
  ) {
    return lefts
      .flatMap((left) =>
        rights.map((right): Value => {
          const parts = joinParts(this.toParts(left, leftNode), this.toParts(right, rightNode));
          return { kind: "string", parts: joinParts(parts, [end]) };
        })
      )
      .slice(0, MAX_VALUES);
  }

  private evaluateNode(node: ts.Node, env: Env): readonly Value[] {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
      return [{ kind: "string", parts: [node.text] }];
    if (ts.isNumericLiteral(node)) return [{ kind: "literal", value: Number(node.text) }];
    if (node.kind === ts.SyntaxKind.TrueKeyword) return [{ kind: "literal", value: true }];
    if (node.kind === ts.SyntaxKind.FalseKeyword) return [{ kind: "literal", value: false }];
    if (node.kind === ts.SyntaxKind.NullKeyword) return [{ kind: "literal", value: null }];
    if (ts.isIdentifier(node)) {
      const declaration = node.text === "undefined" ? undefined : this.declarationOf(node);
      if (declaration) return this.evaluateDeclaration(declaration, env, node);
      return [node.text === "undefined" ? UNDEFINED : { kind: "unknown", node }];
    }
    if (isFunctionNode(node)) return [{ kind: "function", node, env }];
    if (ts.isObjectLiteralExpression(node)) return [this.evaluateObject(node, env)];
    if (ts.isArrayLiteralExpression(node))
      return [
        {
          kind: "array",
          items: node.elements.flatMap((element): readonly Value[] => {
            if (ts.isOmittedExpression(element)) return [UNDEFINED];
            if (!ts.isSpreadElement(element)) return this.evaluate(element, env).slice(0, 1);
            return this.evaluate(element.expression, env).flatMap((value) =>
              value.kind === "array" ? value.items : [value]
            );
          })
        }
      ];
    if (ts.isTemplateExpression(node))
      return node.templateSpans.reduce<readonly Value[]>(
        (texts, { expression, literal }) =>
          this.concat(texts, this.evaluate(expression, env), node, expression, literal.text),
        [{ kind: "string", parts: [node.head.text] }]
      );
    if (ts.isConditionalExpression(node))
      return [...this.evaluate(node.whenTrue, env), ...this.evaluate(node.whenFalse, env)];
    if (ts.isBinaryExpression(node)) {
      const operator = node.operatorToken.kind;
      if (
        operator === ts.SyntaxKind.QuestionQuestionToken ||
        operator === ts.SyntaxKind.BarBarToken ||
        operator === ts.SyntaxKind.AmpersandAmpersandToken
      ) {
        const left = this.evaluate(node.left, env);
        if (operator === ts.SyntaxKind.AmpersandAmpersandToken)
          return left.length && left.every(isFalsy)
            ? left
            : [UNDEFINED, ...this.evaluate(node.right, env)];
        const skips = operator === ts.SyntaxKind.QuestionQuestionToken ? isNullish : isFalsy;
        const kept = left.filter((value) => !skips(value));
        const settled =
          kept.length === left.length &&
          kept.every((value) => value.kind !== "caller" && value.kind !== "unknown");
        return settled ? kept : [...kept, ...this.evaluate(node.right, env)];
      }
      if (operator === ts.SyntaxKind.PlusToken) {
        const left = this.evaluate(node.left, env);
        const right = this.evaluate(node.right, env);
        if ([...left, ...right].some((value) => value.kind === "string"))
          return this.concat(left, right, node.left, node.right);
      }
      return [{ kind: "unknown", node }];
    }
    if (ts.isPropertyAccessExpression(node))
      return this.evaluateMember(node, node.expression, node.name.text, env);
    if (ts.isElementAccessExpression(node)) {
      const keys = this.evaluate(node.argumentExpression, env);
      const key = keys.length === 1 ? textOf(keys[0]) : undefined;
      if (key !== undefined) return this.evaluateMember(node, node.expression, key, env);
      const entries = this.evaluate(node.expression, env).flatMap((value) =>
        value.kind === "object" && !value.props.has("...")
          ? [...value.props.values()].flat().flatMap((lazy) => this.force(lazy))
          : []
      );
      return entries.length && entries.length <= MAX_VALUES ? entries : [{ kind: "unknown", node }];
    }
    if (ts.isCallExpression(node)) {
      const builtIn = this.evaluateBuiltIn(node, env);
      if (builtIn) return builtIn;
      const callees = this.evaluate(node.expression, env);
      const values = callees.flatMap((callee): readonly Value[] => {
        if (callee.kind === "function") return this.call(callee, this.argumentsOf(node, env));
        return callee.kind === "caller" ? [{ kind: "caller", node }] : [];
      });
      return values.length ? values : [{ kind: "unknown", node }];
    }
    return [{ kind: "unknown", node }];
  }
}
