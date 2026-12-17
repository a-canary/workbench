// Bash pre-pass for the write-lane hook (hooks/pre-write-lane.sh).
//
// The hook finds write targets with regexes over the raw command text, so text
// that cannot write still reads as a target: prose inside quoted arguments
// (`bd comments add X "files > 10KB"`), find predicates (`-prune -o -type f`),
// the -o of grep/ps/git, a heredoc body fed to cat, and `$VAR` targets whose
// VAR this same command set to a literal path. This pass lexes the command and
// rewrites ONLY text it can show is inert, plus those `$VAR` uses; the hook's
// extractors then run on the result. It drops words; the only text it adds is
// a `$VAR` value the shell itself would substitute there.
//
// Fail closed: any shape the lexer is not sure of (unterminated quote or
// heredoc, `case`, a function definition, `((`) makes neutralize() return the
// command unchanged — the hook's old behaviour.
// ponytail: a small lexer, not a full bash parser; repos-0qthg.4 replaces it.

import { homedir } from "node:os";

const PLAIN_WORD = /^[A-Za-z0-9_./:@%+,=-]+$/;
const NEUTRAL = "Q";

interface Word {
  start: number;
  end: number;
  raw: string;
  value: string; // quotes removed, escapes applied, substitutions kept verbatim
  quoted: boolean; // any quoting or escaping in it
  subst: boolean; // $( ... ), backtick or <( >( anywhere — it runs a command
  unquotedSpecial: boolean; // an unquoted $ { } * ? [ — expansion, brace or glob
}
type Tok =
  | { kind: "word"; w: Word; depth: number }
  | { kind: "op"; op: string; start: number; end: number; depth: number }
  | { kind: "redir"; op: string; start: number; end: number; depth: number }
  // body: [start, end) is the heredoc text; [cut, cutEnd) is it plus its delimiter line
  | { kind: "body"; start: number; end: number; cut: number; cutEnd: number; quoted: boolean; depth: number };

class Unsure extends Error {}

type Range = [number, number];
interface Lexed {
  toks: Tok[];
  noExpand: Range[]; // single quotes, $'...', quoted-heredoc bodies: no expansion there
  substs: Range[]; // inner text of each first-level $( ... ), <( ... ), >( ... )
}

function lex(s: string): Lexed {
  const toks: Tok[] = [];
  const noExpand: Range[] = [];
  const substs: Range[] = [];
  const pendingHeredocs: { delim: string; strip: boolean; quoted: boolean }[] = [];
  let depth = 0;
  let i = 0;
  const n = s.length;

  // After "(" of $( / <( / >(: index after the matching ")". Records the inner range.
  const skipParen = (j: number, record = true): number => {
    const from = j;
    let d = 1;
    while (j < n) {
      const c = s[j];
      if (c === "\\") { j += 2; continue; }
      if (c === "'") { const k = s.indexOf("'", j + 1); if (k < 0) throw new Unsure("quote"); noExpand.push([j, k + 1]); j = k + 1; continue; }
      if (c === '"') { j = skipDq(j + 1); continue; }
      if (c === "`") { j = skipBacktick(j + 1); continue; }
      if (c === "<" && s.startsWith("<<", j)) throw new Unsure("heredoc in substitution");
      if (c === "#" && /[\s(;&|]/.test(s[j - 1] ?? " ")) throw new Unsure("comment in substitution");
      if (c === "(") d++;
      else if (c === ")") {
        d--;
        if (d === 0) { if (record) substs.push([from, j]); return j + 1; }
      }
      j++;
    }
    throw new Unsure("unterminated substitution");
  };
  const skipBacktick = (j: number): number => {
    while (j < n) {
      if (s[j] === "\\") { j += 2; continue; }
      if (s[j] === "`") return j + 1;
      j++;
    }
    throw new Unsure("unterminated backtick");
  };
  const skipBrace = (j: number): number => { // after "${"
    let d = 1;
    while (j < n) {
      const c = s[j];
      if (c === "\\") { j += 2; continue; }
      if (c === "'") { const k = s.indexOf("'", j + 1); if (k < 0) throw new Unsure("quote"); j = k + 1; continue; }
      if (c === '"') { j = skipDq(j + 1); continue; }
      if (c === "$" && s[j + 1] === "(") { j = skipParen(j + 2); continue; }
      if (c === "`") { j = skipBacktick(j + 1); continue; }
      if (c === "{") d++;
      else if (c === "}") { d--; if (d === 0) return j + 1; }
      j++;
    }
    throw new Unsure("unterminated ${");
  };
  let lastDqSubst = false;
  const skipDq = (j: number): number => { // after the opening "
    while (j < n) {
      const c = s[j];
      if (c === "\\") { j += 2; continue; }
      if (c === '"') return j + 1;
      if (c === "`") { lastDqSubst = true; j = skipBacktick(j + 1); continue; }
      if (c === "$" && s[j + 1] === "(") { lastDqSubst = true; j = s[j + 2] === "(" ? skipParen(j + 3, false) + 1 : skipParen(j + 2); continue; }
      if (c === "$" && s[j + 1] === "{") { j = skipBrace(j + 2); continue; }
      j++;
    }
    throw new Unsure("unterminated double quote");
  };

  const readWord = (): Word => {
    const start = i;
    let value = "";
    let quoted = false;
    let subst = false;
    let unquotedSpecial = false;
    while (i < n) {
      const c = s[i];
      if (c === " " || c === "\t" || c === "\n" || c === ";" || c === "&" || c === "|" || c === ")") break;
      if (c === "(") throw new Unsure("paren in word"); // name( ) or array=( )
      if (c === "<" || c === ">") {
        if (s[i + 1] === "(") { subst = true; const e = skipParen(i + 2); value += s.slice(i, e); i = e; continue; }
        break;
      }
      if (c === "\\") {
        if (s[i + 1] === "\n") { i += 2; continue; }
        quoted = true; value += s[i + 1] ?? ""; i += 2; continue;
      }
      if (c === "'") {
        const k = s.indexOf("'", i + 1);
        if (k < 0) throw new Unsure("unterminated single quote");
        noExpand.push([i, k + 1]);
        quoted = true; value += s.slice(i + 1, k); i = k + 1; continue;
      }
      if (c === "$" && s[i + 1] === "'") {
        let k = i + 2;
        while (k < n && s[k] !== "'") k += s[k] === "\\" ? 2 : 1;
        if (k >= n) throw new Unsure("unterminated $'");
        noExpand.push([i, k + 1]);
        quoted = true; unquotedSpecial = true; value += s.slice(i, k + 1); i = k + 1; continue;
      }
      if (c === '"') {
        lastDqSubst = false;
        const e = skipDq(i + 1);
        if (lastDqSubst) subst = true;
        quoted = true; value += s.slice(i + 1, e - 1); i = e; continue;
      }
      if (c === "`") { subst = true; const e = skipBacktick(i + 1); value += s.slice(i, e); i = e; continue; }
      if (c === "$" && s[i + 1] === "(") {
        subst = true; unquotedSpecial = true;
        const e = s[i + 2] === "(" ? skipParen(i + 3, false) + 1 : skipParen(i + 2);
        value += s.slice(i, e); i = e; continue;
      }
      if (c === "$" && s[i + 1] === "{") { unquotedSpecial = true; const e = skipBrace(i + 2); value += s.slice(i, e); i = e; continue; }
      if (c === "$" || c === "{" || c === "}" || c === "*" || c === "?" || c === "[") unquotedSpecial = true;
      value += c;
      i++;
    }
    return { start, end: i, raw: s.slice(start, i), value, quoted, subst, unquotedSpecial };
  };

  const readHeredocBodies = (nl: number) => { // i is just after the newline at nl
    let cut = nl;
    for (const h of pendingHeredocs) {
      const bodyStart = i;
      let found = false;
      while (i <= n) {
        let e = s.indexOf("\n", i);
        if (e < 0) e = n;
        let line = s.slice(i, e);
        if (h.strip) line = line.replace(/^\t+/, "");
        if (line === h.delim) {
          toks.push({ kind: "body", start: bodyStart, end: i, cut, cutEnd: e, quoted: h.quoted, depth });
          if (h.quoted) noExpand.push([bodyStart, i]);
          cut = e;
          i = e < n ? e + 1 : n;
          found = true;
          break;
        }
        if (e >= n) break;
        i = e + 1;
      }
      if (!found) throw new Unsure("unterminated heredoc");
    }
    pendingHeredocs.length = 0;
    return cut; // the newline that ends the last delimiter line (or n)
  };

  let atWordStart = true;
  while (i < n) {
    const c = s[i];
    if (c === " " || c === "\t") { i++; atWordStart = true; continue; }
    if (c === "\\" && s[i + 1] === "\n") { i += 2; continue; }
    if (c === "\n") {
      // bodies belong to the command on this line: emit them before its newline
      let nl = i;
      i++;
      atWordStart = true;
      if (pendingHeredocs.length) nl = readHeredocBodies(nl);
      toks.push({ kind: "op", op: "\n", start: nl, end: nl + 1, depth });
      continue;
    }
    if (c === "#" && atWordStart) {
      const e = s.indexOf("\n", i);
      i = e < 0 ? n : e;
      continue;
    }
    const two = s.slice(i, i + 2);
    if (two === ";;" || two === ";&") throw new Unsure("case");
    if (two === "&&" || two === "||" || two === "|&") { toks.push({ kind: "op", op: two, start: i, end: i + 2, depth }); i += 2; atWordStart = true; continue; }
    if (two === "&>") {
      const op = s.startsWith("&>>", i) ? "&>>" : "&>";
      toks.push({ kind: "redir", op, start: i, end: i + op.length, depth }); i += op.length; atWordStart = true; continue;
    }
    if (c === ";" || c === "&" || c === "|") { toks.push({ kind: "op", op: c, start: i, end: i + 1, depth }); i++; atWordStart = true; continue; }
    if (c === "(") {
      if (s[i + 1] === "(") throw new Unsure("arithmetic command");
      depth++; toks.push({ kind: "op", op: "(", start: i, end: i + 1, depth }); i++; atWordStart = true; continue;
    }
    if (c === ")") { toks.push({ kind: "op", op: ")", start: i, end: i + 1, depth }); depth--; i++; atWordStart = true; continue; }
    if ((c === "<" || c === ">") && s[i + 1] !== "(") {
      let op = "";
      for (const o of ["<<<", "<<-", "<<", "<&", "<>", ">>", ">|", ">&", "<", ">"]) if (s.startsWith(o, i)) { op = o; break; }
      toks.push({ kind: "redir", op, start: i, end: i + op.length, depth });
      i += op.length;
      if (op === "<<" || op === "<<-") {
        while (s[i] === " " || s[i] === "\t") i++;
        const d = readWord();
        if (d.end === d.start || d.subst || /[\\$`]/.test(d.raw)) throw new Unsure("heredoc delimiter");
        toks.push({ kind: "word", w: d, depth });
        pendingHeredocs.push({ delim: d.value, strip: op === "<<-", quoted: d.quoted });
      }
      atWordStart = true;
      continue;
    }
    const w = readWord();
    if (w.end === w.start) throw new Unsure(`stuck at ${i}`);
    // an fd number glued to a redirect (2>x) is part of the redirect
    if (/^[0-9]+$/.test(w.raw) && (s[i] === "<" || s[i] === ">")) { atWordStart = false; continue; }
    toks.push({ kind: "word", w, depth });
    atWordStart = false;
  }
  if (pendingHeredocs.length) throw new Unsure("heredoc without body");
  if (depth !== 0) throw new Unsure("unbalanced parens");
  return { toks, noExpand, substs };
}

interface Cmd {
  assigns: Word[]; // NAME=value words before the command word
  word?: Word; // the command word as written
  args: Word[]; // words after it (redirect operands excluded)
  name: string | null; // effective command name, wrappers (timeout, nohup ...) unwrapped; null = unknown
  eargs: Word[]; // args of the effective command
  bodies: Extract<Tok, { kind: "body" }>[];
  hasRedir: boolean;
  before: string; // separator before ("" at start)
  after: string; // separator after ("" at end)
  depth: number; // ( ) nesting
  compound: number; // if/for/while/until/select/{ nesting
  end: number;
}

const RESERVED_PREFIX = new Set(["!", "time", "then", "else", "elif", "do"]);
const OPENERS = new Set(["if", "for", "while", "until", "select", "{"]);
const CLOSERS = new Set(["fi", "done", "}"]);

/** A command word's name: plain and unquoted, path stripped; null when unsure. */
const plainName = (w: Word | undefined) => (w && !w.quoted && PLAIN_WORD.test(w.raw) ? w.raw.replace(/^.*\//, "") : null);

/** Wrappers that exec their argv directly (no shell parse): skip them and their own options. */
function unwrap(name: string | null, args: Word[]): { name: string | null; args: Word[] } {
  let k = 0;
  for (let guard = 0; guard < 4 && name && ["timeout", "nohup", "nice", "stdbuf", "setsid"].includes(name); guard++) {
    const a = args.slice(k);
    let j = 0;
    const isOpt = (w: Word | undefined) => !!w && w.raw.startsWith("-") && w.raw !== "--";
    if (name === "timeout") {
      while (isOpt(a[j])) { if (/^-[sk]$/.test(a[j].raw)) j++; j++; }
      if (a[j]?.raw === "--") j++;
      j++; // DURATION
    } else if (name === "nice") {
      while (isOpt(a[j])) { if (a[j].raw === "-n") j++; j++; }
    } else if (name === "stdbuf") {
      while (isOpt(a[j])) { if (/^-[ioe]$/.test(a[j].raw)) j++; j++; }
    } else {
      while (isOpt(a[j])) j++;
    }
    if (a[j]?.raw === "--") j++;
    if (!a[j]) return { name: null, args: [] };
    name = plainName(a[j]);
    k += j + 1;
  }
  return { name, args: args.slice(k) };
}

// A newline right after one of these continues the same list.
const CONTINUES = new Set(["&&", "||", "|", "|&"]);

/** The op that ends the and-or list starting at `from` ("" at the end of s). */
function listEnd(toks: Tok[], from: number): string {
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.kind !== "op" || t.depth !== 0 || t.start < from) continue;
    const prev = toks[k - 1];
    if (t.op === ";" || t.op === "&") return t.op;
    if (t.op === "\n" && !(prev?.kind === "op" && CONTINUES.has(prev.op))) return t.op;
  }
  return "";
}

function commands(toks: Tok[]): Cmd[] {
  const out: Cmd[] = [];
  let compound = 0;
  let cur: Cmd | null = null;
  let before = "";
  const flush = (sep: string) => {
    if (cur) {
      cur.after = sep;
      const u = unwrap(plainName(cur.word), cur.args);
      cur.name = u.name;
      cur.eargs = u.args;
      out.push(cur);
      cur = null;
    }
    before = sep;
  };
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.kind === "op") {
      if (t.op === "\n" && !cur && CONTINUES.has(before)) continue; // `a &&⏎b` is one list
      flush(t.op);
      continue;
    }
    if (!cur) cur = { assigns: [], args: [], name: null, eargs: [], bodies: [], hasRedir: false, before, after: "", depth: t.depth, compound, end: 0 };
    if (t.kind === "redir") {
      cur.hasRedir = true;
      if (toks[k + 1]?.kind === "word") k++; // the operand: the hook's own extractor gates it
      continue;
    }
    if (t.kind === "body") { cur.bodies.push(t); continue; }
    const w = t.w;
    cur.end = w.end;
    if (!cur.word && cur.assigns.length === 0 && !w.quoted) {
      // reserved words only count at command start
      if (OPENERS.has(w.value)) {
        compound++;
        cur.compound = compound;
        if (w.value === "for" || w.value === "select") cur.word = w; // its words are a list, not a command
        continue;
      }
      if (CLOSERS.has(w.value)) { compound = Math.max(0, compound - 1); cur.compound = compound; continue; }
      if (RESERVED_PREFIX.has(w.value)) continue;
    }
    if (!cur.word) {
      if (/^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/.test(w.raw)) { cur.assigns.push(w); continue; }
      cur.word = w;
      continue;
    }
    cur.args.push(w);
  }
  flush("");
  return out;
}

// Option words are never an output file under these (repos-w2vvr.11 list, widened).
// The hook's segs awk keeps the narrower original list as the fallback when this pass is unsure.
const NO_OUTPUT_OPTS = new Set(["grep", "egrep", "fgrep", "rg", "ps", "pgrep", "pkill", "set", "shopt", "journalctl", "ssh", "scp"]);
// git subcommands with no option that names an output file (format-patch -o and archive -o do).
const GIT_NO_OUTPUT_OPT = new Set(["log", "show", "diff", "status", "ls-files", "ls-tree", "grep", "branch", "rev-list", "rev-parse", "shortlog", "describe", "blame", "for-each-ref", "reflog", "cat-file", "merge-base", "commit", "tag", "notes", "add", "checkout", "switch", "worktree", "stash"]);
// Not here: config/remote (store programs a later git runs), fetch/push/pull
// (--upload-pack/--receive-pack run a command).
// Commands whose quoted arguments are text, never run as shell here. Their
// fully quoted args are dropped unless they follow an output option.
const PROSE = new Set(["echo", "printf", "bd", "gh", "grep", "egrep", "fgrep", "rg", "git", "jq"]);
// Pipe consumers that never run their stdin as code; anything else after a
// prose command or a heredoc keeps its text (`echo "x > /etc/y" | sh`).
const SAFE_CONSUMERS = new Set(["head", "tail", "grep", "egrep", "fgrep", "rg", "wc", "sort", "uniq", "cut", "tr", "cat", "tee", "column", "less", "jq", "nl", "fold", "fmt", "od", "xxd", "base64", "sha256sum", "md5sum", "diff", "comm", "paste", "rev", "tac"]);
// Heredoc bodies under these are data (with a quoted delimiter: no expansion).
const DATA_SINK = new Set(["cat", "tee"]);
// Commands that never run text or a file (the command's own or another's). Any
// other command anywhere in the command keeps all prose and heredoc bodies.
const INERT = new Set(["echo", "printf", "bd", "gh", "grep", "egrep", "fgrep", "jq", "git", "head", "tail", "wc", "sort", "uniq", "cut", "tr", "cat", "tee", "column", "nl", "fold", "fmt", "od", "xxd", "base64", "sha256sum", "md5sum", "diff", "comm", "paste", "rev", "tac", "cd", "pwd", "ls", "mkdir", "rmdir", "cp", "mv", "ln", "rm", "touch", "chmod", "date", "sleep", "true", "false", "test", "[", ":", "basename", "dirname", "realpath", "readlink", "stat", "du", "df", "mktemp", "for", "select", "set", "export", "unset", "exit"]);
// Builtins that can assign a variable by a computed name, or run text later.
const VAR_WRITERS = new Set(["declare", "typeset", "local", "readonly", "read", "mapfile", "readarray", "let", "getopts", "unset", "trap", "alias", "coproc", "compgen", "builtin", "command", "enable"]);
const VAR_WRITER_WORD = new RegExp(`(^|[^A-Za-z0-9_-])(${[...VAR_WRITERS].join("|")})([^A-Za-z0-9_-]|$)`);
// config stores programs (browser, pager, editor) a later gh runs
const GH_CODE_SUBS = new Set(["alias", "config", "extension", "ext"]);
// Variables bash sets on its own (cd sets PWD, read sets REPLY, getopts OPTARG ...).
const SHELL_SET = /^(PWD|OLDPWD|RANDOM|SRANDOM|SECONDS|LINENO|REPLY|OPTARG|OPTIND|OPTERR|PPID|UID|EUID|SHLVL|HOSTNAME|HOSTTYPE|MACHTYPE|OSTYPE|BASH[A-Z_]*|_|COLUMNS|LINES|PIPESTATUS|FUNCNAME|GROUPS|HISTCMD|HISTFILE|EPOCH[A-Z]*|COMP_[A-Z]*|DIRSTACK|MAILCHECK|HOME|PATH|CDPATH|SHELL|TMOUT)$/;
// INERT commands that can write a file from stdin or prose (sort -o, uniq IN OUT,
// xxd -r, cp /dev/stdin).
const FILE_WRITERS = new Set(["tee", "sort", "uniq", "xxd", "cp", "mv", "ln"]);
// Variables that make a plain command run other code (a pager, a hook, a lookup path).
const CODE_VARS = /^(GIT_|PAGER$|MANPAGER$|LESS|BASH_ENV$|ENV$|PROMPT_COMMAND$|EDITOR$|VISUAL$|SHELL$|PS[0-4]$|LD_|PERL|NODE_|PYTHON|RUBY|IFS$|PATH$|CDPATH$|SHELLOPTS$|BASHOPTS$|GH_|BD_|BEADS_|XDG_|HOME$)/;

/** Can this plain-named command run text or a file? */
function runsText(c: Cmd, writes: boolean): boolean {
  if (!c.word || c.name === null || !INERT.has(c.name) || c.word.raw.includes("/")) return true;
  const sets = [...c.assigns, ...(c.name === "export" ? c.args : [])];
  if (sets.some((w) => CODE_VARS.test(w.raw.replace(/[+]?=.*$/s, "")))) return true;
  // git, bd and gh run hooks and configured programs (core.pager, core.fsmonitor,
  // gh's pager ...) from files this same command may write with prose-dropped text.
  if ((c.name === "git" || c.name === "bd" || c.name === "gh") && writes) return true;
  if (c.name === "git") return !GIT_NO_OUTPUT_OPT.has(gitSub(c.eargs) ?? "");
  if (c.name === "gh") return c.eargs.some((w) => GH_CODE_SUBS.has(w.value));
  // --compress-program, or any unambiguous prefix of it (--co...); a computed arg could be one.
  if (c.name === "sort") return c.eargs.some((w) => w.subst || /^--co|\$/.test(w.raw));
  return false;
}
// Commands that run text as code: a shell, a wrapper that runs one, a remote shell.
const SHELLISH = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish", "busybox", "eval", "source", ".", "exec", "xargs", "parallel", "ssh", "su", "sudo", "doas", "runuser", "env", "flock", "watch", "script", "tmux", "screen", "at", "batch", "crontab", "command", "builtin", "make", "just", "trap"]);
const OUTPUT_OPT = /^(-o|-O|-D|--output[a-z-]*|--out[a-z-]*|--dir|--log-file|--file)$/;

/** git's subcommand after global options; null on a -c other than user.name/user.email. */
const GIT_FLAGS = new Set(["--no-pager", "--paginate", "--bare", "--no-replace-objects", "--literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs", "--no-optional-locks", "--no-advice"]);
function gitSub(args: Word[]): string | null {
  for (let k = 0; k < args.length; k++) {
    const v = args[k].value;
    if (v === "-C" || v === "--git-dir" || v === "--work-tree") { k++; continue; }
    if (v === "-c") {
      if (!/^user\.(name|email)=/.test(args[k + 1]?.value ?? "")) return null;
      k++;
      continue;
    }
    if (v.startsWith("--exec-path") || v.startsWith("--config")) return null;
    // a long option not known to stand alone may take the next word (--namespace X)
    if (v.startsWith("--") && !v.includes("=") && !GIT_FLAGS.has(v)) return null;
    if (v.startsWith("-")) continue;
    return args[k].quoted ? null : v;
  }
  return null;
}

function consumersSafe(cmds: Cmd[], idx: number): boolean {
  for (let k = idx; k < cmds.length && (cmds[k].after === "|" || cmds[k].after === "|&"); k++) {
    const next = cmds[k + 1];
    if (!next || !next.name || !SAFE_CONSUMERS.has(next.name) || next.assigns.length) return false;
  }
  return true;
}

interface Edit { start: number; end: number; text: string }

function findEdits(a: Word[]): Edit[] | null {
  // find: every find-level predicate and argument is inert; -exec/-ok spans
  // and the -fprint family keep their text. Unquoted glob/brace/$ fails closed.
  const edits: Edit[] = [];
  for (const w of a) if (w.subst || (w.unquotedSpecial && w.raw !== "{}")) return null;
  let k = 0;
  while (k < a.length && !/^[-(!]/.test(a[k].value)) k++; // search roots
  while (k < a.length) {
    const v = a[k].value;
    if (/^-(exec|execdir|ok|okdir)$/.test(v)) {
      let e = k + 1;
      while (e < a.length && a[e].value !== ";" && !(a[e].value === "+" && a[e - 1].value === "{}")) e++; // + ends it only after {}
      if (e >= a.length) return null;
      k = e + 1;
      continue;
    }
    if (/^-(fprint0?|fls)$/.test(v)) { k += 2; continue; }
    if (v === "-fprintf") { k += 3; continue; }
    if (v === "-delete") { k++; continue; }
    if (/exec|ok|fprint|fls/.test(v)) return null; // a near-miss spelling: keep it all
    edits.push({ start: a[k].start, end: a[k].end, text: NEUTRAL });
    k++;
  }
  return edits;
}

/**
 * Occurrences of NAME as a whole identifier that are NOT a plain use ($NAME or
 * ${NAME}): assignments, for/read/unset/printf -v, ${NAME:=x}, and prose. A
 * quoted heredoc body is stdin data (no expansion, no assignment): skipped.
 */
function identMentions(s: string, name: string, skip: Range[]): number {
  const re = new RegExp(`(^|[^A-Za-z0-9_])${name}(?![A-Za-z0-9_])`, "g");
  let m: RegExpExecArray | null;
  let count = 0;
  while ((m = re.exec(s))) {
    const at = m.index + m[1].length;
    if (inRanges(at, skip)) continue;
    const prev = s[at - 1];
    if (prev === "$") continue;
    if (prev === "{" && s[at - 2] === "$" && s[at + name.length] === "}") continue;
    count++;
  }
  return count;
}

const inRanges = (p: number, rs: Range[]) => rs.some(([a, b]) => p >= a && p < b);

/**
 * `$VAR` / `${VAR}` uses this command itself fixes to a literal absolute path:
 * VAR is assigned exactly once, at top level (not in a loop, if, brace group,
 * subshell, pipeline or function, not backgrounded, not an env prefix), to a
 * plain literal (`/abs` or unquoted `~/`), before the use. An assignment led
 * by `&&` reaches only the rest of its own && chain; one led by `||` none.
 * eval, source or `.` anywhere: no expansion. `$HOME` is the real home unless
 * the command mentions HOME otherwise.
 */
function varEdits(s: string, masked: string, lx: Lexed, cmds: Cmd[], home: string, inert: Range[], noVars: boolean): Edit[] {
  const edits: Edit[] = [];
  if (!s.includes("$")) return edits; // every edit replaces a $NAME
  // Mention counting proves "assigned once" only while every assignment names its
  // variable: eval/source, the builtins that take a computed name (declare
  // "${n}=x", printf -v "$n", read "$n"), or a command word the lexer cannot
  // name (which could be any of them) end all expansion.
  if (noVars || s.includes("`")) return edits; // a backtick hides quoting the lexer does not track
  if (VAR_WRITER_WORD.test(masked)) return edits;
  if (/(^|[^A-Za-z0-9_-])(printf[^;&|\n]*\s-v|wait[^;&|\n]*\s-p)/.test(masked)) return edits;
  // Arithmetic contexts that can assign ($(( n = 1 )), x[n=0]=1, ${a[n=0]}, [[ 1 -eq n=0 ]],
  // $[ ]) and every ${...} but ${NAME} (${!n}, ${X:=..}, ${X:off}) end all expansion.
  if (/\$\(\(|\[\[|\$\[|[A-Za-z0-9_]\[|\$\{(?![A-Za-z_][A-Za-z0-9_]*\})/.test(masked)) return edits;
  // IFS splits an unquoted expansion into other words (IFS=/ turns /tmp/x into tmp x).
  if (/(^|[^A-Za-z0-9_])IFS([^A-Za-z0-9_]|$)/.test(masked)) return edits;
  if (cmds.some((c) => c.name === "export" && c.args.some((w) => !/^[A-Za-z_][A-Za-z0-9_]*(=|$)/.test(w.raw)))) return edits;
  const evalish = /(^|[^A-Za-z0-9_-])(eval|source)([^A-Za-z0-9_-]|$)/.test(masked) || cmds.some((c) => {
    if (c.name === "eval" || c.name === "source" || c.name === ".") return true;
    return (c.name === "builtin" || c.name === "command" || c.name === "exec") && c.args.some((w) => [".", "eval", "source"].includes(w.value));
  });
  if (evalish) return edits;

  const values = new Map<string, { value: string; from: number; until: number }>();
  for (const c of cmds) {
    let words: Word[] = [];
    if (!c.word && c.assigns.length) words = c.assigns;
    else if (c.word?.raw === "export" && c.assigns.length === 0 && c.args.length && c.args.every((w) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w.raw))) words = c.args;
    else continue;
    if (c.depth !== 0 || c.compound !== 0 || c.hasRedir || c.bodies.length) continue;
    if (["|", "|&", "&"].includes(c.after) || ["|", "|&"].includes(c.before)) continue;
    if (c.before === "||") continue;
    if (listEnd(lx.toks, c.end) === "&") continue; // the whole list runs in a background subshell
    let until = s.length;
    if (c.before === "&&") {
      if (c.after !== "&&") continue;
      const stop = lx.toks.find((t) => t.kind === "op" && t.depth === 0 && t.start >= c.end && [";", "\n", "&", "||"].includes(t.op));
      until = stop && stop.kind === "op" ? stop.start : s.length;
    }
    for (const w of words) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(w.raw);
      if (!m) continue;
      const [, name, rawVal] = m;
      if (SHELL_SET.test(name)) continue; // HOME is handled below; the shell may reassign the rest
      if (identMentions(s, name, inert) !== 1) continue; // assigned again, read, looped, unset, or prose
      let val: string;
      if (/^"[^"$`\\]*"$/.test(rawVal) || /^'[^']*'$/.test(rawVal)) {
        val = rawVal.slice(1, -1); // a quoted ~ does not expand: only / passes below
      } else if (/^[A-Za-z0-9_./:@%+,=~-]+$/.test(rawVal)) {
        val = rawVal.startsWith("~/") ? home + rawVal.slice(1) : rawVal;
      } else continue;
      if (!/^\/[A-Za-z0-9_./-]*$/.test(val)) continue; // the hook's target capture stops at :@%+,=
      values.set(name, { value: val, from: w.end, until });
    }
  }
  const homeFree = identMentions(s, "HOME", inert) === 0;
  const re = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    if (m.index > 0 && s[m.index - 1] === "\\") continue;
    if (inRanges(m.index, lx.noExpand)) continue;
    const name = m[1] ?? m[2];
    let val: string | undefined;
    if (name === "HOME" && homeFree) val = home;
    else {
      const v = values.get(name);
      if (v && m.index >= v.from && m.index < v.until) val = v.value;
    }
    if (val !== undefined) edits.push({ start: m.index, end: m.index + m[0].length, text: val });
  }
  return edits;
}

// ssh's own options end at the host; the words after it are the remote command.
const SSH_ARG_OPTS = /^-[46AaCfGgKkMNnqsTtVvXxYy]*[BbcDEeFIiJLlmOoPpQRSWw]$/;
function sshOpts(a: Word[]): Word[] {
  const out: Word[] = [];
  for (let k = 0; k < a.length && a[k].raw.startsWith("-"); k++) {
    out.push(a[k]);
    if (SSH_ARG_OPTS.test(a[k].raw)) k++; // its value is the next word
  }
  return out;
}

interface Level { offset: number; lx: Lexed; cmds: Cmd[] }

/** Lex s and every $( ) / <( ) / >( ) inside it; throws Unsure on any doubt. */
function levels(s: string, offset: number, out: Level[]): void {
  const lx = lex(s);
  const cmds = commands(lx.toks);
  if (cmds.some((c) => !c.word?.quoted && (c.word?.value === "function" || c.word?.value === "case"))) throw new Unsure("function/case");
  out.push({ offset, lx, cmds });
  for (const [a, b] of lx.substs) levels(s.slice(a, b), offset + a, out);
}

/** The command with inert text dropped and literal $VAR uses expanded; the input itself when unsure. */
export function neutralize(s: string, home: string): string {
  if (s.includes("\u0001")) return s;
  const lv: Level[] = [];
  try {
    levels(s, 0, lv);
  } catch {
    return s;
  }
  const top = lv[0];
  // A quoted heredoc body read by a plain non-shell command is stdin data: no
  // expansion, no assignment, nothing it says runs in this shell.
  const inert: Range[] = top.cmds.flatMap((c) =>
    c.name && !SHELLISH.has(c.name) ? c.bodies.filter((b) => b.quoted).map((b): Range => [b.start, b.end]) : [],
  );
  const masked = inert.reduce((m, [a, b]) => m.slice(0, a) + " ".repeat(b - a) + m.slice(b), s);
  if (/(^|[\s;&|(])[A-Za-z_][A-Za-z0-9_-]*[ \t]*\([ \t]*\)/.test(masked)) return s; // a function definition
  // Text can become code later in the same command (`echo "x > /etc/y" > s; bash s`,
  // `cat <<'EOF' | sh`): when anything here runs a shell or a script file, quoted
  // prose and heredoc bodies keep their text.
  // A backtick or $(( )) can hide commands the levels below do not lex.
  const writes = lv.some((l) => l.lx.toks.some((t) => t.kind === "redir" && t.op.includes(">")) || l.cmds.some((c) => c.name !== null && FILE_WRITERS.has(c.name)));
  const named = lv.flatMap((l) => l.cmds).filter((c) => c.word);
  const runsCode = /`|\$\(\(/.test(s) || named.some((c) => runsText(c, writes));
  const noVars = named.some((c) => c.name === null || VAR_WRITERS.has(c.name));

  const edits: Edit[] = [];
  for (const { offset, cmds } of lv) {
    const at = (e: Edit): Edit => ({ start: e.start + offset, end: e.end + offset, text: e.text });
    cmds.forEach((c, ci) => {
      const nm = c.name;
      if (!nm || c.assigns.length || c.word?.raw.includes("/")) return; // a path is not the plain tool
      const a = c.eargs;
      if (nm === "find") {
        const f = findEdits(a);
        if (f) edits.push(...f.map(at));
        return;
      }
      const gsub = nm === "git" ? gitSub(a) : null;
      const gitRead = gsub !== null && GIT_NO_OUTPUT_OPT.has(gsub);
      if (NO_OUTPUT_OPTS.has(nm) || (nm === "git" && gitRead)) {
        for (const w of nm === "ssh" ? sshOpts(a) : a) {
          if (!w.quoted && !w.subst && /^-[A-Za-z][A-Za-z0-9_=,.:-]*$/.test(w.raw)) edits.push(at({ start: w.start, end: w.end, text: "-_" }));
        }
      }
      if (!runsCode && PROSE.has(nm) && (nm !== "git" || gitRead) && consumersSafe(cmds, ci)) {
        a.forEach((w, k) => {
          if (!w.quoted || w.subst || !/^(["']).*\1$/s.test(w.raw)) return; // fully quoted, runs nothing
          const prev = a[k - 1];
          if (prev && OUTPUT_OPT.test(prev.value)) return;
          edits.push(at({ start: w.start, end: w.end, text: NEUTRAL }));
        });
      }
      if (!runsCode && DATA_SINK.has(nm) && consumersSafe(cmds, ci)) {
        // drop the body and its delimiter line; the heredoc's newlines are no command separators
        for (const b of c.bodies) if (b.quoted) edits.push(at({ start: b.cut, end: b.cutEnd, text: "" }));
      }
    });
  }

  // $VAR expansion inside a dropped word is moot: word edits win
  for (const v of varEdits(s, masked, top.lx, top.cmds, home, inert, noVars)) {
    if (!edits.some((e) => v.start < e.end && v.end > e.start)) edits.push(v);
  }
  edits.sort((a, b) => b.start - a.start);
  let out = s;
  let last = Infinity;
  for (const e of edits) {
    if (e.end > last) continue; // overlapping: keep the later one only
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
    last = e.start;
  }
  return out.trim() || !s.trim() ? out : s; // never turn a command into nothing to check
}

if (import.meta.main) {
  const input = await Bun.stdin.text();
  let out = input;
  try {
    out = neutralize(input, homedir());
  } catch {
    out = input;
  }
  process.stdout.write(out);
}
