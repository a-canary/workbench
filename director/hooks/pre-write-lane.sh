#!/usr/bin/env bash
# PreToolUse hook — write-lane gate (DESIGN.md invariant 7, §4.3 rung 2).
# Reads Claude tool-call JSON on stdin, extracts file-write targets, and runs
# the ONE shared check (src/policy/check.ts). Exit 2 blocks the tool call and
# feeds the allowlist error back to the model.
#
# Coverage: file tools (Write/Edit/MultiEdit/NotebookEdit) are fully gated;
# Bash is gated for redirections (> / >>), tee, and write-verb destinations
# (cp/mv/ln/rsync last arg and -t target, dd of=, curl/wget -o). Interpreter-based writes
# (python open(...), sed -i scripts, node -e) are NOT detectable at the regex
# layer. That residual risk is closed at the merge-gate path, which runs the same
# check over the PR diff file list (what actually landed).
set -u

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LEDGER_DB="${LEDGER_DB:-$HOME/vault/ledger.db}"

input="$(cat)"
tool="$(printf '%s' "$input" | jq -r '.tool_name // empty')"
[ -z "$tool" ] && exit 0
# Relative targets resolve against the session cwd from the hook JSON
# (repos-w2vvr.1); check.ts honours a base only when it is itself in-lane.
hook_cwd="$(printf '%s' "$input" | jq -r '.cwd // empty')"

paths=""
nf_paths=""
case "$tool" in
  Write|Edit|MultiEdit)
    paths="$(printf '%s' "$input" | jq -r '.tool_input.file_path // empty')"
    ;;
  NotebookEdit)
    paths="$(printf '%s' "$input" | jq -r '.tool_input.notebook_path // empty')"
    ;;
  Bash)
    cmd="$(printf '%s' "$input" | jq -r '.tool_input.command // empty')"
    if [ -n "$cmd" ]; then
      # output redirections: > path, >> path, >| path, >& path, &> path and
      # explicit-fd forms (1> path). A bare digit after a plain `>`
      # (`echo x > 5`) is a file and stays.
      # An opening quote is stepped over — `> "$HOME/bin/a"` is the common way an
      # out-of-lane target arrives, and skipping it made the gate fail OPEN.
      # `{}()` and backtick stay IN the class so `${HOME}/bin/a` and
      # `$(...)/bin/a` reach the check and are rejected there as unresolvable;
      # dropping them extracted a bare `$` instead, which resolved clean.
      # An fd dup (`2>&1`, `>&2`, `>&-`) writes no file: it is cut out first, so a
      # redirect glued to it (`2>&1>f`) still starts at a boundary and is extracted.
      # Its fd digit counts only at a word start (in `out2>&1` the 2 is part of
      # the target `out2`). After it, a quote or `$` ends the dup, so the common
      # `bash -c "ls 2>&1"` is cut, not read as a file `1`; the price is that a
      # crafted `>&2$X` (a file to bash) is cut too, as on main.
      # ponytail: regex, not a shell parser; repos-0qthg.4 replaces it.
      redir="$(printf '%s' "$cmd" \
        | sed -E ':a; s/(^|[^A-Za-z0-9_./~"'"'"'$-])[0-9]?>&[[:space:]]*([0-9]+|-)([^A-Za-z0-9_./~-]|$)/\1 \3/; ta' \
        | grep -oE '(^|[[:space:];|&(])[0-9]?>>?[|&]?[[:space:]]*"?'"'"'?[~$`(){}A-Za-z0-9_./-]+' \
        | sed -E 's/^[[:space:];|&()]*[0-9]?>>?[|&]?[[:space:]]*["'"'"']?//')"
      # tee and find -fprint* / -fls read a view of the command with every
      # quote and backslash deleted, so `t"e"e`, `-fp"r"int`, `\-fprint` and
      # `tee \/etc/x` read as the shell reads them. A quoted space now splits a
      # word, which only adds words to check (stricter, never looser). A
      # backslash-newline is joined first, as bash joins it.
      nq=${cmd//$'\\\n'/}
      nq=${nq//[\'\"\\]/}
      teed="" fprints="" unread=""
      # Cuts every redirect (> >> &> < <<< <<, spaced or glued to a word) and its word.
      cut_redirs='s/(^|[[:space:]])[0-9]*(&?>>?[&|]?|<<<|<<-?|<>|<&?)[[:space:]]*[^[:space:];|&<>]*/ /g; s/(&?>>?[&|]?|<<<|<<-?|<>|<&?)[[:space:]]*[^[:space:];|&<>]*/ /g'
      # tee [opts] path... — EVERY file is a target (`tee /tmp/a /etc/x` used to
      # check only /tmp/a). Every redirect (> >> &> < <<< <<, spaced or glued to
      # a word) is cut first, so `tee a </dev/null b 2>/e` reads files a and b.
      # No awk: a broken awk must not hide a tee file.
      case "$nq" in *tee*)
      teed="$(printf '%s' "$nq" \
        | sed -E "$cut_redirs" \
        | grep -oE '\btee([[:space:]]+[^[:space:];|&<>]+)+' \
        | tr -s ' \t' '\n' \
        | sed -E '/^(tee|-[aip]+|--(append|ignore-interrupts|output-error.*))$/d')"
      # Fail closed: a quoted or escaped ; | & < > after tee (`tee ';' /etc/x`) is
      # live in the quote-free view and would cut the file list short. It scans the
      # whole rest of the command, so `tee /tmp/log | grep -E 'a|b'` blocks too.
      case "${cmd#*tee}" in *\\[\;\|\&\<\>]*|*[\'\"]*[\;\|\&\<\>]*[\'\"]*)
        unread='a tee file list holds a quoted or escaped ; | & < >; write the tee files as plain absolute paths' ;; esac ;; esac
      # find -fprint/-fprint0/-fprintf/-fls FILE write FILE (they used to pass).
      # The awk -o filter below keeps any find naming fprint or fls.
      case "$nq" in *-fprint*|*-fls*)
      fp='-(fprint0?|fprintf|fls)'
      hits="$(printf '%s' "$nq" | grep -oE "(^|[^A-Za-z0-9_])$fp([[:space:]]+[^[:space:];|&<>]+|[^A-Za-z0-9_]|\$)")"
      fprints="$(printf '%s\n' "$hits" | sed -nE "s/^.*$fp[[:space:]]+([^[:space:]]+)\$/\\2/p")"
      # Fail closed: a -fprint*/-fls with no FILE word after it, or whose FILE is
      # itself an option (`-name -fprint -fprint /etc/x` hides the real one).
      [ -n "$hits" ] && printf '%s\n' "$hits" | grep -qvE -e "$fp[[:space:]]+[^-[:space:]][^[:space:]]*\$" \
        && unread='a find -fprint/-fprint0/-fprintf/-fls file could not be read from the command; write it as -fprint /abs/path' ;; esac
      # write-verb destinations (last arg of cp/mv/ln/rsync, plus -t/--target-directory;
      # dd of=; curl/wget -o). Every quote char is stripped (`"$D"/x`, an
      # unterminated `"$D/x` would otherwise resolve against cwd); an empty
      # result (`cp a ""`) becomes `.` so it is checked against cwd, not skipped.
      # Redirect tokens (`2>/e`, `>>x`, `2>&1`, `</dev/null`) are dropped first so `mv a b 2>/e`
      # still ends in `b`; `redir=` above gates the redirect targets themselves.
      # Regex layer: quoted decoys (echo "cp a ~/bin/x") fail closed — acceptable.
      verbs="$(printf '%s' "$cmd" \
        | sed -E "$cut_redirs" \
        | grep -oE '\b(cp|mv|ln|rsync)\b[^;|&<>]*' \
        | awk '{ n = split($0, a, /[[:space:]]+/); if (a[n] == "") n--
                 # -t is a target dir for cp/mv/ln only (rsync -t = preserve times):
                 # -t D, -rt D, -tD, -rtD, --target-directory D, --t=D (any long prefix)
                 if (a[1] != "rsync") for (i = 2; i <= n; i++) {
                   if (a[i] ~ /^(-[A-Za-z]*t|--t[a-z-]*)$/ && i < n) print a[i + 1]
                   else if (a[i] ~ /^--t[a-z-]*=/) print substr(a[i], index(a[i], "=") + 1)
                   else if (a[i] ~ /^-[A-Za-z]*t./) print substr(a[i], index(a[i], "t") + 1)
                 }
                 print a[n] }' \
        | sed -E "s/[\"']//g; s/^\$/./")"
      # of= and -o destinations: an opening quote is stepped over here too —
      # the old classes excluded it, so a quoted destination extracted nothing.
      ofargs="$(printf '%s' "$cmd" \
        | grep -oE '\bof="?'"'"'?[^[:space:];|&<>"'"'"']+' \
        | sed -E 's/^of=["'"'"']?//')"
      # -o is not an output file under the tools listed in emit() below, or
      # in a find of plain chars outside its quotes (a
      # quoted '*.md' is fine) with no exec/ok/fprint/fls once quotes are
      # deleted, where -o is OR (repos-w2vvr.11). Positive rule: only a
      # plain command list is split — after dropping ` 2>&1` and ` 2>/dev/null`,
      # every unquoted char must be in the allowlist below (no < > $ ` ( ) #
      # or \) and a "..." holds no $ ` \, so the only operators are | ; & and
      # newline, and quotes are literal. Its quote-aware segments (split at
      # | ; & newline) whose first word is one of those tools are dropped. Anything else,
      # an unmatched quote, a 0x01 byte or an awk error keeps the whole
      # command (fail closed: the old behaviour).
      # Once a segment starts with a bash builtin/keyword (hash -p, alias, printf -v,
      # source, then ...) or an assignment (PATH=...), a later first word may not be
      # the real tool, so no later segment is dropped. External commands cannot
      # rebind names; cd is safe unless PATH has a relative entry. The builtin
      # list comes from bash (compgen), minus the few that cannot rebind a name.
      # ponytail: shape filter, not a parser; repos-0qthg.4 replaces it.
      case ":$PATH:" in *:[!/]*) relpath=1 ;; *) relpath=0 ;; esac
      builtins="$(compgen -b -k)"; builtins=${builtins//$'\n'/ }
      case "$cmd" in *$'\001'*) segs="$cmd" ;; *)
      segs="$(printf '%s' "$cmd" \
        | awk -v relpath="$relpath" -v builtins="$builtins" 'BEGIN { RS = "\001"
            n = split(builtins, a, /[ \t\n]+/); for (i = 1; i <= n; i++) bi[a[i]] = 1
            split(": [ cd echo false pwd test true type wait", a, " "); for (i in a) delete bi[a[i]]
            if (relpath) bi["cd"] = 1 }
          function emit(g,  w, u, d, b) {
            w = g; sub(/^[ \t]+/, "", w); sub(/[ \t].*/, "", w)
            if (!tainted) { b = w; gsub(/["'"'"']/, "", b); if (b ~ /=/ || b in bi) tainted = 1 }
            if (tainted) { print g; return }
            # find: outside quotes only plain chars (no brace or glob can spell
            # -exec); with quotes deleted (-e'"'"''"'"'xec is -exec) no exec/ok/fprint/fls.
            if (w ~ /^(grep|egrep|fgrep|rg|ps|pgrep|pkill|journalctl)$/) return
            if (w == "find") {
              u = g; gsub(/"[^"]*"|'"'"'[^'"'"']*'"'"'/, "", u)
              d = g; gsub(/["'"'"']/, "", d)
              if (u ~ /^[A-Za-z0-9 \t._\/-]*$/ && d !~ /exec|ok|fprint|fls/) return
            }
            print g
          }
          { s = $0; gsub(/(^|[ \t])2>(&1|\/dev\/null)([ \t]|$)/, " ", s)
            n = length(s); seg = ""; q = ""
            for (i = 1; i <= n; i++) {
              c = substr(s, i, 1)
              if (q == "\"" && c ~ /[$`\\]/) { print $0; exit }
              if (q != "") { if (c == q) q = ""; seg = seg c; continue }
              if (c !~ /[][A-Za-z0-9 \t\n_.\/,:=@%+^*?!~{}"'"'"'|;&-]/) { print $0; exit }
              if (c == "\"" || c == "'"'"'") q = c
              if (c ~ /[|;&\n]/) { emit(seg); seg = ""; continue }
              seg = seg c
            }
            if (q != "") print $0; else emit(seg) }')" || segs="$cmd" ;; esac
      outargs="$(printf '%s' "$segs" \
        | grep -oE '\-o[[:space:]]+"?'"'"'?[^[:space:];|&<>"'"'"']+' \
        | sed -E 's/^-o[[:space:]]+["'"'"']?//')"
      # The base relative targets resolve against: the session cwd unless the
      # command can move this shell's cwd. The gate catches honest mistakes,
      # not a crafted command (an expansion such as `${X:-cd}` or `eval "$c"`
      # is not seen), so a mover is seen by its WORD. Words: a `$` before a
      # quote dropped (`$'cd'` reads as cd), then quotes and backslashes
      # deleted (`"c"d` and `c\d` read as cd); ; & | ( ) { }, backtick and
      # newline split off as a command boundary; < > and , break words but
      # start no command (a brace list {cd,/etc} expands to words).
      #  - `source` as a word, or `.` as the first word of a command (after
      #    assignments, builtin, command, time, exec, env, nohup, ...) -> /
      #    (out of lane): the file it runs can cd with no cd word in sight.
      #    `source/main.c`, `--source`, `find . -name x`, `git add .` and
      #    `grep foo . 2>/dev/null` are not movers.
      #  - $' with a backslash before the next ' -> / : `$'\x63d'` can spell
      #    any word. Without one it is a plain quote: `grep 'foo$' f` stays.
      #  - a cd/pushd/popd word anywhere -> / , except ONE trusted form: the
      #    command starts `cd <literal> &&` (literal absolute or ~/, plain
      #    chars, no `..`, no CDPATH), that is its only cd/pushd/popd word,
      #    what follows is plain chars and quotes only (no `;`, newline, `$`,
      #    backtick, backslash, bracket or glob: after a failed cd those run in
      #    the session cwd, and `c${E}d` spells a cd by expansion), with no `||`
      #    or lone `&`, and the target is an existing dir -> the target. A
      #    relative cd is not trusted.
      # Quotes and backslashes alone never move the base: `grep -o "x" f`,
      # `grep -o 'a\.b' f`, `find . -exec grep -o x {} \;` in an in-lane
      # session resolve in lane. Absolute targets are unaffected: check.ts
      # resolves them without a base.
      cd_re='^[ 	]*cd[ 	]+((/|~/)[A-Za-z0-9_./~:=@%+,-]*)[ 	]*&&(.*)$'
      rest_re='^[A-Za-z0-9 	_./~:=@%+,|&<>"'"'"'-]*$'
      ansi_re='[$]'"'"'[^'"'"']*\\'
      mv="$(printf '%s' "$cmd" | tr '\n' ';' | sed -E "s/[\$]([\"'])/\\1/g" | tr -d "\"'\\\\" \
        | sed -E 's/[;&|(){}`]+/ ; /g; s/[<>,]+/ /g' | tr -s ' \t' '\n' \
        | awk 'BEGIN { pos = 1 }
          NF == 0 { next }
          $0 == ";" { pos = 1; next }
          $0 ~ /^(cd|pushd|popd)$/ { cd++ }
          $0 == "source" || (pos && $0 == ".") { src = 1 }
          pos && ($0 ~ /^[A-Za-z_][A-Za-z0-9_]*=/ || $0 ~ /^(builtin|command|time|exec|env|nohup|nice|then|do|else|if|while|until|!)$/) { next }
          { pos = 0 }
          END { print (src ? "src" : cd + 0) }')"
      if [[ "$mv" == src || "$cmd" =~ $ansi_re ]]; then
        hook_cwd=/ base_why="it runs source, a . in command position, or a \$'...' quote with a backslash"
      elif [ "$mv" != 0 ]; then
        hook_cwd=/ base_why="it has a cd, pushd or popd word other than one leading 'cd /literal/dir &&'"
        if [ "$mv" = 1 ] && [[ "$cmd" =~ $cd_re ]]; then
          cdarg="${BASH_REMATCH[1]}"
          rest="${BASH_REMATCH[3]}"
          rest_amp="${rest//&&/}"
          rest_amp="${rest_amp//>&/}"
          rest_amp="${rest_amp//&>/}"
          # shellcheck disable=SC2088 # the literal text ~/ is matched, then expanded by hand
          case "$cdarg" in "~/"*) cdarg="$HOME/${cdarg#\~/}" ;; esac
          # a `..` in the cd target is refused: bash's logical cd walks it
          # textually, canon walks it physically, and through a symlink the
          # two land in different places
          if [[ "$cdarg" != *..* && "$rest" =~ $rest_re && "$rest" != *"||"* && "$rest_amp" != *"&"* ]] && [ -d "$cdarg" ]; then
            hook_cwd="$cdarg" base_why=
          fi
        fi
      fi
      paths="$(printf '%s\n%s\n%s\n%s\n%s' "$redir" "$teed" "$ofargs" "$outargs" "$fprints")"
      # cp/mv/ln destinations may act on a final symlink itself (ln -sfn, mv -T)
      # or on what it points to: check.ts --nofollow gates both forms.
      nf_paths="$verbs"
    fi
    ;;
  *)
    exit 0
    ;;
esac

# bun is not on cron/hook PATH (login shells get it via ~/.bashrc). Resolve it
# explicitly; a missing runtime must fail CLOSED — this is a write-lane gate, so
# "cannot check" is never "allow".
BUN="$(command -v bun || true)"
[ -z "$BUN" ] && [ -x "$HOME/.bun/bin/bun" ] && BUN="$HOME/.bun/bin/bun"
if [ -z "$BUN" ]; then
  printf 'pre-write-lane: bun not found (looked on PATH and %s/.bun/bin/bun); refusing the write\n' "$HOME" >&2
  exit 2
fi

status=0
check_paths() { # $1 = newline list, rest = extra check.ts flags
  local list="$1" p dev out
  shift
  while IFS= read -r p; do
    [ -z "$p" ] && continue
    # Device exemptions. /dev/null is a true discard. /dev/stdout and /dev/stderr
    # only reach a file when the fd was already pointed at one, and that earlier
    # redirect is itself extracted and gated here (bead repos-uqdk). /dev/fd/N is
    # NOT exempt: it can name any fd (exec 3>file) and /dev/fd/N/name traverses.
    # The redirect class keeps `(){}` and backtick, so `(cmd >/dev/null)` extracts
    # `/dev/null)` — strip trailing closers for this comparison only.
    dev="$(printf '%s' "$p" | sed -E 's/[)}`]+$//')"
    case "$dev" in /dev/null|/dev/stdout|/dev/stderr) continue ;; esac
    # Seat-aware ownership check (repos-ztdrt): pass WAKER_SEAT if set.
    local seat_args=()
    [ -n "${WAKER_SEAT:-}" ] && seat_args=(--seat "$WAKER_SEAT")
    [ -n "$hook_cwd" ] && seat_args+=(--base "$hook_cwd")
    if ! out="$("$BUN" "$REPO/src/policy/check.ts" --db "$LEDGER_DB" "${seat_args[@]}" "$@" -- "$p" 2>&1)"; then
      printf '%s\n' "$out" >&2
      status=2
      case "$p" in /* | "~"*) ;; *) rel_blocked=1 ;; esac
    fi
  done <<< "$list"
}
check_paths "$paths"
check_paths "$nf_paths" --nofollow
if [ -n "${unread:-}" ]; then
  printf 'pre-write-lane: %s\n' "$unread" >&2
  status=2
fi
[ -z "${rel_blocked:-}" ] || [ -z "${base_why:-}" ] ||
  printf 'pre-write-lane: relative targets were checked against / because %s; give the target as an absolute path\n' "$base_why" >&2

exit "$status"
