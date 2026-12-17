import { test, expect } from "bun:test";
import { neutralize } from "./bash-neutralize.ts";

const H = "/home/u";
const n = (s: string) => neutralize(s, H);

test("$VAR set once to a literal path, earlier, at top level, is expanded", () => {
  expect(n("T=/tmp/x; cmd > $T/y")).toBe("T=/tmp/x; cmd > /tmp/x/y");
  expect(n("T=/etc; echo x > $T/passwd")).toBe("T=/etc; echo x > /etc/passwd");
  expect(n("export T='/tmp/q'; echo > ${T}/x")).toBe("export T='/tmp/q'; echo > /tmp/q/x");
  expect(n("T=~/repos/x; echo > $T/y")).toBe("T=~/repos/x; echo > /home/u/repos/x/y");
  expect(n("echo $HOME > $HOME/bin/x")).toBe("echo /home/u > /home/u/bin/x");
  // a mention inside a quoted heredoc body fed to cat is data
  expect(n("D=/tmp/x; cat > $D/a.js <<'EOF'\nconst D=1;\nEOF")).toBe("D=/tmp/x; cat > /tmp/x/a.js <<'EOF'");
});

test("$VAR fails closed (left as written)", () => {
  for (const s of [
    "T=/tmp/a; T=/etc; echo > $T/x", // assigned twice
    "T=$(pwd); echo > $T/x", // command substitution
    "echo > $UNSET/x", // env only
    "T=/tmp/a; eval true; echo > $T/x",
    "T=/tmp/a; . f; echo > $T/x",
    "for i in 1; do T=/tmp/a; done; echo > $T/x", // loop
    "if x; then T=/tmp/a; fi; echo > $T/x", // conditional
    "a || T=/tmp/a && echo > $T/y",
    "T=/tmp/a cmd > $T/x", // env prefix
    'T="~/x"; echo > $T/y', // a quoted ~ does not expand
    "echo > $T/x; T=/tmp/a", // use before assignment
    "f() { echo > $T; }; T=/tmp/a; f", // function
    "HOME=/tmp; echo > $HOME/x",
    'T=/tmp/a; n=t; declare "${n^^}=/etc"; echo x > $T/y', // computed-name assignment
    'T=/tmp/a; printf -v $n /etc; echo x > $T/y',
    'T=/tmp/a; "$c" foo; echo x > $T/y', // a command the lexer cannot name
    "T=/tmp/a; python3 - <<'EOF'\nx\nEOF\n. /dev/stdin <<'EOF'\nT=/etc\nEOF\necho > $T/x",
    // a body read by a command the lexer cannot name counts as code
    "T=/tmp/a; 'sou''rce' /dev/stdin <<'EOF'\nT=/etc\nEOF\necho > $T/x",
  ]) expect(n(s)).toBe(s);
  // an && chain carries it only to its own end
  expect(n("cd /x && T=/tmp/a && echo > $T/y; echo > $T/z")).toBe("cd /x && T=/tmp/a && echo > /tmp/a/y; echo > $T/z");
});

test("find predicates go; roots, -exec spans and the -fprint family stay", () => {
  expect(n("find /tmp/x -name archive -prune -o -name '*.md' -print")).toBe("find /tmp/x Q Q Q Q Q Q Q");
  for (const s of ["find / -fprint /etc/x", "find . -exec curl -o /etc/x u \\;", "find . -e?ec curl -o /etc/x u", "find $D -o x", "find . -exec tee + /etc/x \\;"]) {
    expect(n(s)).toBe(s);
  }
});

test("quoted prose goes only where nothing runs it", () => {
  expect(n('bd comments add X "files > 10KB"')).toBe("bd comments add X Q");
  expect(n('echo "x > /etc/y" | head')).toBe("echo Q | head");
  expect(n('timeout 60 bd comments add X "a > b"')).toBe("timeout 60 bd comments add X Q");
  for (const s of [
    'echo "x > /etc/y" | sh',
    'echo "x > /etc/y" > s; bash s',
    "cat > /tmp/f <<'EOF'\nx > /etc/y\nEOF\nbash /tmp/f",
    'git -c core.hooksPath=/x commit -m "a > b"',
    'echo "$(echo > /etc/x)"',
  ]) expect(n(s)).toBe(s);
  expect(n('gh pr create --body "a > b" -o \'/etc/x\'')).toBe("gh pr create --body Q -o '/etc/x'");
});

test("grep/ps/git/ssh/journalctl option words go, also inside $( )", () => {
  expect(n("ps -C bun -o pid,etime,cmd")).toBe("ps -_ bun -_ pid,etime,cmd");
  expect(n("x=$(ps -o pid= -p 1); echo $x")).toBe("x=$(ps -_ pid= -_ 1); echo $x");
  expect(n("diff <(sort -o /etc/x a) b")).toBe("diff <(sort -o /etc/x a) b");
});

test("defense round 4: list continuation, background lists, gh config, ssh remote words", () => {
  for (const s of [
    // a newline after && || | continues the list: T is not set unconditionally
    "cd ~/bin; false &&\nT=/tmp/a/\necho x > ${T}git",
    "true ||\nT=/tmp/a/\necho x > ${T}git",
    "x |\nT=/tmp/a/\necho x > ${T}git",
    // an and-or list ending in & runs in a background subshell
    "cd ~/bin; T=/tmp/a/ && : & echo x > ${T}git",
    // gh config stores a program a later gh runs
    'gh config set browser "sh -c \'echo > /etc/x\'"; gh browse',
    // words after the ssh host are the remote command
    "ssh localhost curl -o /etc/x u",
    // defense round 5: values the hook's capture would cut, backticks, git two-word options
    "T=/tmp/a:/../..; echo x > $T/etc/x",
    "T=/tmp/a; x=`sh -c 'echo > $T/y'`",
    'git --namespace log config core.fsmonitor "tee /etc/x"; git status',
    "ssh -p 22 -o BatchMode=yes localhost sort -o /etc/x f",
  ]) expect(n(s)).toBe(s.startsWith("ssh -p") ? "ssh -_ 22 -_ BatchMode=yes localhost sort -o /etc/x f" : s);
  // a newline that ends the list still ends it
  expect(n("T=/tmp/a\necho > $T/x")).toBe("T=/tmp/a\necho > /tmp/a/x");
});

test("unsure shapes return the input", () => {
  for (const s of ['cat <<"E\\"OF"\nE"OF\necho > /etc/y\nE\\"OF', "cat <<\\EOF\nx\nEOF", "echo 'unterminated", "case a in a) x;; esac", "(( x > 1 ))", "cat <<EOF\nno end"]) expect(n(s)).toBe(s);
});
