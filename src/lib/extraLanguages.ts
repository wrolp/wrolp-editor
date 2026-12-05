import type * as Monaco from "monaco-editor"

/**
 * Languages Monaco does not ship, registered so a fence in the Markdown preview (and the
 * editor's language picker) can paint them. The tokenizers are deliberately shallow — a
 * colour for keywords, types, strings, numbers and comments is what a fence needs; a full
 * parser belongs to a language service, not to a preview.
 *
 * Token names stay on the ones every theme defines (`keyword`, `string`, `comment`,
 * `number`, `type`, `variable`, ...), which is what lets the `vs` and `vs-dark` schemes
 * paint them without a mapping table of their own.
 */
export function registerExtraLanguages(monaco: typeof Monaco) {
  const { languages } = monaco

  const define = (
    id: string,
    aliases: string[],
    extensions: string[],
    language: Monaco.languages.IMonarchLanguage
  ) => {
    languages.register({ id, aliases, extensions })
    languages.setMonarchTokensProvider(id, language)
  }

  /** A word that is a keyword in this table and plain text everywhere else. */
  const word = { cases: { "@keywords": "keyword", "@default": "" } }

  define("fish", ["Fish", "fish"], [".fish"], {
    defaultToken: "",
    tokenPostfix: ".fish",
    keywords: [
      "if",
      "else",
      "end",
      "for",
      "while",
      "function",
      "set",
      "switch",
      "case",
      "and",
      "or",
      "not",
      "in",
      "begin",
      "return",
      "break",
      "continue"
    ],
    tokenizer: {
      root: [
        [/#.*$/, "comment"],
        [/\$[A-Za-z_]\w*/, "variable"],
        [/\b\d+(?:\.\d+)?\b/, "number"],
        [/"([^"\\]|\\.)*"/, "string"],
        [/'([^'\\]|\\.)*'/, "string"],
        [/[A-Za-z_][\w-]*/, word],
        [/[|&;<>()]/, "operator"]
      ]
    }
  })

  define("json5", ["JSON5", "json5"], [".json5"], {
    defaultToken: "",
    tokenPostfix: ".json5",
    tokenizer: {
      root: [
        [/\/\/.*$/, "comment"],
        [/\/\*/, "comment", "@comment"],
        [/"([^"\\]|\\.)*"/, "string"],
        [/'([^'\\]|\\.)*'/, "string"],
        [/[A-Za-z_$][\w$]*(?=\s*:)/, "type"],
        [/\b(?:true|false|null|Infinity|NaN)\b/, "keyword"],
        [/0[xX][0-9a-fA-F]+/, "number"],
        [/[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/, "number"],
        [/[{}[\],:]/, "delimiter"]
      ],
      comment: [
        [/[^*/]+/, "comment"],
        [/\*\//, "comment", "@pop"],
        [/[*/]/, "comment"]
      ]
    }
  })

  define("haskell", ["Haskell", "haskell", "hs"], [".hs"], {
    defaultToken: "",
    tokenPostfix: ".haskell",
    keywords: [
      "module",
      "where",
      "import",
      "qualified",
      "as",
      "hiding",
      "data",
      "type",
      "newtype",
      "class",
      "instance",
      "deriving",
      "do",
      "let",
      "in",
      "case",
      "of",
      "if",
      "then",
      "else",
      "infixl",
      "infixr",
      "foreign",
      "default",
      "forall"
    ],
    tokenizer: {
      root: [
        [/--.*$/, "comment"],
        [/\{-/, "comment", "@comment"],
        [/\b\d+(?:\.\d+)?\b/, "number"],
        [/"([^"\\]|\\.)*"/, "string"],
        [/'(?:[^'\\]|\\.)'/, "string"],
        [/[A-Z][\w']*/, "type"],
        [/[a-z_][\w']*/, word],
        [/[!#$%&*+./<=>?@\\^|~-]+/, "operator"],
        [/[(){}\[\],;]/, "delimiter"]
      ],
      comment: [
        [/[^{-]+/, "comment"],
        [/\{-/, "comment", "@push"],
        [/\}-/, "comment", "@pop"],
        [/[{-]/, "comment"]
      ]
    }
  })

  define("erlang", ["Erlang", "erlang"], [".erl", ".hrl"], {
    defaultToken: "",
    tokenPostfix: ".erlang",
    keywords: [
      "after",
      "begin",
      "case",
      "try",
      "cond",
      "catch",
      "andalso",
      "orelse",
      "band",
      "bnot",
      "bor",
      "bsl",
      "bsr",
      "bxor",
      "div",
      "fun",
      "if",
      "let",
      "of",
      "receive",
      "rem",
      "throw",
      "when",
      "end",
      "maybe",
      "else"
    ],
    tokenizer: {
      root: [
        [/%.*$/, "comment"],
        [/"([^"\\]|\\.)*"/, "string"],
        [/'([^'\\]|\\.)*'/, "string"],
        [/\b\d+(?:\.\d+)?\b/, "number"],
        [/[A-Z_][\w@]*/, "variable"],
        [/[a-z][\w@]*/, word],
        [/->|<-|=<|>=|==|\/=|[+\-*/<>,;]/, "operator"]
      ]
    }
  })

  define("ocaml", ["OCaml", "ocaml"], [".ml", ".mli"], {
    defaultToken: "",
    tokenPostfix: ".ocaml",
    keywords: [
      "and",
      "as",
      "assert",
      "begin",
      "class",
      "constraint",
      "do",
      "done",
      "downto",
      "else",
      "end",
      "exception",
      "external",
      "false",
      "for",
      "fun",
      "function",
      "functor",
      "if",
      "in",
      "include",
      "inherit",
      "initializer",
      "lazy",
      "let",
      "match",
      "method",
      "module",
      "mutable",
      "new",
      "object",
      "of",
      "open",
      "private",
      "rec",
      "sig",
      "struct",
      "then",
      "to",
      "true",
      "try",
      "type",
      "val",
      "virtual",
      "when",
      "while",
      "with"
    ],
    tokenizer: {
      root: [
        [/\(\*/, "comment", "@comment"],
        [/"([^"\\]|\\.)*"/, "string"],
        [/'[^'\\]'/, "string"],
        [/\b\d+(?:\.\d+)?\b/, "number"],
        [/\b[A-Z]\w*/, "type"],
        [/[a-z_]\w*/, word],
        [/[=<>|:&+\-*/@^~!?%]+/, "operator"]
      ],
      comment: [
        [/[^(*]+/, "comment"],
        [/\(\*/, "comment", "@push"],
        [/\*\)/, "comment", "@pop"],
        [/[(*]/, "comment"]
      ]
    }
  })

  define("matlab", ["MATLAB", "matlab"], [".m"], {
    defaultToken: "",
    tokenPostfix: ".matlab",
    keywords: [
      "break",
      "case",
      "catch",
      "classdef",
      "continue",
      "else",
      "elseif",
      "end",
      "for",
      "function",
      "global",
      "if",
      "otherwise",
      "parfor",
      "persistent",
      "return",
      "spmd",
      "switch",
      "try",
      "while"
    ],
    tokenizer: {
      root: [
        [/%.*$/, "comment"],
        [/'[^'\n]*'/, "string"],
        [/"(?:[^"\\]|\\.)*"/, "string"],
        [/\b\d+(?:\.\d+)?\b/, "number"],
        [/[A-Za-z]\w*/, word],
        [/[=<>~&|+\-*/\\^.:@]+/, "operator"]
      ]
    }
  })

  define("makefile", ["Makefile", "makefile", "make", "mk"], [".mk", ".mak"], {
    defaultToken: "",
    tokenPostfix: ".makefile",
    tokenizer: {
      root: [
        [/^\t.*/, ""],
        [/#.*$/, "comment"],
        [/\$[({][^)}]*[)}]/, "variable.predefined"],
        [/\$[@<^*?%]/, "variable.predefined"],
        [/^\s*[^:=\s][^:=]*:/, "type"],
        [/^\s*[A-Za-z_][\w.-]*\s*[:+?]?=/, "variable"],
        [/"(?:[^"\\]|\\.)*"/, "string"]
      ]
    }
  })

  define("cmake", ["CMake", "cmake"], [".cmake"], {
    defaultToken: "",
    tokenPostfix: ".cmake",
    tokenizer: {
      root: [
        [/#.*$/, "comment"],
        [/\$\{[^}]*\}/, "variable.predefined"],
        [/^\s*[A-Za-z_]\w*(?=\s*\()/, "keyword"],
        [/"(?:[^"\\]|\\.)*"/, "string"],
        [/\b\d+(?:\.\d+)*\b/, "number"],
        [/[()]/, "delimiter"]
      ]
    }
  })

  define("diff", ["Diff", "diff", "patch"], [".diff", ".patch"], {
    defaultToken: "",
    tokenPostfix: ".diff",
    tokenizer: {
      root: [
        [/^diff .*$|^index .*$|^new file.*$|^deleted file.*$/, "comment"],
        [/^--- .*$|^\+\+\+ .*$/, "comment"],
        [/^@@.*@@.*$/, "type"],
        [/^\+.*$/, "string"],
        [/^-.*$/, "invalid"],
        [/^\\.*$/, "comment"]
      ]
    }
  })

  define("http", ["HTTP", "http"], [".http"], {
    defaultToken: "",
    tokenPostfix: ".http",
    tokenizer: {
      root: [
        [/^#.*$|^\/\/.*$/, "comment"],
        [
          /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|TRACE|CONNECT)\b/,
          "keyword"
        ],
        [/^HTTP\/\d(?:\.\d)?\s+\d{3}.*$/, "number"],
        [/^[A-Za-z][\w-]*(?=:)/, "attribute.name"],
        [/:\s*.*$/, "attribute.value"]
      ]
    }
  })

  define("tex", ["TeX", "tex", "latex", "LaTeX"], [".tex", ".ltx"], {
    defaultToken: "",
    tokenPostfix: ".tex",
    tokenizer: {
      root: [
        [/%.*$/, "comment"],
        [/\$\$/, "string", "@displaymath"],
        [/\$/, "string", "@math"],
        [/\\[A-Za-z@]+\*?/, "keyword"],
        [/\\./, "keyword"],
        [/[{}]/, "delimiter"],
        [/\[[^\]]*\]/, "attribute.value"],
        [/\b\d+(?:\.\d+)?\b/, "number"]
      ],
      math: [
        [/\$/, "string", "@pop"],
        [/[^$]+/, "string"]
      ],
      displaymath: [
        [/\$\$/, "string", "@pop"],
        [/[^$]+/, "string"]
      ]
    }
  })

  define("zig", ["Zig", "zig"], [".zig"], {
    defaultToken: "",
    tokenPostfix: ".zig",
    keywords: [
      "const",
      "var",
      "fn",
      "return",
      "if",
      "else",
      "while",
      "for",
      "switch",
      "break",
      "continue",
      "struct",
      "enum",
      "union",
      "error",
      "defer",
      "try",
      "catch",
      "async",
      "await",
      "suspend",
      "resume",
      "test",
      "comptime",
      "inline",
      "export",
      "extern",
      "pub",
      "usingnamespace",
      "and",
      "or",
      "orelse",
      "asm",
      "nosuspend",
      "noalias",
      "align",
      "linksection",
      "callconv",
      "threadlocal",
      "volatile",
      "allowzero",
      "anyframe",
      "anytype",
      "unreachable",
      "undefined",
      "null",
      "true",
      "false"
    ],
    tokenizer: {
      root: [
        [/\/\/.*$/, "comment"],
        [/^\s*\\\\.*$/, "string"],
        [/@[A-Za-z_]\w*/, "variable.predefined"],
        [/"(?:[^"\\]|\\.)*"/, "string"],
        [/'[^'\\]'/, "string"],
        [/\b\d[\w.]*\b/, "number"],
        [/[A-Za-z_]\w*/, word],
        [/[=!<>+\-*/%&|^~?]+/, "operator"]
      ]
    }
  })

  define("nim", ["Nim", "nim"], [".nim"], {
    defaultToken: "",
    tokenPostfix: ".nim",
    keywords: [
      "addr",
      "and",
      "as",
      "asm",
      "bind",
      "block",
      "break",
      "case",
      "cast",
      "concept",
      "const",
      "continue",
      "converter",
      "defer",
      "discard",
      "distinct",
      "div",
      "do",
      "elif",
      "else",
      "end",
      "enum",
      "except",
      "export",
      "finally",
      "for",
      "from",
      "func",
      "generic",
      "if",
      "import",
      "in",
      "include",
      "interface",
      "is",
      "isnot",
      "iterator",
      "let",
      "macro",
      "method",
      "mixin",
      "mod",
      "nil",
      "not",
      "notin",
      "object",
      "of",
      "or",
      "out",
      "proc",
      "ptr",
      "raise",
      "ref",
      "return",
      "shl",
      "shr",
      "static",
      "template",
      "try",
      "tuple",
      "type",
      "using",
      "var",
      "when",
      "while",
      "xor",
      "yield"
    ],
    tokenizer: {
      root: [
        [/#\[/, "comment", "@comment"],
        [/#.*$/, "comment"],
        [/[rR]?"(?:[^"\\]|\\.)*"/, "string"],
        [/\b\d[\w.']*\b/, "number"],
        [/\b[A-Z]\w*/, "type"],
        [/[a-z_]\w*/, word],
        [/[=+\-*/<>@$~&%!?^.:|]+/, "operator"]
      ],
      comment: [
        [/[^#\]]+/, "comment"],
        [/#\[/, "comment", "@push"],
        [/\]/, "comment", "@pop"],
        [/[#\]]/, "comment"]
      ]
    }
  })

  define("crystal", ["Crystal", "crystal", "cr"], [".cr"], {
    defaultToken: "",
    tokenPostfix: ".crystal",
    keywords: [
      "abstract",
      "alias",
      "annotation",
      "as",
      "asm",
      "begin",
      "break",
      "case",
      "class",
      "def",
      "do",
      "else",
      "elsif",
      "end",
      "ensure",
      "enum",
      "extend",
      "for",
      "fun",
      "if",
      "include",
      "instance_sizeof",
      "lib",
      "macro",
      "module",
      "next",
      "nil",
      "of",
      "out",
      "pointerof",
      "private",
      "protected",
      "require",
      "rescue",
      "return",
      "select",
      "self",
      "sizeof",
      "struct",
      "super",
      "then",
      "try",
      "type",
      "typeof",
      "uninitialized",
      "union",
      "unless",
      "until",
      "verbatim",
      "when",
      "while",
      "with",
      "yield"
    ],
    tokenizer: {
      root: [
        [/#.*$/, "comment"],
        [/"(?:[^"\\]|\\.)*"/, "string"],
        [/'[^'\\]'/, "string"],
        [/:[\w?!]+/, "constant"],
        [/\b\d[\d_]*(?:\.\d+)?\b/, "number"],
        [/\b[A-Z]\w*/, "type"],
        [/[a-z_]\w*[?!]?/, word],
        [/[=<>!+\-*/%&|^~]+/, "operator"]
      ]
    }
  })

  define("elm", ["Elm", "elm"], [".elm"], {
    defaultToken: "",
    tokenPostfix: ".elm",
    keywords: [
      "module",
      "exposing",
      "import",
      "as",
      "type",
      "alias",
      "port",
      "if",
      "then",
      "else",
      "case",
      "of",
      "let",
      "in",
      "infix",
      "infixl",
      "infixr",
      "where",
      "effect",
      "command",
      "subscription"
    ],
    tokenizer: {
      root: [
        [/--.*$/, "comment"],
        [/\{-/, "comment", "@comment"],
        [/\b\d+(?:\.\d+)?\b/, "number"],
        [/"""/, "string", "@triple"],
        [/"(?:[^"\\]|\\.)*"/, "string"],
        [/'[^'\\]'/, "string"],
        [/\b[A-Z]\w*/, "type"],
        [/[a-z_]\w*/, word],
        [/[=<>|:+\-*/&^%!]+/, "operator"]
      ],
      triple: [
        [/"""/, "string", "@pop"],
        [/[^"]+/, "string"],
        [/"/, "string"]
      ],
      comment: [
        [/[^{-]+/, "comment"],
        [/\{-/, "comment", "@push"],
        [/\}-/, "comment", "@pop"],
        [/[{-]/, "comment"]
      ]
    }
  })

  define("csv", ["CSV", "csv", "tsv"], [".csv", ".tsv"], {
    defaultToken: "",
    tokenPostfix: ".csv",
    tokenizer: {
      root: [
        [/"(?:[^"]|"")*"/, "string"],
        [/[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/, "number"],
        [/[,\t;]/, "delimiter"]
      ]
    }
  })

  define("log", ["Log", "log"], [".log"], {
    defaultToken: "",
    tokenPostfix: ".log",
    tokenizer: {
      root: [
        [/^#.*$/, "comment"],
        [
          /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?/,
          "number"
        ],
        [/\b(?:ERROR|FATAL|CRITICAL|PANIC)\b/, "invalid"],
        [/\b(?:WARN|WARNING)\b/, "keyword"],
        [/\b(?:INFO|NOTICE|DEBUG|TRACE)\b/, "type"],
        [/"(?:[^"\\]|\\.)*"/, "string"],
        [/\b\d+(?:\.\d+)?\b/, "number"]
      ]
    }
  })
}
