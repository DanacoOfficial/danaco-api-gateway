#!/usr/bin/env python3
# Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
# Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
# https://github.com/DanacoOfficial | support@danaco-group.pl
#
# Module:           tools/verify/verify.py
# Responsibility:   Single command of the local full verification with levels, timing and the danaco/verification commit status.
# Dependencies:     git, python3 (standard library), programs from the program catalog found on PATH, tools/verify/configurability.py
# Author:           Danaco Official
# Version:          1.0.0
# License:          see the LICENSE file or https://www.danaco-group.pl
"""Pełna weryfikacja lokalna repozytorium Danaco: jedno polecenie z poziomami zamiast kontroli w GitHub Actions.

Poziomy uruchamiania: `pre-commit` (kilka sekund), `pre-push` (do 60 sekund, testy dotknięte zmianą), `full` (przed scaleniem) i `release`
(pełna weryfikacja z audytem zależności). Etapy: 1 poprawność statyczna, 2 testy, 3 jakość testów, 4 testy właściwości i kontraktowe,
5 konfigurowalność, 6 standard projektu i gitleaks, 7 audyt zależności. Program wywołuje wyłącznie programy z PATH; brak wymaganego programu
jest wynikiem `brak`, który w trybie `block` poziomów `full` i `release` jest niepowodzeniem. Wynik poziomu `full` albo `release` można
zgłosić jako status commita `danaco/verification` (opcja `--post-status`). Kody wyjścia: 0 zaliczone albo tryb `report`, 1 niepowodzenie, 2 błąd.
"""
from __future__ import annotations

import argparse
import concurrent.futures
import fnmatch
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass, field

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.realpath(__file__))
sys.path.insert(0, HERE)
import configurability  # noqa: E402

VERIFY_VERSION = "1.0.0"
CONFIG_FILE = ".github/verify.json"
EXCEPTIONS_FILE = ".github/verify-exceptions.tsv"
STATUS_CONTEXT = "danaco/verification"
MODES = ("report", "block")
LEVELS = {
    "pre-commit": ("static", "config", "standard", "secrets"),
    "pre-push": ("static", "tests", "config", "standard", "secrets"),
    "full": ("static", "tests", "quality", "property", "config", "standard", "secrets"),
    "release": ("static", "tests", "quality", "property", "config", "standard", "secrets", "audit"),
}
STAGE_NUMBERS = {"static": 1, "tests": 2, "quality": 3, "property": 4, "config": 5, "standard": 6, "secrets": 6, "audit": 7}
MANIFESTS = {"pyproject.toml": "python", "requirements.txt": "python", "package.json": "node", "go.mod": "go", "Cargo.toml": "rust"}
STACK_EXTENSIONS = {"python": (".py", ".toml"), "node": (".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", "package.json", "tsconfig.json"), "go": (".go", "go.mod", "go.sum"), "rust": (".rs", "Cargo.toml", "Cargo.lock")}
SKIPPED_DIRECTORIES = ("node_modules", "vendor", "target", "dist", "build", ".venv")
OUTPUT_TAIL_LINES = 25
DEFAULT_STEP_TIMEOUT = 1800
PRE_PUSH_BUDGET_SECONDS = 60


@dataclass
class Step:
    """Klasa Step opisuje wynik jednego kroku: nazwę, status (ok, fail, missing, skipped, warn), czas i końcówkę wyjścia."""

    stage: str
    name: str
    status: str
    seconds: float = 0.0
    detail: list[str] = field(default_factory=list)

    def failed(self, strict_missing: bool) -> bool:
        """Zwraca prawdę, gdy krok jest niepowodzeniem; brak programu liczy się tylko przy ścisłym trybie."""
        return self.status == "fail" or (self.status == "missing" and strict_missing)


def untracked_files(root: str) -> set[str]:
    """Zwraca pliki nieśledzone i niezignorowane repozytorium (stan przed i po przebiegu testów)."""
    names = git(root, "status", "--porcelain=v1", "-z", "--untracked-files=all").split("\0")
    return {name[3:] for name in names if name.startswith("?? ")}


def project_entries(root: str) -> set[str]:
    """Zwraca wpisy katalogu projektu poza katalogiem `repository` (głębokość do trzech poziomów); pusty zbiór, gdy repozytorium nie leży w projekcie."""
    if os.path.basename(root) != "repository":
        return set()
    project = os.path.dirname(root)
    found: set[str] = set()
    for directory, names, files in os.walk(project):
        depth = os.path.relpath(directory, project).count(os.sep)
        names[:] = [name for name in names if not (directory == project and name == "repository") and name not in (".git", "node_modules")]
        if depth >= 2:
            names[:] = []
        found.update(os.path.relpath(os.path.join(directory, name), project) + "/" for name in names)
        found.update(os.path.relpath(os.path.join(directory, name), project) for name in files)
    return found


class TestSandbox:
    """Klasa TestSandbox wykonuje regułę tests.leaves-no-files: przebieg testów dostaje własny katalog tymczasowy (TMPDIR), a po przebiegu nie może zostać
    w nim, w repozytorium ani w katalogu projektu żaden nowy plik ani katalog."""

    VARIABLES = ("TMPDIR", "TEMP", "TMP")

    def __init__(self, root: str) -> None:
        self.root = root
        self.directory = ""
        self.saved: dict[str, str | None] = {}
        self.untracked: set[str] = set()
        self.project: set[str] = set()
        self.started = 0.0

    def start(self) -> None:
        """Funkcja start tworzy katalog przebiegu, ustawia zmienne katalogu tymczasowego i zapisuje stan przed testami."""
        self.started = time.perf_counter()
        self.directory = tempfile.mkdtemp(prefix="verify-tests-")
        self.saved = {name: os.environ.get(name) for name in self.VARIABLES}
        for name in self.VARIABLES:
            os.environ[name] = self.directory
        self.untracked = untracked_files(self.root)
        self.project = project_entries(self.root)

    def finish(self) -> Step:
        """Funkcja finish porównuje stan po testach ze stanem przed, usuwa katalog przebiegu i przywraca zmienne; zwraca krok wyniku."""
        leaks = []
        for directory, names, files in os.walk(self.directory):
            leaks.extend(os.path.join(directory, name) + "/" for name in names)
            leaks.extend(os.path.join(directory, name) for name in files)
        leaks = [f"{os.path.relpath(path, self.directory)}: pozostało w katalogu tymczasowym przebiegu testów (TMPDIR); test sprząta po sobie przez TemporaryDirectory albo addCleanup" for path in sorted(leaks)]
        leaks += [f"{path}: nowy plik nieśledzony w repozytorium po przebiegu testów; test nie zapisuje w repozytorium, a plik tymczasowy kieruje do TMPDIR" for path in sorted(untracked_files(self.root) - self.untracked)]
        leaks += [f"{path}: nowy wpis w katalogu projektu po przebiegu testów; wyniki testów nie leżą w katalogu projektu" for path in sorted(project_entries(self.root) - self.project)]
        shutil.rmtree(self.directory, ignore_errors=True)
        for name, value in self.saved.items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value
        return Step("tests", "tests.leaves-no-files", "fail" if leaks else "ok", time.perf_counter() - self.started, leaks[:OUTPUT_TAIL_LINES])


GIT_LOCATION_VARIABLES = ("GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_PREFIX", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES")


def environment_without_git_location() -> dict[str, str]:
    """Funkcja zwraca środowisko bez zmiennych, którymi hook git wskazuje katalog repozytorium (GIT_DIR i podobne)."""
    return {name: value for name, value in os.environ.items() if name not in GIT_LOCATION_VARIABLES}


def git(root: str, *arguments: str, check: bool = False) -> str:
    """Uruchamia git w korzeniu repozytorium i zwraca wyjście standardowe."""
    done = subprocess.run(["git", "-C", root, *arguments], capture_output=True, text=True, check=False, env=environment_without_git_location())
    if check and done.returncode:
        raise RuntimeError(f"git {' '.join(arguments)}: {done.stderr.strip()}")
    return done.stdout


def repository_root() -> str:
    """Funkcja wyznacza korzeń repozytorium: katalog zawierający `tools/verify` ze skryptem, a gdy to się nie uda, `git rev-parse` w środowisku bez GIT_DIR."""
    script_root = os.path.dirname(os.path.dirname(HERE))
    if os.path.isfile(os.path.join(script_root, CONFIG_FILE)) or os.path.isdir(os.path.join(script_root, ".git")):
        return script_root
    for directory in (HERE, os.getcwd()):
        done = subprocess.run(["git", "-C", directory, "rev-parse", "--show-toplevel"], capture_output=True, text=True, check=False,
                              env=environment_without_git_location())
        if done.returncode == 0 and done.stdout.strip():
            return done.stdout.strip()
    return os.getcwd()


def load_config(root: str) -> dict:
    """Czyta konfigurację weryfikacji; brak pliku oznacza ustawienia domyślne."""
    path = os.path.join(root, CONFIG_FILE)
    if not os.path.exists(path):
        return {"mode": "report"}
    with open(path, encoding="utf-8") as stream:
        data = json.load(stream)
    if data.get("mode", "report") not in MODES:
        raise ValueError(f"pole mode w {CONFIG_FILE} ma wartość spoza {MODES}")
    return data


def tracked_files(root: str) -> list[str]:
    """Zwraca pliki śledzone przez git razem z plikami nowymi, które nie są ignorowane."""
    names = git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0")
    return sorted(name for name in names if name and os.path.exists(os.path.join(root, name)))


def changed_files(root: str, base: str, staged_only: bool) -> list[str]:
    """Zwraca pliki zmienione względem gałęzi bazowej (albo tylko zmiany w indeksie)."""
    if staged_only:
        names = git(root, "diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z").split("\0")
    else:
        merge_base = git(root, "merge-base", base, "HEAD").strip() or base
        names = git(root, "diff", "--name-only", "--diff-filter=ACMR", "-z", merge_base).split("\0")
        names += git(root, "ls-files", "-z", "--others", "--exclude-standard").split("\0")
    return sorted({name for name in names if name})


def find_components(root: str, files: list[str], config: dict) -> list[dict]:
    """Wykrywa składniki repozytorium po plikach manifestów albo bierze je z konfiguracji."""
    if config.get("components"):
        return config["components"]
    found: dict[tuple[str, str], dict] = {}
    for name in files:
        base = os.path.basename(name)
        parts = name.split("/")
        if base not in MANIFESTS or any(part in SKIPPED_DIRECTORIES for part in parts):
            continue
        directory = os.path.dirname(name) or "."
        found.setdefault((directory, MANIFESTS[base]), {"path": directory, "stack": MANIFESTS[base]})
    return sorted(found.values(), key=lambda item: (item["path"], item["stack"]))


def tool_path(name: str, config: dict) -> str | None:
    """Znajduje program na PATH albo w katalogu ze zmiennej DANACO_PROGRAMS_BIN."""
    extra = os.environ.get("DANACO_PROGRAMS_BIN", "")
    return shutil.which(name, path=os.pathsep.join(filter(None, [extra, os.environ.get("PATH", "")])))


def run_command(root: str, cwd: str, argv: list[str], timeout: int, environment: dict | None = None, keep: int = OUTPUT_TAIL_LINES) -> tuple[int, list[str]]:
    """Uruchamia polecenie i zwraca kod wyjścia oraz ostatnie wiersze wyjścia (wszystkie, gdy keep jest zerem)."""
    env = environment_without_git_location()
    env.update(environment or {})
    try:
        done = subprocess.run(argv, cwd=os.path.join(root, cwd), capture_output=True, text=True, timeout=timeout, env=env, check=False)
    except subprocess.TimeoutExpired:
        return 124, [f"przekroczono limit czasu {timeout} s"]
    lines = (done.stdout + done.stderr).strip().splitlines()
    return done.returncode, lines[-keep:] if keep else lines


def command_step(root: str, config: dict, stage: str, name: str, cwd: str, tool: str, argv: list[str], timeout: int = DEFAULT_STEP_TIMEOUT, environment: dict | None = None) -> Step:
    """Wykonuje jeden krok poleceniem z programu katalogu; brak programu daje status `missing`."""
    path = tool_path(tool, config)
    if path is None:
        return Step(stage, name, "missing", 0.0, [f"brak programu {tool} na PATH"])
    started = time.perf_counter()
    code, lines = run_command(root, cwd, [path, *argv[1:]], timeout, environment)
    return Step(stage, name, "ok" if code == 0 else "fail", time.perf_counter() - started, lines if code else [])


def component_changes(components: list[dict], changed: list[str] | None) -> dict[str, list[str] | None]:
    """Przypisuje zmienione pliki do najgłębiej leżącego składnika z pasującym rozszerzeniem; None oznacza wszystkie pliki składnika."""
    if changed is None:
        return {item["path"] + "|" + item["stack"]: None for item in components}
    result: dict[str, list[str] | None] = {item["path"] + "|" + item["stack"]: [] for item in components}
    for name in changed:
        owners = [item for item in components if item["path"] == "." or name.startswith(item["path"] + "/")]
        owners = [item for item in owners if name.endswith(STACK_EXTENSIONS.get(item["stack"], ()))]
        if not owners:
            continue
        owner = max(owners, key=lambda item: len(item["path"]) if item["path"] != "." else 0)
        prefix = "" if owner["path"] == "." else owner["path"] + "/"
        own = result[owner["path"] + "|" + owner["stack"]]
        if own is not None:
            own.append(name[len(prefix):])
    return result


def static_plan(component: dict, own: list[str] | None) -> list[tuple[str, str, list[str]]]:
    """Zwraca polecenia etapu 1 dla składnika: nazwa kroku, program i argumenty; own to zmienione pliki składnika (None oznacza cały składnik)."""
    stack = component["stack"]
    if own is not None and not own:
        return []
    if stack == "python":
        targets = ["."] if own is None else [item for item in own if item.endswith(".py")]
        if not targets:
            return []
        return [("ruff", "ruff", ["ruff", "check", "--no-cache", *targets]), ("mypy", "mypy", ["mypy", "--strict", "--no-incremental", *targets]),
                ("martwy kod", "vulture", ["vulture", *targets, "--min-confidence", "80"])]
    if stack == "node":
        return [("tsc", "tsc", ["tsc", "--noEmit", "--strict"]), ("oxlint", "oxlint", ["oxlint", "--deny-warnings"])]
    if stack == "go":
        return [("go vet", "go", ["go", "vet", "./..."]), ("staticcheck", "staticcheck", ["staticcheck", "./..."]), ("nilaway", "nilaway", ["nilaway", "./..."])]
    if stack == "rust":
        return [("cargo check", "cargo", ["cargo", "check", "--all-targets", "--locked"]), ("clippy", "cargo", ["cargo", "clippy", "--all-targets", "--locked", "--", "-D", "warnings"])]
    return []


def tests_plan(component: dict, touched_only: bool) -> list[tuple[str, str, list[str]]]:
    """Zwraca polecenia etapu 2 dla składnika: równoległe uruchomienie wszystkich testów jednostkowych i integracyjnych."""
    stack = component["stack"]
    if stack == "python":
        return [("pytest", "pytest", ["pytest", "-q", "-p", "no:cacheprovider", "-n", "auto", "--dist", "loadfile"])]
    if stack == "node":
        return [("vitest", "vitest", ["vitest", "run"] + (["--changed"] if touched_only else []))]
    if stack == "go":
        return [("gotestsum", "gotestsum", ["gotestsum", "--format", "dots", "--", "./..."])]
    if stack == "rust":
        return [("nextest", "cargo", ["cargo", "nextest", "run", "--locked"])]
    return []


def cycle_step(root: str, config: dict, component: dict) -> Step | None:
    """Wykrywa cykle importów Pythona z grafu `ruff analyze graph`; dla innych stosów zwraca None."""
    if component["stack"] != "python":
        return None
    path = tool_path("ruff", config)
    if path is None:
        return Step("static", f"cykle importów {component['path']}", "missing", 0.0, ["brak programu ruff na PATH"])
    started = time.perf_counter()
    done = subprocess.run([path, "analyze", "graph", "."], cwd=os.path.join(root, component["path"]), capture_output=True, text=True, check=False)
    if done.returncode:
        return Step("static", f"cykle importów {component['path']}", "fail", time.perf_counter() - started, done.stderr.strip().splitlines()[-OUTPUT_TAIL_LINES:])
    graph = json.loads(done.stdout or "{}")
    cycle = find_cycle(graph)
    detail = [" -> ".join(cycle)] if cycle else []
    return Step("static", f"cykle importów {component['path']}", "fail" if cycle else "ok", time.perf_counter() - started, detail)


def find_cycle(graph: dict[str, list[str]]) -> list[str]:
    """Zwraca pierwszy znaleziony cykl w grafie zależności (wierzchołek do listy sąsiadów) albo pustą listę."""
    state: dict[str, int] = {}
    stack: list[str] = []

    def visit(node: str) -> list[str]:
        state[node] = 1
        stack.append(node)
        for neighbour in graph.get(node, []):
            if state.get(neighbour, 0) == 1:
                return stack[stack.index(neighbour):] + [neighbour]
            if state.get(neighbour, 0) == 0:
                found = visit(neighbour)
                if found:
                    return found
        stack.pop()
        state[node] = 2
        return []

    for node in sorted(graph):
        if state.get(node, 0) == 0:
            found = visit(node)
            if found:
                return found
    return []


def run_plan(root: str, config: dict, stage: str, component: dict, plan: list[tuple[str, str, list[str]]], timeout: int) -> list[Step]:
    """Wykonuje plan poleceń składnika równolegle."""
    if not plan:
        return []
    label = component["path"]
    with concurrent.futures.ThreadPoolExecutor(max_workers=1 if component["stack"] == "rust" else len(plan)) as pool:
        futures = [pool.submit(command_step, root, config, stage, f"{name} {label}", component["path"], tool, argv, timeout) for name, tool, argv in plan]
        return [future.result() for future in futures]


def stage_static(root: str, config: dict, components: list[dict], changed: list[str] | None, timeout: int) -> list[Step]:
    """Analiza statyczna obejmuje kompilację i typy w trybie ścisłym, lintery, martwy kod i cykle importów."""
    steps: list[Step] = []
    owned = component_changes(components, changed)
    for component in components:
        steps += run_plan(root, config, "static", component, static_plan(component, owned[component["path"] + "|" + component["stack"]]), timeout)
        if changed is None:
            cycle = cycle_step(root, config, component)
            if cycle is not None:
                steps.append(cycle)
    return steps or [Step("static", "analiza statyczna", "skipped", 0.0, ["brak składników do sprawdzenia"])]


def repository_steps(root: str, config: dict, level: str, base: str, files: list[str], timeout: int) -> list[Step]:
    """Funkcja wykonuje kontrole repozytorium z etapu 1: białe znaki, skrypty powłoki (shellcheck) i commity (Conventional Commits, DCO)."""
    staged = level == "pre-commit"
    steps: list[Step] = []
    empty_tree = git(root, "hash-object", "-t", "tree", "/dev/null").strip()
    whitespace = ["git", "diff", "--cached", "--check"] if staged else ["git", "diff", "--check", empty_tree, "HEAD"]
    steps.append(command_step(root, config, "static", "białe znaki i końce wierszy", ".", "git", whitespace, timeout))
    scripts = [name for name in files if name.endswith(".sh") or name.startswith(".githooks/")]
    if scripts:
        steps.append(command_step(root, config, "static", "shellcheck", ".", "shellcheck", ["shellcheck", *scripts], timeout))
    commits = os.path.join(root, "tools", "ci", "check-commits.sh")
    if level != "pre-commit" and os.path.exists(commits) and git(root, "rev-parse", "--verify", "--quiet", base).strip():
        steps.append(command_step(root, config, "static", "commity", ".", "bash", ["bash", commits, base, "HEAD"], timeout))
    return steps


def stage_tests(root: str, config: dict, components: list[dict], touched_only: bool, base: str, timeout: int) -> list[Step]:
    """Uruchomienie testów obejmuje testy jednostkowe i integracyjne; w poziomie pre-push tylko testy dotknięte zmianą (danaco-quality-check)."""
    if touched_only:
        return [command_step(root, config, "tests", "testy dotknięte zmianą", ".", "danaco-quality-check", ["danaco-quality-check", "--base", base], timeout)]
    steps: list[Step] = []
    for component in components:
        steps += run_plan(root, config, "tests", component, tests_plan(component, False), timeout)
    return steps or [Step("tests", "testy", "skipped", 0.0, ["brak składników z testami"])]


def shell_tests(root: str, config: dict, timeout: int) -> list[Step]:
    """Testy powłoki repozytorium (`tests/run-all.sh`), jeśli skrypt istnieje."""
    script = os.path.join(root, "tests", "run-all.sh")
    if not os.path.exists(script):
        return []
    return [command_step(root, config, "tests", "testy repozytorium (tests/run-all.sh)", ".", "bash", ["bash", script], timeout)]


def stage_quality(root: str, config: dict, base: str, timeout: int) -> list[Step]:
    """Ocena jakości testów wymaga 100 procent pokrycia zmienionych linii, wyniku mutacji co najmniej 90 procent i zera testów-wydmuszek (danaco-quality-check --quality)."""
    path = tool_path("danaco-quality-check", config)
    if path is None:
        return [Step("quality", "jakość testów", "missing", 0.0, ["brak programu danaco-quality-check na PATH"])]
    limits = config.get("quality", {})
    command = [path, "--quality", "--json", "--base", base, "--coverage-min", str(limits.get("coverage", 100)), "--mutation-score-min", str(limits.get("mutation", 90))]
    started = time.perf_counter()
    try:
        done = subprocess.run(command, cwd=root, capture_output=True, text=True, timeout=timeout, check=False)
    except subprocess.TimeoutExpired:
        return [Step("quality", "jakość testów", "fail", time.perf_counter() - started, [f"przekroczono limit czasu {timeout} s"])]
    return [evaluate_quality(done.returncode, done.stdout, done.stderr, time.perf_counter() - started)]


def evaluate_quality(code: int, output: str, errors: str, seconds: float) -> Step:
    """Ocenia wynik JSON programu jakości: pole `ok`, przyczyny w `reasons` i kroki z opisem niepowodzenia."""
    try:
        data = json.loads(output)
    except ValueError:
        return Step("quality", "jakość testów", "ok" if code == 0 else "fail", seconds, [] if code == 0 else (output + errors).strip().splitlines()[-OUTPUT_TAIL_LINES:])
    if data.get("ok") and code == 0:
        return Step("quality", "jakość testów", "ok", seconds, [])
    problems = [f"przyczyna: {reason}" for reason in data.get("reasons", [])]
    for language in data.get("languages", []):
        for step in language.get("steps", []):
            if not step.get("ok", True):
                problems.append(f"{language.get('language', '?')}:{step.get('name', '?')}: {step.get('description', '')}".strip())
    return Step("quality", "jakość testów", "fail", seconds, problems or ["program jakości zakończył się niepowodzeniem"])


def stage_property(root: str, config: dict, components: list[dict], files: list[str], timeout: int) -> list[Step]:
    """Testy właściwości i kontraktowe obejmują testy z losowymi danymi (Hypothesis), kontraktowe (fixtures kontraktów) i Schemathesis wobec OpenAPI."""
    steps: list[Step] = []
    for component in components:
        if component["stack"] != "python":
            continue
        marker = config.get("property_marker", "property")
        steps.append(command_step(root, config, "property", f"testy właściwości {component['path']}", component["path"], "pytest",
                                  ["pytest", "-q", "-p", "no:cacheprovider", "-n", "auto", "-m", marker, "--hypothesis-seed=random"], timeout))
    contract = config.get("contract", {})
    for directory in contract.get("directories", ["contracts"]):
        if any(name.startswith(directory + "/") and "test" in os.path.basename(name) for name in files):
            steps += [command_step(root, config, "property", f"kontrakty {directory}", directory, "pytest", ["pytest", "-q", "-p", "no:cacheprovider", "."], timeout)]
    schema, url_variable = contract.get("openapi"), contract.get("base_url_variable")
    if schema and url_variable:
        base_url = os.environ.get(url_variable, "")
        if base_url:
            steps.append(command_step(root, config, "property", "Schemathesis", ".", "schemathesis", ["schemathesis", "run", schema, "--url", base_url], timeout))
        else:
            steps.append(Step("property", "Schemathesis", "skipped", 0.0, [f"zmienna {url_variable} nie wskazuje działającej aplikacji"]))
    steps = [step for step in steps if not (step.status == "fail" and any("no tests ran" in line or "deselected" in line for line in step.detail))]
    return steps or [Step("property", "testy właściwości i kontraktowe", "skipped", 0.0, ["brak testów oznaczonych jako właściwości ani katalogu kontraktów"])]


def stage_config(root: str, config: dict, files: list[str], scope: list[str] | None) -> list[Step]:
    """Test konfigurowalności obejmuje test konfigurowalności (wartości środowiska zapisane w kodzie, zgodność `.env.example` z odczytami zmiennych)."""
    started = time.perf_counter()
    selected = files if scope is None else scope
    contents: dict[str, str] = {}
    for name in files:
        if scope is not None and name not in selected:
            continue
        try:
            with open(os.path.join(root, name), encoding="utf-8") as stream:
                contents[name] = stream.read()
        except (OSError, UnicodeDecodeError):
            continue
    env_path = os.path.join(root, ".env.example")
    env_text = open(env_path, encoding="utf-8").read() if os.path.exists(env_path) and scope is None else None
    exceptions_path = os.path.join(root, EXCEPTIONS_FILE)
    exceptions_text = open(exceptions_path, encoding="utf-8").read() if os.path.exists(exceptions_path) else ""
    findings, errors = configurability.scan(contents, env_text, config.get("configurability", {}), exceptions_text)
    detail = errors + [item.render() for item in findings[:OUTPUT_TAIL_LINES]]
    if len(findings) > OUTPUT_TAIL_LINES:
        detail.append(f"… oraz {len(findings) - OUTPUT_TAIL_LINES} kolejnych ustaleń")
    return [Step("config", "konfigurowalność", "fail" if findings or errors else "ok", time.perf_counter() - started, detail)]


def stage_standard(root: str, staged: bool) -> list[Step]:
    """Kontrola standardu projektu obejmuje standard projektu, warstwa 1 (`tools/standard`); w pre-commit szybki podzbiór reguł."""
    script = os.path.join(root, "tools", "standard", "check-project-standard.py")
    if not os.path.exists(script):
        return [Step("standard", "standard projektu", "missing", 0.0, ["brak tools/standard/check-project-standard.py"])]
    started = time.perf_counter()
    code, lines = run_command(root, ".", [sys.executable, "-I", script, "--root", root, "--staged" if staged else "--full"], DEFAULT_STEP_TIMEOUT)
    return [Step("standard", "standard projektu", "ok" if code == 0 else "fail", time.perf_counter() - started, lines if code else [])]


def stage_secrets(root: str, config: dict, base: str, staged: bool) -> list[Step]:
    """Skan sekretów obejmuje gitleaks na zmianach w indeksie (pre-commit) albo na zakresie względem gałęzi bazowej."""
    path = tool_path("gitleaks", config)
    if path is None:
        return [Step("secrets", "gitleaks", "missing", 0.0, ["brak programu gitleaks na PATH"])]
    started = time.perf_counter()
    arguments = ["git", "--pre-commit", "--staged"] if staged else ["git", f"--log-opts={base}..HEAD"]
    code, lines = run_command(root, ".", [path, *arguments, "--no-banner", "--redact", "."], DEFAULT_STEP_TIMEOUT)
    return [Step("secrets", "gitleaks", "ok" if code == 0 else "fail", time.perf_counter() - started, lines if code else [])]


def stage_audit(root: str, config: dict, timeout: int) -> list[Step]:
    """Audyt zależności obejmuje audyt zależności osv-scanner z lokalnej bazy (poziom release)."""
    return [command_step(root, config, "audit", "audyt zależności", ".", "osv-scanner", ["osv-scanner", "scan", "source", "--offline", "-r", "."], timeout)]


def run_level(root: str, config: dict, level: str, base: str, only: set[str] | None) -> list[Step]:
    """Wykonuje etapy wybranego poziomu i zwraca kroki w kolejności etapów."""
    staged = level == "pre-commit"
    pre = level in ("pre-commit", "pre-push")
    files = tracked_files(root)
    changed = changed_files(root, base, staged) if pre else None
    components = find_components(root, files, config)
    timeout = int(config.get("step_timeout", DEFAULT_STEP_TIMEOUT))
    steps: list[Step] = []
    sandbox: TestSandbox | None = None
    for stage in LEVELS[level]:
        if only is not None and stage not in only and str(STAGE_NUMBERS[stage]) not in only:
            continue
        if stage in ("tests", "quality", "property") and sandbox is None:
            sandbox = TestSandbox(root)
            sandbox.start()
        if stage == "static":
            steps += stage_static(root, config, components, changed, timeout)
            steps += repository_steps(root, config, level, base, files if changed is None else [name for name in files if name in changed], timeout)
        elif stage == "tests":
            steps += stage_tests(root, config, components, level == "pre-push", base, timeout)
            steps += shell_tests(root, config, timeout)
        elif stage == "quality":
            steps += stage_quality(root, config, base, timeout)
        elif stage == "property":
            steps += stage_property(root, config, components, files, timeout)
        elif stage == "config":
            steps += stage_config(root, config, files, changed)
        elif stage == "standard":
            steps += stage_standard(root, staged)
        elif stage == "secrets":
            steps += stage_secrets(root, config, base, staged)
        elif stage == "audit":
            steps += stage_audit(root, config, timeout)
    if sandbox is not None:
        steps.append(sandbox.finish())
    return steps


def summarize(steps: list[Step], strict_missing: bool) -> tuple[bool, str]:
    """Zwraca wynik ogólny (prawda, gdy wszystko zaliczone) i jednowierszowe podsumowanie."""
    failed = [step for step in steps if step.failed(strict_missing)]
    counts = {status: sum(1 for step in steps if step.status == status) for status in ("ok", "fail", "missing", "skipped", "warn")}
    text = f"{counts['ok']} zaliczonych, {counts['fail']} niezaliczonych, {counts['missing']} bez programu, {counts['skipped']} pominiętych"
    return not failed, text


def post_status(root: str, state: str, description: str, target: str) -> tuple[bool, str]:
    """Zgłasza status commita `danaco/verification` przez API GitHub (bez GitHub Actions); wymaga czystego drzewa i zgodności z gałęzią zdalną."""
    remote = git(root, "config", "--get", "remote.origin.url").strip()
    slug = remote.removesuffix(".git").split("github.com")[-1].lstrip(":/")
    if not slug or "/" not in slug:
        return False, "nie udało się ustalić repozytorium GitHub z adresu zdalnego origin"
    sha = git(root, "rev-parse", "HEAD").strip()
    body = json.dumps({"state": state, "context": STATUS_CONTEXT, "description": description[:140], "target_url": target} if target else
                      {"state": state, "context": STATUS_CONTEXT, "description": description[:140]})
    done = subprocess.run(["gh", "api", "-X", "POST", f"repos/{slug}/statuses/{sha}", "--input", "-"], input=body, capture_output=True, text=True, check=False)
    if done.returncode:
        return False, done.stderr.strip().splitlines()[-1] if done.stderr.strip() else "błąd gh"
    return True, f"status {STATUS_CONTEXT}={state} dla {sha[:12]} w {slug}"


def build_parser() -> argparse.ArgumentParser:
    """Buduje parser argumentów polecenia."""
    parser = argparse.ArgumentParser(description="Pełna weryfikacja lokalna repozytorium Danaco.")
    parser.add_argument("--root", default="", help="katalog repozytorium (domyślnie korzeń repozytorium, w którym leży skrypt)")
    parser.add_argument("--level", choices=sorted(LEVELS), default="full", help="poziom uruchamiania (domyślnie full)")
    parser.add_argument("--only", default="", help="lista etapów po przecinku (nazwy albo numery 1-7), zawęża poziom")
    parser.add_argument("--base", default="", help="gałąź bazowa do porównania (domyślnie pole base z konfiguracji albo origin/main)")
    parser.add_argument("--mode", choices=MODES, default="", help="nadpisuje tryb z konfiguracji")
    parser.add_argument("--json", action="store_true", help="wynik w formacie JSON")
    parser.add_argument("--post-status", action="store_true", help="zgłasza wynik jako status commita danaco/verification (tylko full i release, czyste drzewo)")
    parser.add_argument("--target-url", default="", help="adres raportu w statusie commita")
    parser.add_argument("--version", action="version", version=f"verify {VERIFY_VERSION}")
    return parser


def main(argv: list[str] | None = None) -> int:
    """Funkcja main jest punktem wejścia polecenia."""
    arguments = build_parser().parse_args(argv)
    root = os.path.realpath(arguments.root) if arguments.root else repository_root()
    try:
        config = load_config(root)
    except (ValueError, OSError) as error:
        print(f"verify: błąd konfiguracji: {error}", file=sys.stderr)
        return 2
    mode = arguments.mode or config.get("mode", "report")
    base = arguments.base or config.get("base", "origin/main")
    only = {item.strip() for item in arguments.only.split(",") if item.strip()} or None
    started = time.perf_counter()
    steps = run_level(root, config, arguments.level, base, only)
    elapsed = time.perf_counter() - started
    strict_missing = mode == "block" and arguments.level in ("full", "release")
    passed, summary = summarize(steps, strict_missing)
    if arguments.json:
        print(json.dumps({"version": VERIFY_VERSION, "level": arguments.level, "mode": mode, "seconds": round(elapsed, 2), "passed": passed,
                          "steps": [{"stage": step.stage, "name": step.name, "status": step.status, "seconds": round(step.seconds, 2), "detail": step.detail} for step in steps]},
                         ensure_ascii=False, indent=2))
    else:
        for step in steps:
            print(f"{step.status:8} etap {STAGE_NUMBERS[step.stage]} {step.name} ({step.seconds:.1f} s)")
            for line in step.detail:
                print(f"           {line}")
    print(f"weryfikacja {VERIFY_VERSION}: poziom {arguments.level}, tryb {mode}, {summary}, czas {elapsed:.1f} s", file=sys.stderr)
    if arguments.level == "pre-push" and elapsed > PRE_PUSH_BUDGET_SECONDS:
        print(f"verify: ostrzeżenie: pre-push trwał dłużej niż {PRE_PUSH_BUDGET_SECONDS} s", file=sys.stderr)
    if arguments.post_status:
        if arguments.level not in ("full", "release") or only is not None:
            print("verify: status commita wymaga pełnego poziomu full albo release bez opcji --only", file=sys.stderr)
            return 2
        if git(root, "status", "--porcelain").strip():
            print("verify: drzewo robocze nie jest czyste; status nie zostanie zgłoszony", file=sys.stderr)
            return 2
        ok, message = post_status(root, "success" if passed else "failure", f"{arguments.level}: {summary}", arguments.target_url)
        print(f"verify: {message}", file=sys.stderr)
        if not ok:
            return 2
    return 0 if passed or mode == "report" else 1


if __name__ == "__main__":
    sys.exit(main())

# Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
# Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
# Support: support@danaco-group.pl
