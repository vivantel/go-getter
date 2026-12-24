// Reading a whole shell command for the paths it really names (decision 0126), so a restricted path mentioned as text (a commit
// message, an `echo`, a heredoc body that is only written to a file) is not a use of it, while a real access is still seen:
// an argument, a redirect target, the body of `sh -c`, a heredoc fed to a shell, a string literal in the inline code of an
// interpreter, the inside of a command substitution (also inside double quotes and inside an unquoted heredoc).
//
// `shellOperands` returns null when the command cannot be read with confidence (an unterminated quote, a heredoc without a
// body, nesting that is too deep), and the caller then falls back to scanning the whole text: the conservative reading.
//
// What no reading of text can see is a script that opens a file itself (`node app.js` with `app.js` reading a dotenv file); that
// is covered by the approval of the command and its code, and by scrubbing its output (decision 0126).

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'mksh', 'pdksh', 'rbash', 'yash', 'fish', 'csh', 'tcsh']);
const INTERPRETERS = new Set(['python', 'python3', 'python2', 'node', 'nodejs', 'deno', 'bun', 'ruby', 'perl', 'php', 'lua', 'Rscript', 'osascript']);
const CODE_FLAGS = new Set(['-c', '-e', '-p', '-r', '--eval', '--print', '-E']);
const TEXT_COMMANDS = new Set(['echo', 'printf']);
const WRAPPERS = new Set(['env', 'sudo', 'nohup', 'time', 'exec', 'command', 'builtin', 'xargs', 'nice', 'stdbuf', 'timeout', 'doas', 'setsid']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const MAX_DEPTH = 6;

class Unreadable extends Error {}

const fresh = () => ({ words: [], redirects: [], heredocs: [], subs: [], arith: [] });

// --- the lexer -------------------------------------------------------------------------------------------------------------

// The text between `((` and its `))` when `from` is just after the opener, or null when this is not arithmetic (bash then
// reads `$((` as a command substitution that starts with a subshell).
function arithInner(text, from) {
  let depth = 0;
  for (let j = from; j < text.length; j++) {
    if (text[j] === '(') depth++;
    else if (text[j] === ')') {
      if (depth === 0) return text[j + 1] === ')' ? text.slice(from, j) : null;
      depth--;
    }
  }
  return null;
}

// The arithmetic text that starts at the `$` of `$(( ))` or `$[ ]` at `at`, or null.
function arithAt(text, at) {
  if (text.startsWith('$((', at)) return arithInner(text, at + 3);
  if (!text.startsWith('$[', at)) return null;
  let depth = 0;
  for (let j = at + 2; j < text.length; j++) {
    if (text[j] === '[') depth++;
    else if (text[j] === ']') {
      if (depth === 0) return text.slice(at + 2, j);
      depth--;
    }
  }
  return null;
}

// A backtick substitution whose text starts at `from`: the shell first removes the backslash of `\\`, `\`` and `\$` (and of `\"`
// inside double quotes), then reads what is left as a command line, so an escaped backtick inside is a nested substitution.
function backtickCommands(text, from, inDouble, depth) {
  let j = from;
  let inner = '';
  for (;;) {
    if (j >= text.length) throw new Unreadable('an unterminated substitution');
    const c = text[j];
    if (c === '`') break;
    if (c === '\\' && j + 1 < text.length && ('\\`$'.includes(text[j + 1]) || (inDouble && text[j + 1] === '"'))) {
      inner += text[j + 1];
      j += 2;
    } else {
      inner += c;
      j++;
    }
  }
  return { commands: lex(inner, 0, null, depth + 1).commands, next: j + 1 };
}

const ANSI_ESCAPES = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v' };

// Reads simple commands from `text` starting at `start`; with `stop` (')') it reads the inside of a substitution and
// returns after the matching closer. Each command is { words, redirects, heredocs: [{ body, quoted }], subs: [[command]], arith }:
// `words` are its program and arguments with quotes resolved, `redirects` the targets of `<` `>` `>>` `&>`, `subs` what its
// command substitutions contain, `arith` the text of its arithmetic expansions. Returns { commands, next }.
//
// Forms it reads: single and double quotes, `$'...'`, `${...}` with the quotes nested in it, `$(...)`, backticks, process
// substitutions, heredocs, and `case ... in pattern) ... ;; esac` (a pattern's `)` closes nothing). A form it cannot be sure of is
// Unreadable, never plain text.
function lex(text, start = 0, stop = null, depth = 0) {
  if (depth > MAX_DEPTH) throw new Unreadable('nested too deeply');
  const commands = [];
  let cur = fresh();
  let word = null; // the word being built, or null between words
  let bare = true; // whether the word holds no quote, escape or expansion (only such a word is a keyword)
  let target = null; // 'file' when the next word is a redirect target, 'skip' when it is a descriptor or a here-string
  let pending = []; // heredocs whose bodies follow the next newline
  let parens = 0;
  let i = start;
  // open `case` statements, each 'subject' (the word after `case`), 'in', 'pattern' or 'body'
  const cases = [];
  const top = () => cases[cases.length - 1];
  const setTop = (s) => {
    cases[cases.length - 1] = s;
  };

  const flush = () => {
    if (word === null) return;
    const w = word;
    const plain = bare;
    word = null;
    bare = true;
    if (target !== null) {
      if (target === 'file') cur.redirects.push(w);
      target = null;
      return;
    }
    const state = top();
    if (state === 'subject') setTop('in');
    else if (state === 'in') {
      if (plain && w === 'in') {
        cur.words.push(w);
        setTop('pattern');
        endCommand();
        return;
      }
      cases.pop(); // `case` was an ordinary word
    } else if (state === 'pattern') {
      if (plain && w === 'esac') cases.pop();
      return; // a pattern is matched, never run
    } else if (state === 'body' && plain && w === 'esac' && cur.words.length === 0) {
      cases.pop();
      return;
    } else if (plain && w === 'case') cases.push('subject');
    cur.words.push(w);
  };
  const endCommand = () => {
    flush();
    if (cur.words.length || cur.redirects.length || cur.heredocs.length || cur.subs.length || cur.arith.length) commands.push(cur);
    cur = fresh();
  };
  const add = (s) => {
    word = (word ?? '') + s;
  };
  const noteArith = (at) => {
    const inner = arithAt(text, at);
    if (inner !== null) cur.arith.push(inner);
  };
  const substitution = (from, closer) => {
    const inner = lex(text, from, closer, depth + 1);
    cur.subs.push(inner.commands);
    return inner.next;
  };
  const backtick = (from, inDouble) => {
    const inner = backtickCommands(text, from, inDouble, depth);
    cur.subs.push(inner.commands);
    return inner.next;
  };
  // `${...}` from just after the opener: quotes nest inside it, and its substitutions run. A single quote inside `"${...}"` is a
  // quote in some forms and a plain character in others, so it is unreadable.
  const readBrace = (from, inDouble) => {
    let j = from;
    let value = '${';
    for (;;) {
      if (j >= text.length) throw new Unreadable('an unterminated ${');
      const c = text[j];
      if (c === '}') return { value: `${value}}`, next: j + 1 };
      if (c === '\\' && j + 1 < text.length) {
        value += text[j + 1];
        j += 2;
      } else if (c === '$' && text[j + 1] === '{') {
        const r = readBrace(j + 2, inDouble);
        value += r.value;
        j = r.next;
      } else if (c === '$' && text[j + 1] === '(') {
        noteArith(j);
        j = substitution(j + 2, ')');
      } else if (c === '`') j = backtick(j + 1, inDouble);
      else if (c === '"') {
        const r = doubleValue(j + 1);
        value += r.value;
        j = r.next;
      } else if (c === "'") {
        if (inDouble || text[j - 1] === '$') throw new Unreadable('a quote inside ${} that cannot be read for certain');
        const close = text.indexOf("'", j + 1);
        if (close < 0) throw new Unreadable('an unterminated quote');
        value += text.slice(j + 1, close);
        j = close + 1;
      } else {
        if (c === '$') noteArith(j);
        value += c;
        j++;
      }
    }
  };
  const doubleValue = (from) => {
    let j = from;
    let value = '';
    while (j < text.length && text[j] !== '"') {
      const c = text[j];
      if (c === '\\' && j + 1 < text.length) {
        value += text[j + 1];
        j += 2;
      } else if (c === '$' && text[j + 1] === '(') {
        noteArith(j);
        j = substitution(j + 2, ')');
      } else if (c === '$' && text[j + 1] === '{') {
        const r = readBrace(j + 2, true);
        value += r.value;
        j = r.next;
      } else if (c === '`') j = backtick(j + 1, true);
      else {
        if (c === '$') noteArith(j);
        value += c;
        j++;
      }
    }
    if (j >= text.length) throw new Unreadable('an unterminated quote');
    return { value, next: j + 1 };
  };
  const readDouble = (from) => {
    const r = doubleValue(from);
    add(r.value);
    return r.next;
  };
  // `$'...'` from just after the opener: backslash escapes are decoded, and `\'` does not end it.
  const readAnsi = (from) => {
    let j = from;
    let value = '';
    for (;;) {
      if (j >= text.length) throw new Unreadable('an unterminated quote');
      const c = text[j];
      if (c === "'") break;
      if (c === '\\' && j + 1 < text.length) {
        const m = /^(?:x([0-9A-Fa-f]{1,2})|u([0-9A-Fa-f]{1,4})|U([0-9A-Fa-f]{1,8})|([0-7]{1,3})|c([\s\S])|([\s\S]))/.exec(text.slice(j + 1, j + 10));
        const hex = m[1] ?? m[2] ?? m[3];
        if (hex !== undefined) value += String.fromCodePoint(Math.min(parseInt(hex, 16), 0x10ffff));
        else if (m[4] !== undefined) value += String.fromCharCode(parseInt(m[4], 8) & 0xff);
        else if (m[5] !== undefined) value += String.fromCharCode(m[5].charCodeAt(0) & 0x1f);
        else value += ANSI_ESCAPES[m[6]] ?? m[6];
        j += 1 + m[0].length;
      } else {
        value += c;
        j++;
      }
    }
    add(value);
    return j + 1;
  };
  const readHeredocBodies = () => {
    for (const h of pending) {
      const lines = [];
      for (;;) {
        if (i >= text.length) throw new Unreadable('an unterminated heredoc');
        const eol = text.indexOf('\n', i);
        const line = eol < 0 ? text.slice(i) : text.slice(i, eol);
        i = eol < 0 ? text.length : eol + 1;
        if ((h.stripTabs ? line.replace(/^\t+/, '') : line) === h.delimiter) break;
        lines.push(line);
        if (eol < 0) throw new Unreadable('an unterminated heredoc');
      }
      h.command.heredocs.push({ body: lines.join('\n'), quoted: h.quoted });
    }
    pending = [];
  };
  const readDelimiter = () => {
    while (text[i] === ' ' || text[i] === '\t') i++;
    let delimiter = '';
    let quoted = false;
    while (i < text.length && !' \t\n;|&<>()'.includes(text[i])) {
      const c = text[i];
      if (c === "'" || c === '"') {
        const close = text.indexOf(c, i + 1);
        if (close < 0) throw new Unreadable('an unterminated quote');
        delimiter += text.slice(i + 1, close);
        i = close + 1;
        quoted = true;
      } else if (c === '\\') {
        delimiter += text[i + 1] ?? '';
        i += 2;
        quoted = true;
      } else {
        delimiter += c;
        i++;
      }
    }
    if (!delimiter) throw new Unreadable('a heredoc with no delimiter');
    return { delimiter, quoted };
  };

  while (i < text.length) {
    const ch = text[i];
    if (top() === 'pattern' && (ch === '(' || ch === ')' || ch === '|')) {
      const open = cases.length;
      flush(); // an `esac` here closes the statement, and the character is then read as usual
      if (cases.length === open) {
        if (ch === ')') {
          cur.words = [];
          endCommand();
          setTop('body');
        }
        i++;
        continue;
      }
    }
    if (stop && ch === stop && parens === 0) {
      endCommand();
      if (pending.length) throw new Unreadable('a heredoc without a body');
      if (cases.length) throw new Unreadable('an unterminated case');
      return { commands, next: i + 1 };
    }
    if (ch === "'") {
      const close = text.indexOf("'", i + 1);
      if (close < 0) throw new Unreadable('an unterminated quote');
      add(text.slice(i + 1, close));
      bare = false;
      i = close + 1;
    } else if (ch === '"') {
      i = readDouble(i + 1);
      bare = false;
    } else if (ch === '\\') {
      if (i + 1 >= text.length) throw new Unreadable('a trailing backslash');
      if (text[i + 1] !== '\n') add(text[i + 1]);
      bare = false;
      i += 2;
    } else if (ch === '$' && text[i + 1] === "'") {
      i = readAnsi(i + 2);
      bare = false;
    } else if (ch === '$' && text[i + 1] === '(') {
      noteArith(i);
      i = substitution(i + 2, ')');
      add('');
      bare = false;
    } else if (ch === '$' && text[i + 1] === '{') {
      const r = readBrace(i + 2, false);
      add(r.value);
      bare = false;
      i = r.next;
    } else if (ch === '`') {
      i = backtick(i + 1, false);
      add('');
      bare = false;
    } else if (ch === ' ' || ch === '\t') {
      flush();
      i++;
    } else if (ch === '\n') {
      endCommand();
      i++;
      if (pending.length) readHeredocBodies();
    } else if (ch === '#' && word === null) {
      const eol = text.indexOf('\n', i);
      i = eol < 0 ? text.length : eol;
    } else if (ch === '(') {
      const inner = text[i + 1] === '(' && word === null ? arithInner(text, i + 2) : null;
      endCommand();
      if (inner !== null) cur.arith.push(inner);
      parens++;
      i++;
    } else if (ch === ')') {
      endCommand();
      if (parens > 0) parens--;
      else if (stop === null) throw new Unreadable('an unmatched )');
      i++;
    } else if (ch === ';') {
      endCommand();
      if (top() === 'body' && (text[i + 1] === ';' || text[i + 1] === '&')) {
        setTop('pattern');
        i += text[i + 1] === ';' && text[i + 2] === '&' ? 3 : 2;
      } else i++;
    } else if (ch === '&' && text[i + 1] === '>') {
      flush();
      i += text[i + 2] === '>' ? 3 : 2;
      target = 'file';
    } else if (ch === '|' || ch === '&') {
      endCommand();
      i += text[i + 1] === ch ? 2 : 1;
    } else if (ch === '<' || ch === '>') {
      // a file descriptor glued in front (`2>file`) belongs to the operator
      if (word !== null && /^[0-9]+$/.test(word) && target === null) word = null;
      else flush();
      if (text.startsWith('<<<', i)) {
        i += 3;
        target = 'skip'; // a here-string is text fed to the command
      } else if (text.startsWith('<<', i)) {
        i += 2;
        const stripTabs = text[i] === '-';
        if (stripTabs) i++;
        const { delimiter, quoted } = readDelimiter();
        pending.push({ delimiter, quoted, stripTabs, command: cur });
      } else if (text[i + 1] === '(') {
        i = substitution(i + 2, ')'); // process substitution
      } else {
        i += text.startsWith('>>', i) || text.startsWith('>|', i) || text.startsWith('>&', i) || text.startsWith('<&', i) ? 2 : 1;
        target = 'file';
      }
    } else {
      if (ch === '$') noteArith(i);
      add(ch);
      i++;
    }
  }
  if (stop) throw new Unreadable('an unterminated substitution');
  endCommand();
  if (pending.length) throw new Unreadable('a heredoc without a body');
  if (cases.length) throw new Unreadable('an unterminated case');
  return { commands, next: i };
}

// --- reading what the commands name ----------------------------------------------------------------------------------------

const base = (word) => word.split('/').pop();

// `words` after leading assignments and wrappers (`env A=b`, `nohup`, `timeout 9`, ...): the program and its arguments.
export function unwrapWords(words) {
  let k = 0;
  while (k < words.length) {
    if (ASSIGNMENT.test(words[k])) k++;
    else if (WRAPPERS.has(base(words[k]))) {
      k++;
      while (k < words.length && (/^-/.test(words[k]) || ASSIGNMENT.test(words[k]) || /^[0-9]+(\.[0-9]+)?[smhd]?$/.test(words[k]))) k++;
    } else break;
  }
  return words.slice(k);
}

// Whether `name` is a shell whose `-c` body is a command line.
export const isShell = (name) => SHELLS.has(name);

// The script among the arguments of a shell, found the way the shell finds it: options are read up to the first word that is not
// one; a cluster holding `c` (`-c`, `-ce`, `-lc`, `-ec`) makes that first word the script; `--` and `-` end the options;
// `-o name`, `+o name`, `-O name`, `--rcfile f` and `--init-file f` take a value. Undefined when no script is given this way.
export function shellScript(args) {
  let k = 0;
  let script = false;
  for (; k < args.length; k++) {
    const a = args[k];
    if (a === '--' || a === '-') {
      k++;
      break;
    }
    if (a === '--rcfile' || a === '--init-file') k++;
    else if (/^--./.test(a)) continue;
    else if (!/^[-+]./.test(a)) break;
    else {
      if (a[0] === '-' && a.includes('c')) script = true;
      if (/[oO]$/.test(a)) k++;
    }
  }
  return script && k < args.length ? args[k] : undefined;
}

// The command name of `words` after wrappers and leading assignments, and the words after it.
export function commandOf(words) {
  const rest = unwrapWords(words);
  return { name: rest.length ? base(rest[0]) : null, args: rest.slice(1) };
}

// The string literals of a program's source (single, double and backtick quoted), unescaped enough to be compared with a path.
export function stringLiterals(code) {
  const out = [];
  const re = /'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g;
  for (const m of code.matchAll(re)) out.push((m[1] ?? m[2] ?? m[3]).replace(/\\(.)/g, '$1'));
  return out;
}

// A literal as a path candidate, and without the open-mode prefix some languages put in it (`"<file"`, `">>file"`, `"+<file"`).
const literalCandidates = (code) => stringLiterals(code).flatMap((lit) => {
  const bare = lit.replace(/^[\s<>+|&]+/, '');
  return bare !== lit && bare ? [lit, bare] : [lit];
});

// The command substitutions inside an unquoted heredoc body or a word the shell evaluates again, which the shell runs; an
// arithmetic expansion among them is reported as a command that holds only its text.
function bodySubstitutions(body) {
  const found = [];
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '\\') i++;
    else if (body[i] === '$' && (body[i + 1] === '(' || body[i + 1] === '[')) {
      const inner = arithAt(body, i);
      if (inner !== null) found.push([{ ...fresh(), arith: [inner] }]);
      if (body[i + 1] !== '(') continue;
      const r = lex(body, i + 2, ')');
      found.push(r.commands);
      i = r.next - 1;
    } else if (body[i] === '`') {
      const r = backtickCommands(body, i + 1, false, 0);
      found.push(r.commands);
      i = r.next - 1;
    }
  }
  return found;
}

// Adds to `out` every string of `commands` that names a path in earnest. `top` is whether these are commands a person typed
// (so `echo` arguments are text); a command substitution's output becomes an argument, so nothing inside it is text.
function collect(commands, out, depth, top) {
  if (depth > MAX_DEPTH) throw new Unreadable('nested too deeply');
  const collectText = (text, asTop) => collect(lex(text, 0, null, depth + 1).commands, out, depth + 1, asTop);
  for (const cmd of commands) {
    const { name, args } = commandOf(cmd.words);
    const textOnly = top && name !== null && TEXT_COMMANDS.has(name);
    if (!textOnly) {
      for (const w of cmd.words) {
        out.push(w);
        if (w.includes('=')) out.push(w.slice(w.indexOf('=') + 1));
      }
    }
    for (const target of cmd.redirects) out.push(target);
    // inline code: a shell's -c body is a command line; an interpreter's is a program. A program run after `--` (as in
    // `go-getter secret run --from f -- sh -c '...'`) is read the same way.
    const inspect = (program, programArgs) => {
      const script = SHELLS.has(program) ? shellScript(programArgs) : undefined;
      if (script !== undefined) collectText(script, true);
      for (let k = 0; k < programArgs.length - 1; k++) {
        const flag = programArgs[k];
        if (SHELLS.has(program) && /^-[A-Za-z]*c[A-Za-z]*$/.test(flag) && programArgs[k + 1] !== script) collectText(programArgs[k + 1], true);
        else if (INTERPRETERS.has(program) && CODE_FLAGS.has(flag)) out.push(...literalCandidates(programArgs[k + 1]));
      }
      if (program === 'eval') collectText(programArgs.join(' '), true);
    };
    inspect(name, args);
    const dash = cmd.words.indexOf('--');
    if (dash >= 0) {
      const inner = commandOf(cmd.words.slice(dash + 1));
      if (inner.name) inspect(inner.name, inner.args);
    }
    // a heredoc fed to a shell is a script, to an interpreter a program; to anything else it is text, except that an unquoted
    // body still runs its command substitutions
    for (const h of cmd.heredocs) {
      if (SHELLS.has(name)) collectText(h.body, true);
      else if (INTERPRETERS.has(name)) out.push(...literalCandidates(h.body));
      else if (!h.quoted) for (const subs of bodySubstitutions(h.body)) collect(subs, out, depth + 1, false);
    }
    for (const subs of cmd.subs) collect(subs, out, depth + 1, false);
  }
}

// The strings of `command` that name a path in earnest, or null when it cannot be read (scan the whole text then).
export function shellOperands(command) {
  try {
    const out = [];
    collect(lex(String(command)).commands, out, 0, true);
    return out.filter((s) => s !== '');
  } catch (err) {
    if (err instanceof Unreadable) return null;
    throw err;
  }
}

// Words in front of a simple command that are not its name: `if [[ ... ]]`, `! test ...`, `while read ...`, `{ let ...`.
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', '!', '{', 'time', 'coproc']);
function simpleWords(words) {
  let w = words;
  for (;;) {
    let k = 0;
    while (k < w.length && KEYWORDS.has(w[k])) k++;
    const next = unwrapWords(w.slice(k));
    if (next.length === w.length) return next;
    w = next;
  }
}

// The options of `read` and `mapfile`/`readarray` that take a value which is not a variable name.
const VALUE_OPTIONS = { read: 'dinNptu', mapfile: 'dnOsuCc', readarray: 'dnOsuCc' };
const DECLARING = new Set(['declare', 'typeset', 'local', 'export', 'readonly']);
const ARITHMETIC_TESTS = new Set(['-eq', '-ne', '-lt', '-le', '-gt', '-ge']);
const HOLDS_SUBSTITUTION = /\$\(|`/;
const ASSIGNED = /^([A-Za-z_][A-Za-z0-9_]*)\+?=([\s\S]*)$/;
const IDENTIFIER = /[A-Za-z_][A-Za-z0-9_]*/g;

// The NAME side of a `declare`-style argument: the whole word without `=`, `name[subscript]` when a subscript is assigned, else
// the name alone. The value after `=` is text.
function nameSide(word) {
  const eq = word.indexOf('=');
  if (eq < 0) return word;
  const bracket = word.indexOf('[');
  if (bracket < 0 || bracket > eq) return word.slice(0, eq);
  const m = /\]\+?=/.exec(word);
  return m ? word.slice(0, m.index + 1) : word;
}

// The words of a simple command that bash evaluates a second time, even when they were written inside single quotes (a subscript
// is expanded, an arithmetic operand is evaluated): the NAME of `printf -v`, the targets of `read`/`mapfile`/`readarray`, the NAME
// side of `declare`/`typeset`/`local`/`export`/`readonly`, `unset` operands, `let` expressions, the operand of `-v` in `test`, `[`
// and `[[`, and both sides of an arithmetic comparison in `[[`. Nothing else: not a value after `=`, not printf's format or data.
// Returns { names: words read for substitutions, arith: texts whose variables are evaluated, targets: variables it sets }.
function reevaluated(words) {
  const [first, ...args] = simpleWords(words);
  const names = [];
  const arith = [];
  const targets = [];
  const name = first === undefined ? null : base(first);
  const target = (w) => {
    if (w === undefined) return;
    names.push(w);
    const plain = /^[A-Za-z_][A-Za-z0-9_]*/.exec(w);
    if (plain) targets.push(plain[0]);
  };
  if (name === 'printf') {
    for (let k = 0; k < args.length && args[k].startsWith('-') && args[k] !== '--'; k++) {
      if (args[k] === '-v') target(args[++k]);
      else if (args[k].startsWith('-v')) target(args[k].slice(2));
    }
  } else if (Object.hasOwn(VALUE_OPTIONS, name)) {
    let options = true;
    for (let k = 0; k < args.length; k++) {
      const a = args[k];
      if (options && a === '--') options = false;
      else if (options && /^-[A-Za-z]/.test(a)) {
        const at = [...a].findIndex((c, n) => n > 0 && (c === 'a' ? name === 'read' : VALUE_OPTIONS[name].includes(c)));
        if (at < 0) continue;
        const value = at === a.length - 1 ? args[++k] : a.slice(at + 1);
        if (a[at] === 'a') target(value);
      } else target(a);
    }
  } else if (DECLARING.has(name)) {
    const integer = args.some((a) => /^-[A-Za-z]*i/.test(a));
    for (const a of args) {
      if (/^[-+]/.test(a)) continue;
      names.push(integer ? a : nameSide(a));
      if (integer) arith.push(a);
    }
  } else if (name === 'unset') {
    for (const a of args) if (!a.startsWith('-')) names.push(a);
  } else if (name === 'let') {
    names.push(...args);
    arith.push(...args);
  } else if (name === 'test' || name === '[' || name === '[[') {
    for (let k = 0; k < args.length; k++) {
      if (args[k] === '-v' && args[k + 1] !== undefined) names.push(args[k + 1]);
      if (name === '[[' && ARITHMETIC_TESTS.has(args[k])) {
        for (const side of [args[k - 1], args[k + 1]]) {
          if (side === undefined) continue;
          names.push(side);
          arith.push(side);
        }
      }
    }
  }
  return { names, arith, targets };
}

// Adds to `out` the words of every command of `commands` that the shell runs: those inside its command and process substitutions
// (to any depth, each before the command that holds it), inside an unquoted heredoc body, and inside a word bash evaluates again.
// `seen` gathers the arithmetic texts and the variables that may hold a substitution, for `commandWords` to compare.
function runWords(commands, out, depth, seen) {
  if (depth > MAX_DEPTH) throw new Unreadable('nested too deeply');
  for (const cmd of commands) {
    for (const subs of cmd.subs) runWords(subs, out, depth + 1, seen);
    for (const h of cmd.heredocs) {
      if (!h.quoted) for (const subs of bodySubstitutions(h.body)) runWords(subs, out, depth + 1, seen);
    }
    seen.arith.push(...cmd.arith);
    for (const w of cmd.words) {
      const m = ASSIGNED.exec(w);
      if (m && HOLDS_SUBSTITUTION.test(m[2])) seen.tainted.add(m[1]);
    }
    const again = reevaluated(cmd.words);
    for (const w of again.names) {
      if (HOLDS_SUBSTITUTION.test(w)) for (const subs of bodySubstitutions(w)) runWords(subs, out, depth + 1, seen);
    }
    seen.arith.push(...again.arith);
    for (const t of again.targets) seen.tainted.add(t);
    if (cmd.words.length) out.push(cmd.words);
  }
}

// The words of each top-level command of `text` (a script line, an npm script), or null when it cannot be read. With
// `substitutions`, also the words of every command its substitutions and re-evaluated words run (see `runWords`); nesting past
// the reader's depth, and arithmetic on a variable that may hold a substitution, are unreadable.
export function commandWords(text, { substitutions = false } = {}) {
  try {
    const commands = lex(String(text)).commands;
    if (!substitutions) return commands.map((c) => c.words).filter((w) => w.length);
    const out = [];
    const seen = { arith: [], tainted: new Set() };
    runWords(commands, out, 0, seen);
    // Arithmetic evaluates the value of a variable it names as an expression again: a variable this text sets from a string that
    // holds a substitution (or through `read`/`printf -v`, whose value is not in the text) makes what runs unknowable here.
    for (const expr of seen.arith) {
      for (const [id] of expr.matchAll(IDENTIFIER)) if (seen.tainted.has(id)) throw new Unreadable('arithmetic on a variable that may hold a substitution');
    }
    return out;
  } catch (err) {
    if (err instanceof Unreadable) return null;
    throw err;
  }
}
