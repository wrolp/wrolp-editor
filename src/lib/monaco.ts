// Monaco is bundled locally: workers are inlined by Vite and the loader points at the
// local instance, so nothing is fetched from a CDN at runtime.
// monaco-editor's exports map is "./*" -> "./esm/vs/*.js", so subpaths must not carry
// the esm/vs prefix.
import { loader } from '@monaco-editor/react'
import * as monaco from 'monaco-editor'
// The defaults live in the language contribution; the `languages.typescript` namespace on
// the main entry is typed as deprecated and no longer carries them.
import {
  javascriptDefaults,
  typescriptDefaults
} from 'monaco-editor/languages/features/typescript/register'
import { registerExtraLanguages } from './extraLanguages'
import cssWorker from 'monaco-editor/language/css/css.worker?worker'
import editorWorker from 'monaco-editor/editor/editor.worker?worker'
import htmlWorker from 'monaco-editor/language/html/html.worker?worker'
import jsonWorker from 'monaco-editor/language/json/json.worker?worker'
import tsWorker from 'monaco-editor/language/typescript/ts.worker?worker'

declare global {
  interface Window {
    MonacoEnvironment?: {
      getWorker?: (workerId: string | undefined, label: string) => Worker
    }
  }
}

window.MonacoEnvironment = {
  getWorker(_workerId, label) {
    switch (label) {
      case 'json':
        return new jsonWorker()
      case 'css':
      case 'scss':
      case 'less':
        return new cssWorker()
      case 'html':
      case 'handlebars':
      case 'razor':
        return new htmlWorker()
      case 'typescript':
      case 'javascript':
        return new tsWorker()
      default:
        return new editorWorker()
    }
  }
}

loader.config({ monaco })

// The languages Monaco does not ship — the ones fences in a Markdown document keep asking
// for. Registered before anything builds a language table; see `extraLanguages.ts`.
registerExtraLanguages(monaco)

/**
 * Whether Monaco's TypeScript worker validates a buffer.
 *
 * The worker sees the one open file and nothing it imports: no project, no packages, no
 * tsconfig — so with validation on, every `import` is reported as an unresolved module and
 * the red marks are noise rather than a finding. Colouring is not part of validation and is
 * unaffected. Off until the setting asks for it.
 */
export function applyTypeScriptChecks(enabled: boolean) {
  const diagnostics = {
    noSemanticValidation: !enabled,
    noSyntaxValidation: !enabled
  }
  typescriptDefaults.setDiagnosticsOptions(diagnostics)
  javascriptDefaults.setDiagnosticsOptions(diagnostics)
}
applyTypeScriptChecks(false)

// JSON Lines is one JSON value per line, so it cannot borrow the `json` language id: that id is
// wired to Monaco's JSON language service, which parses the whole file as a single document and
// would flag every record after the first. A language of its own, tokenized line by line, keeps
// the JSON colours (`string.key.json` and friends are the names the JSON tokenizer emits) while
// letting each line stand on its own. The tokenizer holds no state across lines, which is what
// "one value per line" means.
monaco.languages.register({
  id: 'jsonl',
  extensions: ['.jsonl', '.ndjson'],
  aliases: ['JSON Lines', 'jsonl', 'ndjson'],
  mimetypes: ['application/x-ndjson']
})

monaco.languages.setLanguageConfiguration('jsonl', {
  wordPattern: /(-?\d*\.\d\w*)|([^\[\{\]\}\:\"\,\s]+)/g,
  // Line comments only: a block comment would be the one thing about JSONL that runs across
  // lines, and in a one-value-per-line format there is nothing for it to be about.
  comments: { lineComment: '//' },
  brackets: [
    ['{', '}'],
    ['[', ']']
  ],
  autoClosingPairs: [
    { open: '{', close: '}', notIn: ['string'] },
    { open: '[', close: ']', notIn: ['string'] },
    { open: '"', close: '"', notIn: ['string'] }
  ]
})

monaco.languages.setMonarchTokensProvider('jsonl', {
  // Empty on purpose: the names below are the JSON theme scopes themselves, not a
  // `jsonl`-suffixed copy of them, so the file looks exactly like a `.json` file.
  tokenPostfix: '',
  tokenizer: {
    root: [
      [/[ \t\r\n]+/, 'white'],
      [/\/\/.*$/, 'comment.line.json'],
      [/\{|\}/, 'delimiter.bracket.json'],
      [/\[|\]/, 'delimiter.array.json'],
      [/:/, 'delimiter.colon.json'],
      [/,/, 'delimiter.comma.json'],
      // A string followed by a colon is an object key; every other string is a value.
      [/"(?:[^"\\]|\\.)*"(?=\s*:)/, 'string.key.json'],
      [/"(?:[^"\\]|\\.)*"/, 'string.value.json'],
      [/-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][-+]?\d+)?/, 'number.json'],
      [/\b(?:true|false|null)\b/, 'keyword.json'],
      // An unterminated string colours to the end of its own line, not past it.
      [/"(?:[^"\\]|\\.)*$/, 'string.value.json']
    ]
  }
})

// An ignore file has no extension to read and no language service behind it: its whole syntax
// is a line comment, a leading `!` that re-includes a path, and the wildcards inside a path.
// Borrowing `ini` would colour none of that, so it gets a tokenizer of its own.
monaco.languages.register({
  id: 'ignore',
  filenames: [
    '.gitignore',
    '.dockerignore',
    '.npmignore',
    '.eslintignore',
    '.prettierignore',
    '.stylelintignore',
    '.vscodeignore',
    '.ignore'
  ],
  aliases: ['Ignore', 'ignore', 'gitignore'],
  mimetypes: ['text/x-ignore']
})

monaco.languages.setLanguageConfiguration('ignore', {
  comments: { lineComment: '#' },
  brackets: [['[', ']']],
  autoClosingPairs: [{ open: '[', close: ']' }]
})

monaco.languages.setMonarchTokensProvider('ignore', {
  defaultToken: '',
  tokenPostfix: '.ignore',
  tokenizer: {
    root: [
      // A `#` is a comment only where a line starts; inside a path it is part of the name.
      [/^[ \t]*#.*$/, 'comment'],
      [/[ \t]+/, 'white'],
      // The escape is tested before the wildcards, or `\*` would open a match.
      [/\\[^\r\n]/, 'string.escape'],
      // A leading `!` re-includes a path an earlier rule excluded.
      [/!/, 'keyword'],
      [/\*\*/, 'regexp'],
      [/[*?]/, 'regexp'],
      [/\[[^\]\r\n]*\]/, 'regexp'],
      [/\//, 'delimiter']
    ]
  }
})

// Dotenv: `KEY=value` lines, `#` comments, an optional `export`, and `${OTHER}` references to
// other entries. `ini` would paint it as sections and keys and lose the references, and there
// is no dotenv language in the bundle, so the shape is described here.
monaco.languages.register({
  id: 'dotenv',
  extensions: ['.env'],
  filenames: ['.env'],
  aliases: ['Dotenv', 'dotenv', 'env'],
  mimetypes: ['text/x-dotenv']
})

monaco.languages.setLanguageConfiguration('dotenv', {
  comments: { lineComment: '#' }
})

monaco.languages.setMonarchTokensProvider('dotenv', {
  defaultToken: '',
  tokenPostfix: '.dotenv',
  tokenizer: {
    root: [
      // `export KEY=value` is the shell-compatible spelling of the same assignment.
      [/^[ \t]*export(?=\s)/, 'keyword'],
      // A `#` starts a comment only at the start of a line...
      [/^[ \t]*#.*$/, 'comment'],
      [/[ \t]+/, 'white'],
      // ...and after whitespace; inside a value a `#` is part of it, as in a URL fragment.
      [/[ \t]#.*$/, 'comment'],
      // The name before the first `=` is the key.
      [/[A-Za-z_][A-Za-z0-9_.]*(?=\s*=)/, 'attribute.name'],
      [/=/, 'delimiter'],
      // A quoted value is one literal, escapes and all.
      [/"(?:[^"\\]|\\.)*"/, 'string'],
      [/'(?:[^'\\]|\\.)*'/, 'string'],
      // `${NAME}` and `$NAME` pull in another entry.
      [/\$\{[^}\r\n]*\}/, 'variable'],
      [/\$[A-Za-z_][A-Za-z0-9_]*/, 'variable'],
      [/[^\s"'$#]+/, ''],
      [/./, '']
    ]
  }
})

// Groovy, and therefore Gradle's build scripts: Monaco ships neither. The grammar is the
// Java-shaped core plus what Groovy adds — `def`, GStrings, triple-quoted strings, closures —
// and the identifiers that are not keywords stay at the default colour.
const GROOVY_KEYWORDS = [
  'abstract',
  'as',
  'assert',
  'boolean',
  'break',
  'byte',
  'case',
  'catch',
  'char',
  'class',
  'const',
  'continue',
  'def',
  'default',
  'do',
  'double',
  'else',
  'enum',
  'extends',
  'false',
  'final',
  'finally',
  'float',
  'for',
  'goto',
  'if',
  'implements',
  'import',
  'in',
  'instanceof',
  'int',
  'interface',
  'long',
  'native',
  'new',
  'null',
  'package',
  'private',
  'protected',
  'public',
  'return',
  'short',
  'static',
  'strictfp',
  'super',
  'switch',
  'synchronized',
  'this',
  'throw',
  'throws',
  'trait',
  'transient',
  'true',
  'try',
  'void',
  'volatile',
  'while'
]

monaco.languages.register({
  id: 'groovy',
  extensions: ['.groovy', '.gradle', '.gvy', '.gy', '.gsh'],
  aliases: ['Groovy', 'groovy', 'gradle'],
  mimetypes: ['text/x-groovy']
})

monaco.languages.setLanguageConfiguration('groovy', {
  comments: { lineComment: '//', blockComment: ['/*', '*/'] },
  brackets: [
    ['{', '}'],
    ['[', ']'],
    ['(', ')']
  ],
  autoClosingPairs: [
    { open: '{', close: '}' },
    { open: '[', close: ']' },
    { open: '(', close: ')' },
    { open: '"', close: '"', notIn: ['string', 'comment'] },
    { open: "'", close: "'", notIn: ['string', 'comment'] }
  ]
})

monaco.languages.setMonarchTokensProvider('groovy', {
  defaultToken: '',
  tokenPostfix: '.groovy',
  keywords: GROOVY_KEYWORDS,
  tokenizer: {
    root: [
      [/[ \t\r\n]+/, 'white'],
      [/\/\/.*$/, 'comment'],
      [/\/\*/, 'comment', '@comment'],
      [/"""/, 'string', '@tripleDouble'],
      [/'''/, 'string', '@tripleSingle'],
      [/"(?:[^"\\]|\\.)*"/, 'string'],
      [/'(?:[^'\\]|\\.)*'/, 'string'],
      [/\$\{[^}\r\n]*\}/, 'variable'],
      [/@[A-Za-z_][\w.]*/, 'annotation'],
      [
        /[A-Za-z_$][\w$]*/,
        { cases: { '@keywords': 'keyword', '@default': '' } }
      ],
      [/[0-9]+(?:\.[0-9]+)?[fFdDlL]?/, 'number'],
      [/[{}()\[\]]/, '@brackets'],
      [/[;,.]/, 'delimiter'],
      [/=/, 'operator']
    ],
    comment: [
      [/[^*/]+/, 'comment'],
      [/\/\*/, 'comment', '@push'],
      [/\*\//, 'comment', '@pop'],
      [/[*/]/, 'comment']
    ],
    tripleDouble: [
      [/[^"]+/, 'string'],
      [/"""/, 'string', '@pop'],
      [/"/, 'string']
    ],
    tripleSingle: [
      [/[^']+/, 'string'],
      [/'''/, 'string', '@pop'],
      [/'/, 'string']
    ]
  }
})

// Nginx configuration: Monaco has nothing for it either. Directives, blocks, variables and
// quoted values are the whole language; the directive names worth recognising are listed and
// anything else stays a plain word.
monaco.languages.register({
  id: 'nginx',
  extensions: ['.nginx'],
  aliases: ['Nginx', 'nginx'],
  mimetypes: ['text/x-nginx-conf']
})

monaco.languages.setLanguageConfiguration('nginx', {
  comments: { lineComment: '#' },
  brackets: [['{', '}']]
})

monaco.languages.setMonarchTokensProvider('nginx', {
  defaultToken: '',
  tokenPostfix: '.nginx',
  tokenizer: {
    root: [
      [/#.*$/, 'comment'],
      [/[ \t\r\n]+/, 'white'],
      [/\$[A-Za-z_][\w]*/, 'variable'],
      [/"(?:[^"\\]|\\.)*"/, 'string'],
      [/'(?:[^'\\]|\\.)*'/, 'string'],
      [/[{};]/, 'delimiter'],
      [
        /\b(?:server|location|upstream|http|events|stream|include|listen|server_name|root|alias|index|proxy_pass|proxy_set_header|try_files|return|rewrite|if|set|add_header|worker_processes|worker_connections|error_log|access_log|gzip|ssl_certificate|ssl_certificate_key|keepalive_timeout|client_max_body_size|map|types|default_type|sendfile|tcp_nopush|tcp_nodelay|resolver|charset|limit_req|limit_conn)\b/,
        'keyword'
      ],
      [/\b(?:on|off)\b/, 'keyword'],
      [/-?\d+(?:\.\d+)?[kKmMgG]?/, 'number'],
      [/[A-Za-z_][\w.-]*/, ''],
      [/./, '']
    ]
  }
})

// The editor draws its own right-click menu; the one Monaco command it still relies on is Paste,
// which has to read the Tauri clipboard. Imported for that side effect, after `monaco-editor`
// above so this registration is the one at the head of the command list.
import './editorMenu'

export default monaco
