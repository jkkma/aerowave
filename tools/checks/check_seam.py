"""Check frontend IPC commands and events against the Rust implementation.

A command the front end calls has to appear in the `generate_handler!` list in
`lib.rs`, and an event the front end listens for has to be emitted from Rust.
Neither is a compile error: the button simply does nothing, and the failure
shows up in a running app rather than in a build.
"""

import argparse
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent.parent
APP_JS = ROOT / "src" / "app.js"
LIB_RS = ROOT / "src-tauri" / "src" / "lib.rs"
RUST_SRC = ROOT / "src-tauri" / "src"

JS_TOKEN = re.compile(
    r"(?P<trivia>[\s\ufeff]+|//[^\r\n\u2028\u2029]*|/\*[\s\S]*?(?:\*/|\Z))"
    r"""|(?P<string>'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*")"""
    r"|(?P<word>[$\w\u200c\u200d]+)"
    r"|(?P<punct>\?\.|\+\+|--|=>|[\s\S])"
)
JS_TEMPLATE_PART = re.compile(r"(?:\\[\s\S]|[^\\`$]|\$(?!\{))*(`|\$\{)")
JS_REGEX_LITERAL = re.compile(
    r"/(?:\\[^\r\n\u2028\u2029]|\[(?:\\[^\r\n\u2028\u2029]"
    r"|[^\]\\\r\n\u2028\u2029])*\]|[^/[\\\r\n\u2028\u2029])+/[a-zA-Z]*"
)
JS_CONTROL_PARENS = {"catch", "for", "if", "switch", "while", "with"}
JS_PREFIX_KEYWORDS = {
    "await", "case", "default", "delete", "do", "else", "in", "instanceof",
    "new", "return", "throw", "typeof", "void", "yield",
}


def javascript_tokens(source):
    """Lex the surface needed by the literal IPC check without running JavaScript."""
    position = 0
    groups = []
    previous = None
    regex_allowed = True
    control_header = False
    function_declaration = False
    while position < len(source):
        match = JS_TOKEN.match(source, position)
        kind, token = match.lastgroup, match[0]
        position = match.end()
        if kind == "trivia":
            continue
        if token == "`" or (token == "}" and groups[-1:] == ["${"]):
            if token == "}":
                groups.pop()
            part = JS_TEMPLATE_PART.match(source, position)
            if part is None:
                return
            # Tokenize only interpolation expressions, never the surrounding text.
            position = part.end()
            previous = part[1]
            regex_allowed = previous == "${"
            control_header = function_declaration = False
            if regex_allowed:
                groups.append(previous)
            yield ("template", previous)
            continue
        if token == "/" and regex_allowed:
            regex = JS_REGEX_LITERAL.match(source, match.start())
            if regex is not None:
                position = regex.end()
                previous = regex[0]
                regex_allowed = False
                control_header = function_declaration = False
                yield ("regex", previous)
                continue

        yield (kind, token)
        # Track which closing delimiters end statements so a subsequent slash
        # can start a regex literal without confusing division after operands.
        statement_start = (
            previous in {None, ";", "else", "try", "finally", "do"}
            or (previous in {")", "}"} and regex_allowed)
            or (previous == "{" and groups[-1:] == ["block"])
        )
        if token == "function" and statement_start:
            function_declaration = True
        if token == "(":
            groups.append("header" if control_header or function_declaration else "(")
            function_declaration = False
        elif token == "{":
            groups.append("block" if statement_start else "{")
        elif kind != "word" and token != "*":
            function_declaration = False

        if token in {")", "}"}:
            regex_allowed = bool(groups) and groups.pop() in {"header", "block"}
        elif kind == "word":
            regex_allowed = token in JS_PREFIX_KEYWORDS and previous not in {".", "?."}
        else:
            regex_allowed = kind != "string" and token not in {"]", "++", "--", ".", "?."}
        control_header = (
            (token in JS_CONTROL_PARENS and previous not in {".", "?."})
            or (control_header and previous == "for" and token == "await")
        )
        previous = token


def literal_calls(source, callee, name_pattern):
    tokens = list(javascript_tokens(source))
    names = set()
    for index, candidate in enumerate(tokens):
        if candidate != ("word", callee):
            continue
        start = index + 1
        if tokens[start:start + 1] == [("punct", "?.")]:
            start += 1
        arguments = tokens[start:start + 3]
        if len(arguments) != 3:
            continue
        opening, first, following = arguments
        if opening == ("punct", "(") and first[0] == "string" and following[1] in {",", ")"}:
            name = first[1][1:-1]
            if re.fullmatch(name_pattern, name):
                names.add(name)
    return names


def invoked():
    """Command names app.js passes to invoke() as a literal string."""
    text = APP_JS.read_text(encoding="utf-8", errors="replace")
    return literal_calls(text, "invoke", r"[A-Za-z0-9_]+")


def registered():
    """Names inside the generate_handler! list, which is what Tauri exposes."""
    text = LIB_RS.read_text(encoding="utf-8", errors="replace")
    match = re.search(r"generate_handler!\s*\[(.*?)\]", text, re.S)
    if not match:
        return None
    body = re.sub(r"//[^\n]*", "", match.group(1))
    return {name.strip() for name in body.split(",") if name.strip()}


def listened():
    text = APP_JS.read_text(encoding="utf-8", errors="replace")
    return literal_calls(text, "listen", r"[A-Za-z0-9_-]+")


def emitted():
    names = set()
    for path in sorted(RUST_SRC.glob("*.rs")):
        text = path.read_text(encoding="utf-8", errors="replace")
        names |= set(re.findall(r'\.emit(?:_to)?\(\s*"([A-Za-z0-9_-]+)"', text))
    return names


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.parse_args(argv)

    handlers = registered()
    if handlers is None:
        print("No generate_handler! list found in src-tauri/src/lib.rs.", file=sys.stderr)
        return 2

    calls = invoked()
    unregistered = sorted(calls - handlers)
    if unregistered:
        print(
            "These commands are invoked from src/app.js but are not in the\n"
            "generate_handler! list in src-tauri/src/lib.rs, so they will fail at\n"
            "runtime with no compile error:\n\n"
            + "\n".join(f"  {name}" for name in unregistered),
            file=sys.stderr,
        )
        return 2

    heard = listened()
    sent = emitted()
    notes = []
    unheard = sorted(heard - sent)
    if unheard:
        notes.append(
            "listened for in app.js but never emitted from Rust: " + ", ".join(unheard)
        )
    if notes:
        message = "IPC seam: " + "; ".join(notes)
        print(message, file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
