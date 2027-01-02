package template

// A Handlebars template parses into a Program: a list of statements, matching the node types of
// handlebars.parse so validation can make the same decisions as the TypeScript code.

type statement interface{ statementType() string }

// program is the body of a template or of one branch of a block.
type program struct {
	body        []statement
	blockParams []string
}

type contentStatement struct{ value string }

type commentStatement struct{}

// mustacheStatement is {{expr}}, {{{expr}}} or {{&expr}}.
type mustacheStatement struct {
	expr    *callExpr
	escaped bool
}

// blockStatement is {{#helper ...}}program{{else}}inverse{{/helper}}; {{^helper}} has only inverse.
type blockStatement struct {
	expr    *callExpr
	program *program
	inverse *program
}

type partialStatement struct{ name string }

func (*contentStatement) statementType() string  { return "ContentStatement" }
func (*commentStatement) statementType() string  { return "CommentStatement" }
func (*mustacheStatement) statementType() string { return "MustacheStatement" }
func (*blockStatement) statementType() string    { return "BlockStatement" }
func (*partialStatement) statementType() string  { return "PartialStatement" }

// expr is a path, a literal or a parenthesised sub-expression.
type expr interface{}

type pathExpr struct {
	original string
	// data is true for @-paths such as @index and @root.name.
	data bool
	// depth counts leading ../ segments.
	depth int
	// scoped is true for paths starting with this or ./, which never name a helper.
	scoped bool
	parts  []string
}

type literalExpr struct {
	value any
	// kind is the Handlebars node type, e.g. StringLiteral.
	kind string
}

// callExpr is a path or literal followed by parameters and hash pairs.
type callExpr struct {
	callee expr
	params []expr
	hash   []hashPair
}

type hashPair struct {
	key   string
	value expr
}
