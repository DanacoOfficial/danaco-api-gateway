#!/usr/bin/env python3
# Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
# Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
# https://github.com/DanacoOfficial | support@danaco-group.pl
#
# Module:           tools/verify/configurability.py
# Responsibility:   Level 5 of the verification: finds environment-dependent values written into code and checks environment variable documentation.
# Dependencies:     python3 (standard library only)
# Author:           Danaco Official
# Version:          1.0.0
# License:          see the LICENSE file or https://www.danaco-group.pl
"""Test konfigurowalności: wartości zależne od środowiska mają leżeć w zmiennych i konfiguracji, a nie w kodzie.

Moduł wykrywa w plikach kodu: ścieżki bezwzględne, adresy URL, adresy IP, nazwy hostów, porty, nazwy kont i baz zapisane literałem oraz liczby
magiczne w limitach i czasach. Sprawdza też zgodność zmiennych środowiska czytanych w kodzie z plikiem `.env.example` (w obie strony) i
wymaga, aby wartości domyślne zmiennych leżały tylko w module konfiguracji składnika. Wyjątki są w pliku `.github/verify-exceptions.tsv`;
każdy wiersz ma regułę, wzorzec ścieżki, wzorzec treści i uzasadnienie.
"""
from __future__ import annotations

import ast
import fnmatch
import io
import os
import re
import tokenize
from dataclasses import dataclass

CODE_EXTENSIONS = {".py": "python", ".ts": "script", ".tsx": "script", ".js": "script", ".jsx": "script", ".mjs": "script", ".go": "go", ".rs": "rust", ".sh": "shell"}
TEST_PATTERNS = ("tests/*", "*/tests/*", "test-suite/*", "*/test-suite/*", "*_test.go", "*.test.ts", "*.test.tsx", "*.spec.ts", "test_*.py", "*/test_*.py", "*/conftest.py")
DEFAULT_CONFIG_MODULES = ("*/config.*", "config.*", "*/settings.*", "settings.*", "*/config/*", "config/*", "*/constants.*", "constants.*")
ABSOLUTE_ROOTS = ("etc", "var", "usr", "home", "opt", "srv", "mnt", "data", "root", "run", "tmp", "media", "Users")
ALLOWED_ABSOLUTE = ("/dev/null", "/dev/stdin", "/dev/stdout", "/dev/stderr", "/usr/bin/env", "/bin/sh", "/bin/bash", "/usr/bin/python3")
ALLOWED_HOSTS = ("www.w3.org", "schemas.xmlsoap.org", "json-schema.org", "www.danaco-group.pl", "github.com", "docs.github.com", "spdx.org", "semver.org", "example.com", "example.org")
MAGIC_NAME = re.compile(r"(timeout|ttl|interval|delay|retries|retry|limit|max_|min_|batch|poll|backoff|expire|deadline|workers|threads|pool)", re.IGNORECASE)
URL = re.compile(r"""["'`](https?|wss?|postgres(?:ql)?|mysql|redis|amqp|mongodb|ftp|sftp)://([^"'`/\s:@]+:[^"'`/\s@]*@)?([^"'`/\s:]+)(:\d+)?""")
IPV4 = re.compile(r"""["'`](?:[^"'`]*[^\d."'`])?((?:\d{1,3}\.){3}\d{1,3})(?::\d+)?(?:/\d+)?["'`]""")
HOST_LITERAL = re.compile(r"""["'`]localhost(?::\d+)?["'`]""")
ABSOLUTE_PATH = re.compile(r"""["'`]((?:/(?:%s)(?:/[^"'`\s]*)?)|(?:[A-Za-z]:\\[^"'`\s]*))["'`]""" % "|".join(ABSOLUTE_ROOTS))
CREDENTIAL = re.compile(r"""\b(dbname|database|db_name|db_user|db_username|username|pguser|pgdatabase|user\s*(?==))\s*[=:]\s*["'`]([A-Za-z][\w.-]{1,})["'`]""", re.IGNORECASE)
PORT_ASSIGNMENT = re.compile(r"""\bport\s*(?:=|:|=>)\s*(\d{2,5})\b""", re.IGNORECASE)
MAGIC_ASSIGNMENT = re.compile(r"""\b([A-Za-z_]\w*)\s*(?::\s*[\w\[\], |]+)?\s*(?:=|:)\s*(\d+(?:\.\d+)?)\b(?!\s*[.\w])""")
ENV_READ_PATTERNS = (
    (re.compile(r"""os\.environ\[\s*["'](\w+)["']\s*\]"""), False),
    (re.compile(r"""os\.environ\.get\(\s*["'](\w+)["']\s*(,)?"""), True),
    (re.compile(r"""os\.getenv\(\s*["'](\w+)["']\s*(,)?"""), True),
    (re.compile(r"""process\.env\.(\w+)(\s*(?:\?\?|\|\|))?"""), True),
    (re.compile(r"""process\.env\[\s*["'](\w+)["']\s*\](\s*(?:\?\?|\|\|))?"""), True),
    (re.compile(r"""import\.meta\.env\.(\w+)(\s*(?:\?\?|\|\|))?"""), True),
    (re.compile(r"""os\.(?:Getenv|LookupEnv)\(\s*"(\w+)"\s*\)"""), False),
    (re.compile(r"""(?:std::)?env::var(?:_os)?\(\s*"(\w+)"\s*\)(\s*\.unwrap_or(?:_else|_default)?)?"""), True),
)
STANDARD_ENVIRONMENT = {"PATH", "HOME", "USER", "PWD", "SHELL", "TMPDIR", "LANG", "LC_ALL", "TERM", "CI", "NODE_ENV", "PYTHONPATH", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"}


@dataclass(frozen=True)
class Finding:
    """Klasa Finding opisuje pojedyncze ustalenie testu konfigurowalności."""

    rule: str
    path: str
    line: int
    text: str
    hint: str

    def render(self) -> str:
        """Zwraca ustalenie w jednym wierszu."""
        place = f"{self.path}:{self.line}" if self.line else self.path
        return f"[{self.rule}] {place}: {self.text} Poprawka: {self.hint}"


@dataclass(frozen=True)
class ExceptionRow:
    """Klasa ExceptionRow opisuje wyjątek z uzasadnieniem."""

    rule: str
    path: str
    pattern: str
    justification: str


def load_exceptions(text: str) -> tuple[list[ExceptionRow], list[str]]:
    """Czyta wykaz wyjątków i zwraca wyjątki oraz błędy: wiersz bez uzasadnienia jest błędem."""
    result: list[ExceptionRow] = []
    errors: list[str] = []
    for number, line in enumerate(text.splitlines(), 1):
        if not line.strip() or line.startswith("#"):
            continue
        fields = line.split("\t")
        if len(fields) < 4 or not fields[3].strip():
            errors.append(f"wiersz {number} wyjątków nie ma uzasadnienia (układ: reguła, wzorzec ścieżki, wzorzec treści, uzasadnienie)")
            continue
        result.append(ExceptionRow(fields[0], fields[1], fields[2], fields[3]))
    return result, errors


def is_excepted(finding: Finding, exceptions: list[ExceptionRow]) -> bool:
    """Sprawdza, czy ustalenie pokrywa wyjątek: ta sama reguła (albo `*`), pasujący wzorzec ścieżki i treści."""
    for item in exceptions:
        if item.rule not in ("*", finding.rule):
            continue
        if not fnmatch.fnmatch(finding.path, item.path):
            continue
        if item.pattern and item.pattern not in finding.text:
            continue
        return True
    return False


def matches_any(path: str, patterns: tuple[str, ...] | list[str]) -> bool:
    """Sprawdza, czy ścieżka pasuje do któregokolwiek wzorca."""
    return any(fnmatch.fnmatch(path, pattern) for pattern in patterns)


def strip_comment(line: str, language: str) -> str:
    """Usuwa komentarz do końca wiersza, jeśli znacznik komentarza stoi poza literałem."""
    marker = "#" if language in ("python", "shell") else "//"
    quote = ""
    for index, char in enumerate(line):
        if quote:
            if char == quote and line[index - 1] != "\\":
                quote = ""
        elif char in "\"'`":
            quote = char
        elif line.startswith(marker, index) and not (marker == "//" and line[max(0, index - 1)] == ":"):
            return line[:index]
    return line


def python_skipped_lines(source: str) -> set[int]:
    """Zwraca numery wierszy zajętych przez docstringi i komentarze Pythona, aby je pomijać."""
    skipped: set[int] = set()
    try:
        tree = ast.parse(source)
    except SyntaxError:
        return skipped
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Module)) and node.body:
            first = node.body[0]
            if isinstance(first, ast.Expr) and isinstance(first.value, ast.Constant) and isinstance(first.value.value, str):
                skipped.update(range(first.lineno, (first.end_lineno or first.lineno) + 1))
    try:
        for token in tokenize.generate_tokens(io.StringIO(source).readline):
            if token.type == tokenize.COMMENT:
                skipped.add(token.start[0])
    except (tokenize.TokenError, IndentationError):
        pass
    return skipped


def line_findings(path: str, number: int, line: str) -> list[Finding]:
    """Wykrywa wartości zależne od środowiska w jednym wierszu kodu bez komentarza."""
    found: list[Finding] = []
    for match in ABSOLUTE_PATH.finditer(line):
        if match.group(1) not in ALLOWED_ABSOLUTE:
            found.append(Finding("absolute-path", path, number, f"ścieżka bezwzględna {match.group(1)}", "Odczytaj ścieżkę ze zmiennej środowiska albo z konfiguracji składnika."))
    for match in URL.finditer(line):
        host = match.group(3)
        if host not in ALLOWED_HOSTS and not host.endswith(".example.com"):
            found.append(Finding("url", path, number, f"adres {match.group(0)[1:]} zapisany w kodzie", "Adres pochodzi ze zmiennej środowiska albo z konfiguracji."))
    for match in IPV4.finditer(line):
        octets = match.group(1).split(".")
        if all(0 <= int(part) <= 255 for part in octets) and not match.group(1).startswith(("0.0.0.", "255.")) and "version" not in line.lower():
            found.append(Finding("ip-address", path, number, f"adres IP {match.group(1)}", "Adres pochodzi ze zmiennej środowiska albo z konfiguracji."))
    if HOST_LITERAL.search(line):
        found.append(Finding("host", path, number, "nazwa hosta localhost zapisana w kodzie", "Nazwa hosta pochodzi ze zmiennej środowiska albo z konfiguracji."))
    for match in CREDENTIAL.finditer(line):
        found.append(Finding("account-name", path, number, f"nazwa konta lub bazy {match.group(2)} zapisana w kodzie", "Nazwa konta i bazy pochodzi ze zmiennej środowiska."))
    for match in PORT_ASSIGNMENT.finditer(line):
        found.append(Finding("port", path, number, f"port {match.group(1)} zapisany w kodzie", "Port pochodzi ze zmiennej środowiska albo z konfiguracji."))
    for match in MAGIC_ASSIGNMENT.finditer(line):
        name, value = match.group(1), match.group(2)
        if MAGIC_NAME.search(name) and float(value) > 1:
            found.append(Finding("magic-number", path, number, f"liczba {value} w {name}", "Limit albo czas zapisz w konfiguracji składnika i odczytaj z niej."))
    return found


def scan_lines(path: str, language: str, source: str) -> list[Finding]:
    """Wykrywa wartości zależne od środowiska zapisane literałem w wierszach kodu pliku."""
    findings: list[Finding] = []
    skipped = python_skipped_lines(source) if language == "python" else set()
    in_block = False
    for number, raw in enumerate(source.splitlines(), 1):
        stripped = raw.strip()
        if number in skipped or not stripped or stripped.startswith(("#", "//", "*", "--")):
            continue
        if language in ("script", "go", "rust"):
            if in_block:
                in_block = "*/" not in stripped
                continue
            if stripped.startswith("/*"):
                in_block = "*/" not in stripped
                continue
        findings += line_findings(path, number, strip_comment(raw, language))
    return findings


def environment_reads(source: str) -> list[tuple[str, int, bool]]:
    """Zwraca zmienne środowiska czytane w pliku: nazwę, wiersz i informację, czy czytanie ma wartość domyślną."""
    reads: list[tuple[str, int, bool]] = []
    for number, line in enumerate(source.splitlines(), 1):
        if line.lstrip().startswith(("#", "//")):
            continue
        for pattern, may_default in ENV_READ_PATTERNS:
            for match in pattern.finditer(line):
                has_default = bool(may_default and match.lastindex and match.lastindex >= 2 and match.group(2))
                reads.append((match.group(1), number, has_default))
    return reads


def documented_variables(text: str) -> set[str]:
    """Czyta nazwy zmiennych z pliku `.env.example`; wiersz zakomentowany `# NAZWA=` także opisuje zmienną."""
    names: set[str] = set()
    for line in text.splitlines():
        match = re.match(r"^\s*#?\s*([A-Z][A-Z0-9_]*)\s*=", line)
        if match:
            names.add(match.group(1))
    return names


def variable_findings(reads: dict[str, list[tuple[str, int]]], env_example: str, external: set[str]) -> list[Finding]:
    """Porównuje zmienne czytane w kodzie z opisanymi w `.env.example` w obie strony."""
    documented = documented_variables(env_example)
    findings: list[Finding] = []
    for name, places in sorted(reads.items()):
        if name not in documented and name not in external:
            findings.append(Finding("variable-undocumented", places[0][0], places[0][1], f"zmienna {name} jest czytana w kodzie, a `.env.example` jej nie opisuje", "Dopisz wiersz NAZWA= z opisem do `.env.example`."))
    for name in sorted(documented - set(reads) - external):
        findings.append(Finding("variable-unused", ".env.example", 0, f"zmienna {name} jest opisana, a kod jej nie czyta", "Usuń wiersz z `.env.example` albo dopisz zmienną do listy external_variables."))
    return findings


def scan(files: dict[str, str], env_example: str | None, config: dict, exceptions_text: str = "") -> tuple[list[Finding], list[str]]:
    """Wykonuje test konfigurowalności na plikach (ścieżka do treści) i zwraca ustalenia po wyjątkach oraz błędy konfiguracji."""
    exceptions, errors = load_exceptions(exceptions_text)
    config_modules = tuple(config.get("config_modules") or DEFAULT_CONFIG_MODULES)
    ignored = tuple(config.get("ignore") or ())
    external = set(config.get("external_variables") or ()) | STANDARD_ENVIRONMENT
    findings: list[Finding] = []
    reads: dict[str, list[tuple[str, int]]] = {}
    for path, source in sorted(files.items()):
        language = CODE_EXTENSIONS.get(os.path.splitext(path)[1])
        if language is None or matches_any(path, ignored):
            continue
        is_test = matches_any(path, TEST_PATTERNS)
        in_config = matches_any(path, config_modules)
        if not is_test and not in_config:
            findings += scan_lines(path, language, source)
        if is_test:
            continue
        for name, number, has_default in environment_reads(source):
            reads.setdefault(name, []).append((path, number))
            if has_default and not in_config:
                findings.append(Finding("default-outside-config", path, number, f"wartość domyślna zmiennej {name} poza modułem konfiguracji", "Wartości domyślne ustawia jeden moduł konfiguracji składnika."))
    if env_example is not None:
        findings += variable_findings(reads, env_example, external)
    return [item for item in findings if not is_excepted(item, exceptions)], errors

# Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
# Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
# Support: support@danaco-group.pl
