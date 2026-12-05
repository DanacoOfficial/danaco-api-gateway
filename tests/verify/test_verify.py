# Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
# Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
# https://github.com/DanacoOfficial | support@danaco-group.pl
#
# Module:           tests/verify/test_verify.py
# Responsibility:   Tests of the local full verification: configurability rules, component detection, levels, quality evaluation and commit status.
# Dependencies:     tools/verify/verify.py, tools/verify/configurability.py, git
# Author:           Danaco Official
# Version:          1.0.0
# License:          see the LICENSE file or https://www.danaco-group.pl
"""Testy pełnej weryfikacji lokalnej na tymczasowych repozytoriach git."""
import contextlib
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

for _name in [name for name in os.environ if name.startswith("GIT_")]:
    del os.environ[_name]

HERE = os.path.dirname(os.path.realpath(__file__))
VERIFY_DIRECTORY = os.path.join(HERE, "..", "..", "tools", "verify")
sys.dont_write_bytecode = True
sys.path.insert(0, VERIFY_DIRECTORY)
SPEC = importlib.util.spec_from_file_location("verify", os.path.join(VERIFY_DIRECTORY, "verify.py"))
verify = importlib.util.module_from_spec(SPEC)
sys.modules["verify"] = verify
SPEC.loader.exec_module(verify)
configurability = verify.configurability


def rules(source, path="app/service.py", env_example=None, config=None, exceptions=""):
    """Funkcja zwraca identyfikatory reguł ustaleń dla jednego pliku."""
    findings, _ = configurability.scan({path: source}, env_example, config or {}, exceptions)
    return sorted(item.rule for item in findings)


class ConfigurabilityTests(unittest.TestCase):
    def test_absolute_path_is_reported(self):
        self.assertEqual(rules('DATA = "/var/lib/app/data"\n'), ["absolute-path"])

    def test_allowed_absolute_path_is_ignored(self):
        self.assertEqual(rules('NULL = "/dev/null"\n'), [])

    def test_url_and_host_and_ip_are_reported(self):
        self.assertEqual(rules('A = "https://api.partner.pl/v1"\nB = "localhost"\nC = "10.1.2.3"\n'), ["host", "ip-address", "url"])

    def test_allowed_host_url_is_ignored(self):
        self.assertEqual(rules('SCHEMA = "https://json-schema.org/draft/2020-12/schema"\n'), [])

    def test_port_and_account_names_are_reported(self):
        self.assertEqual(rules('connect(port=5432, dbname="appdb")\n'), ["account-name", "port"])

    def test_magic_numbers_in_limits_are_reported(self):
        self.assertEqual(rules("RETRY_LIMIT = 5\ntimeout = 30\nname = 12\n"), ["magic-number", "magic-number"])

    def test_small_numbers_and_unrelated_names_are_ignored(self):
        self.assertEqual(rules("limit = 1\nindex = 7\n"), [])

    def test_comments_and_docstrings_are_ignored(self):
        source = '"""Opis: /var/lib/app oraz https://api.partner.pl."""\n# adres https://api.partner.pl\nx = 1  # port=8080\n'
        self.assertEqual(rules(source), [])

    def test_script_files_are_scanned_and_block_comments_skipped(self):
        source = '/* url "https://api.partner.pl" */\nconst a = "https://api.partner.pl";\n'
        self.assertEqual(rules(source, path="web/client.ts"), ["url"])

    def test_tests_and_config_modules_are_not_scanned_for_literals(self):
        self.assertEqual(rules('X = "/var/lib/a"\n', path="tests/test_a.py"), [])
        self.assertEqual(rules('X = "/var/lib/a"\n', path="app/config.py"), [])

    def test_default_outside_config_is_reported_and_inside_is_allowed(self):
        source = 'import os\nA = os.environ.get("APP_MODE", "dev")\n'
        self.assertEqual(rules(source, env_example="APP_MODE=\n"), ["default-outside-config"])
        self.assertEqual(rules(source, path="app/config.py", env_example="APP_MODE=\n"), [])

    def test_variable_documentation_is_checked_both_ways(self):
        source = 'import os\nA = os.environ["APP_MODE"]\n'
        self.assertEqual(rules(source, env_example="# opis\nOTHER=\n"), ["variable-undocumented", "variable-unused"])
        self.assertEqual(rules(source, env_example="APP_MODE=\n"), [])

    def test_script_environment_reads_with_and_without_defaults(self):
        reads = configurability.environment_reads('const a = process.env.A ?? "x";\nconst b = process.env["B"];\nos.Getenv("C")\nenv::var("D")\n')
        self.assertEqual([(name, has_default) for name, _, has_default in reads], [("A", True), ("B", False), ("C", False), ("D", False)])

    def test_external_variables_are_not_reported(self):
        self.assertEqual(rules('import os\nA = os.environ["PLATFORM_VAR"]\n', env_example="", config={"external_variables": ["PLATFORM_VAR"]}), [])

    def test_exception_with_justification_removes_finding(self):
        exceptions = "url\tapp/*.py\tpartner.pl\tadres publiczny dostawcy zapisany w umowie\n"
        self.assertEqual(rules('A = "https://api.partner.pl/v1"\n', exceptions=exceptions), [])

    def test_exception_without_justification_is_an_error(self):
        _, errors = configurability.scan({}, None, {}, "url\tapp/*.py\tpartner.pl\t\n")
        self.assertEqual(len(errors), 1)

    def test_exception_pattern_must_match_the_text(self):
        exceptions = "url\tapp/*.py\tinny.pl\tuzasadnienie\n"
        self.assertEqual(rules('A = "https://api.partner.pl/v1"\n', exceptions=exceptions), ["url"])

    def test_finding_is_rendered_in_one_line(self):
        finding = configurability.Finding("url", "a.py", 3, "tekst", "poprawka")
        self.assertEqual(finding.render(), "[url] a.py:3: tekst Poprawka: poprawka")
        self.assertEqual(configurability.Finding("variable-unused", ".env.example", 0, "t", "p").render(), "[variable-unused] .env.example: t Poprawka: p")


class PureFunctionTests(unittest.TestCase):
    def test_find_cycle_returns_the_cycle_or_nothing(self):
        self.assertEqual(verify.find_cycle({"a": ["b"], "b": ["a"]}), ["a", "b", "a"])
        self.assertEqual(verify.find_cycle({"a": ["b"], "b": []}), [])
        self.assertEqual(verify.find_cycle({}), [])

    def test_components_are_detected_from_manifests_and_skip_vendored_directories(self):
        files = ["pyproject.toml", "web/package.json", "web/node_modules/x/package.json", "svc/go.mod", "rs/Cargo.toml", "README.md"]
        found = verify.find_components("/unused", files, {})
        self.assertEqual([(item["path"], item["stack"]) for item in found], [(".", "python"), ("rs", "rust"), ("svc", "go"), ("web", "node")])

    def test_components_from_configuration_take_precedence(self):
        configured = [{"path": "x", "stack": "go"}]
        self.assertEqual(verify.find_components("/unused", ["pyproject.toml"], {"components": configured}), configured)

    def test_static_plan_depends_on_stack_and_changed_files(self):
        python = {"path": ".", "stack": "python"}
        self.assertEqual([item[0] for item in verify.static_plan(python, None)], ["ruff", "mypy", "martwy kod"])
        self.assertEqual(verify.static_plan(python, []), [])
        self.assertEqual(verify.static_plan(python, ["pyproject.toml"]), [])
        self.assertEqual(verify.static_plan(python, ["a.py"])[0][2][-1], "a.py")
        self.assertEqual(len(verify.static_plan({"path": "web", "stack": "node"}, ["a.ts"])), 2)
        self.assertEqual(len(verify.static_plan({"path": ".", "stack": "go"}, None)), 3)
        self.assertEqual(len(verify.static_plan({"path": ".", "stack": "rust"}, None)), 2)
        self.assertEqual(verify.static_plan({"path": ".", "stack": "unknown"}, None), [])

    def test_changes_belong_to_the_deepest_matching_component(self):
        components = [{"path": ".", "stack": "rust"}, {"path": "app", "stack": "node"}, {"path": "svc", "stack": "python"}]
        owned = verify.component_changes(components, ["src/a.rs", "app/x.ts", "app/readme.md", "svc/b.py", "svc/c.rs", "Cargo.toml"])
        self.assertEqual(owned, {".|rust": ["src/a.rs", "svc/c.rs", "Cargo.toml"], "app|node": ["x.ts"], "svc|python": ["b.py"]})
        self.assertEqual(verify.component_changes(components, ["note.md"]), {".|rust": [], "app|node": [], "svc|python": []})
        self.assertEqual(verify.component_changes(components, None), {".|rust": None, "app|node": None, "svc|python": None})

    def test_tests_plan_is_parallel_and_touched_only_for_node(self):
        self.assertIn("-n", verify.tests_plan({"path": ".", "stack": "python"}, False)[0][2])
        self.assertIn("--changed", verify.tests_plan({"path": ".", "stack": "node"}, True)[0][2])
        self.assertNotIn("--changed", verify.tests_plan({"path": ".", "stack": "node"}, False)[0][2])
        self.assertEqual(verify.tests_plan({"path": ".", "stack": "go"}, False)[0][1], "gotestsum")
        self.assertEqual(verify.tests_plan({"path": ".", "stack": "rust"}, False)[0][2][:3], ["cargo", "nextest", "run"])
        self.assertEqual(verify.tests_plan({"path": ".", "stack": "unknown"}, False), [])

    def test_quality_evaluation_uses_the_program_verdict(self):
        good = verify.evaluate_quality(0, json.dumps({"ok": True}), "", 1.0)
        self.assertEqual((good.status, good.detail), ("ok", []))
        bad = verify.evaluate_quality(1, json.dumps({"ok": False, "reasons": ["js:mutation"], "languages": [
            {"language": "js", "steps": [{"name": "mutation", "ok": False, "description": "wynik 40%"}, {"name": "oxlint", "ok": True}]}]}), "", 1.0)
        self.assertEqual(bad.status, "fail")
        self.assertEqual(bad.detail, ["przyczyna: js:mutation", "js:mutation: wynik 40%"])
        plain = verify.evaluate_quality(1, "nie json", "błąd", 1.0)
        self.assertEqual((plain.status, plain.detail), ("fail", ["nie jsonbłąd"]))
        self.assertEqual(verify.evaluate_quality(0, "nie json", "", 1.0).status, "ok")

    def test_missing_program_fails_only_in_strict_mode(self):
        steps = [verify.Step("static", "a", "ok"), verify.Step("static", "b", "missing")]
        self.assertTrue(verify.summarize(steps, False)[0])
        passed, text = verify.summarize(steps, True)
        self.assertFalse(passed)
        self.assertIn("1 bez programu", text)

    def test_levels_nest(self):
        self.assertLess(set(verify.LEVELS["pre-commit"]), set(verify.LEVELS["pre-push"]))
        self.assertLess(set(verify.LEVELS["pre-push"]), set(verify.LEVELS["full"]))
        self.assertLess(set(verify.LEVELS["full"]), set(verify.LEVELS["release"]))
        self.assertIn("audit", verify.LEVELS["release"])
        self.assertNotIn("audit", verify.LEVELS["full"])


class RepositoryCase(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = self.directory.name
        for command in (["init", "-q", "-b", "main"], ["config", "user.email", "a@b.c"], ["config", "user.name", "Test"]):
            subprocess.run(["git", "-C", self.root, *command], check=True)

    def write(self, path, text):
        full = os.path.join(self.root, path)
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, "w", encoding="utf-8") as stream:
            stream.write(text)

    def commit(self, message="init"):
        subprocess.run(["git", "-C", self.root, "add", "-A"], check=True)
        subprocess.run(["git", "-C", self.root, "commit", "-q", "-m", message], check=True)


class LevelTests(RepositoryCase):
    def test_config_stage_reports_a_finding_and_a_clean_tree(self):
        self.write("app/service.py", 'URL = "https://api.partner.pl"\n')
        self.commit()
        steps = verify.run_level(self.root, {"mode": "block"}, "full", "main", {"config"})
        self.assertEqual([(step.stage, step.status) for step in steps], [("config", "fail")])
        self.write("app/service.py", "URL = 1\n")
        self.commit("fix")
        self.assertEqual(verify.run_level(self.root, {}, "full", "main", {"5"})[0].status, "ok")

    def test_standard_stage_is_missing_without_the_check(self):
        self.write("README.md", "# a\n")
        self.commit()
        step = verify.stage_standard(self.root, False)[0]
        self.assertEqual(step.status, "missing")

    def test_standard_stage_runs_the_installed_check(self):
        self.write("tools/standard/check-project-standard.py", "import sys\nsys.exit(0)\n")
        self.commit()
        self.assertEqual(verify.stage_standard(self.root, True)[0].status, "ok")
        self.write("tools/standard/check-project-standard.py", "import sys\nsys.exit(1)\n")
        self.assertEqual(verify.stage_standard(self.root, False)[0].status, "fail")

    def test_pre_commit_scopes_to_staged_files(self):
        self.write("a.py", 'A = "https://api.partner.pl"\n')
        self.commit()
        self.write("b.py", "B = 1\n")
        subprocess.run(["git", "-C", self.root, "add", "b.py"], check=True)
        changed = verify.changed_files(self.root, "main", True)
        self.assertEqual(changed, ["b.py"])
        step = verify.stage_config(self.root, {}, verify.tracked_files(self.root), changed)[0]
        self.assertEqual(step.status, "ok")

    def test_changed_files_include_new_untracked_files(self):
        self.write("a.py", "A = 1\n")
        self.commit()
        self.write("c.py", "C = 1\n")
        self.assertEqual(verify.changed_files(self.root, "main", False), ["c.py"])

    def test_secrets_stage_is_missing_without_gitleaks(self):
        with mock.patch.object(verify, "tool_path", return_value=None):
            self.assertEqual(verify.stage_secrets(self.root, {}, "main", True)[0].status, "missing")

    def test_missing_tool_gives_a_missing_step(self):
        with mock.patch.object(verify, "tool_path", return_value=None):
            step = verify.command_step(self.root, {}, "static", "ruff", ".", "ruff", ["ruff"])
        self.assertEqual((step.status, step.detail), ("missing", ["brak programu ruff na PATH"]))

    def test_command_step_reports_success_and_failure(self):
        python = sys.executable
        with mock.patch.object(verify, "tool_path", return_value=python):
            ok = verify.command_step(self.root, {}, "tests", "t", ".", "python", ["python", "-c", "pass"])
            bad = verify.command_step(self.root, {}, "tests", "t", ".", "python", ["python", "-c", "import sys; print('x'); sys.exit(3)"])
        self.assertEqual(ok.status, "ok")
        self.assertEqual((bad.status, bad.detail), ("fail", ["x"]))

    def test_timeout_is_a_failure(self):
        code, lines = verify.run_command(self.root, ".", [sys.executable, "-c", "import time; time.sleep(5)"], 1)
        self.assertEqual((code, lines), (124, ["przekroczono limit czasu 1 s"]))

    def test_property_stage_skips_without_tests(self):
        step = verify.stage_property(self.root, {}, [], [], 10)[0]
        self.assertEqual(step.status, "skipped")

    def test_property_stage_skips_schemathesis_without_application_address(self):
        config = {"contract": {"directories": [], "openapi": "openapi.json", "base_url_variable": "VERIFY_TEST_APP_URL"}}
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("VERIFY_TEST_APP_URL", None)
            steps = verify.stage_property(self.root, config, [], [], 10)
        self.assertEqual((steps[0].name, steps[0].status), ("Schemathesis", "skipped"))

    def test_audit_stage_uses_osv_scanner_offline(self):
        calls = []
        with mock.patch.object(verify, "command_step", side_effect=lambda *args, **kwargs: calls.append(args) or verify.Step("audit", "a", "ok")):
            verify.stage_audit(self.root, {}, 10)
        self.assertIn("--offline", calls[0][6])


class RootTests(RepositoryCase):
    def install(self):
        """Funkcja kopiuje narzędzia weryfikacji do tymczasowego repozytorium i zapisuje konfigurację."""
        target = os.path.join(self.root, "tools", "verify")
        os.makedirs(target)
        for name in ("verify.py", "configurability.py"):
            with open(os.path.join(VERIFY_DIRECTORY, name), encoding="utf-8") as source, open(os.path.join(target, name), "w", encoding="utf-8") as stream:
                stream.write(source.read())
        self.write(".github/verify.json", json.dumps({"mode": "report"}))
        self.write("a.py", "A = 1\n")
        self.commit()

    def run_script(self, directory, *arguments, **environment):
        done = subprocess.run([sys.executable, "-I", os.path.join(self.root, "tools", "verify", "verify.py"), *arguments, "--level", "pre-commit", "--only", "config", "--json"],
                              cwd=directory, capture_output=True, text=True, check=False, env={**os.environ, **environment})
        return done.returncode, done.stdout, done.stderr

    def test_hook_environment_and_other_directories_do_not_change_the_root(self):
        self.install()
        for directory, environment in ((os.path.join(self.root, "tools", "verify"), {"GIT_DIR": ".git"}), (tempfile.gettempdir(), {}),
                                       (os.path.join(self.root, "tools"), {"GIT_DIR": os.path.join(self.root, ".git"), "GIT_WORK_TREE": os.path.join(self.root, "tools")})):
            code, output, errors = self.run_script(directory, **environment)
            self.assertEqual(code, 0, errors)
            self.assertEqual([step["stage"] for step in json.loads(output)["steps"]], ["config"], (directory, environment))

    def test_explicit_root_wins_over_the_script_location(self):
        self.install()
        other = tempfile.TemporaryDirectory()
        self.addCleanup(other.cleanup)
        subprocess.run(["git", "-C", other.name, "init", "-q"], check=True)
        code, output, errors = self.run_script(self.root, "--root", other.name)
        self.assertEqual(code, 0, errors)
        self.assertIn("tryb report", errors)

    def test_template_hooks_pass_the_root(self):
        hooks = os.path.join(HERE, "..", "..", ".githooks")
        for name in ("pre-commit", "pre-push"):
            with open(os.path.join(hooks, name), encoding="utf-8") as stream:
                self.assertIn('--root "$root"', stream.read(), name)


class SandboxTests(RepositoryCase):
    def run_sandbox(self, action):
        """Funkcja uruchamia akcję między startem a końcem piaskownicy przebiegu testów i zwraca krok wyniku."""
        sandbox = verify.TestSandbox(self.root)
        sandbox.start()
        self.addCleanup(shutil_rmtree, sandbox.directory)
        action(sandbox)
        return sandbox.finish()

    def test_clean_run_passes_and_restores_the_environment(self):
        before = os.environ.get("TMPDIR")
        step = self.run_sandbox(lambda sandbox: None)
        self.assertEqual((step.name, step.status, step.detail), ("tests.leaves-no-files", "ok", []))
        self.assertEqual(os.environ.get("TMPDIR"), before)

    def test_environment_points_to_the_run_directory_during_the_run(self):
        seen = []
        self.run_sandbox(lambda sandbox: seen.append((os.environ["TMPDIR"], sandbox.directory)))
        self.assertEqual(seen[0][0], seen[0][1])

    def test_file_left_in_the_run_directory_is_reported_with_its_place(self):
        def action(sandbox):
            with open(os.path.join(sandbox.directory, "leak.txt"), "w", encoding="utf-8") as stream:
                stream.write("x")
            os.makedirs(os.path.join(sandbox.directory, "left-dir"))
        step = self.run_sandbox(action)
        self.assertEqual(step.status, "fail")
        self.assertTrue(any(line.startswith("leak.txt: pozostało w katalogu tymczasowym") for line in step.detail))
        self.assertTrue(any(line.startswith("left-dir: pozostało") for line in step.detail))

    def test_run_directory_is_removed_after_the_check(self):
        sandbox = verify.TestSandbox(self.root)
        sandbox.start()
        sandbox.finish()
        self.assertFalse(os.path.exists(sandbox.directory))

    def test_new_untracked_file_in_the_repository_is_reported(self):
        self.write("a.py", "A = 1\n")
        self.commit()
        step = self.run_sandbox(lambda sandbox: self.write("test-result.txt", "x"))
        self.assertEqual(step.status, "fail")
        self.assertTrue(any(line.startswith("test-result.txt: nowy plik nieśledzony") for line in step.detail))

    def test_files_that_existed_before_the_run_are_not_reported(self):
        self.write("a.py", "A = 1\n")
        self.commit()
        self.write("draft.txt", "x")
        self.assertEqual(self.run_sandbox(lambda sandbox: None).status, "ok")

    def test_new_entry_in_the_project_directory_is_reported(self):
        project = os.path.join(self.root, "project")
        repository = os.path.join(project, "repository")
        os.makedirs(repository)
        subprocess.run(["git", "-C", repository, "init", "-q", "-b", "main"], check=True)
        sandbox = verify.TestSandbox(repository)
        sandbox.start()
        self.addCleanup(shutil_rmtree, sandbox.directory)
        os.makedirs(os.path.join(project, "worktrees"))
        with open(os.path.join(project, "worktrees", "left.txt"), "w", encoding="utf-8") as stream:
            stream.write("x")
        step = sandbox.finish()
        self.assertEqual(step.status, "fail")
        self.assertTrue(any(line.startswith("worktrees/") and "katalogu projektu" in line for line in step.detail))

    def test_project_entries_are_empty_outside_a_project_layout(self):
        self.assertEqual(verify.project_entries(self.root), set())

    def test_levels_with_tests_add_the_check_and_levels_without_tests_do_not(self):
        self.write("a.py", "A = 1\n")
        self.commit()
        with_tests = verify.run_level(self.root, {}, "full", "main", {"2"})
        self.assertIn("tests.leaves-no-files", [step.name for step in with_tests])
        without_tests = verify.run_level(self.root, {}, "full", "main", {"5"})
        self.assertNotIn("tests.leaves-no-files", [step.name for step in without_tests])


def shutil_rmtree(path):
    """Funkcja usuwa katalog bez błędu, gdy już go nie ma."""
    import shutil
    shutil.rmtree(path, ignore_errors=True)


class MainTests(RepositoryCase):
    def run_main(self, *arguments):
        output, errors = io.StringIO(), io.StringIO()
        with mock.patch.object(verify, "repository_root", return_value=self.root), contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
            code = verify.main(list(arguments))
        return code, output.getvalue(), errors.getvalue()

    def test_report_mode_never_fails(self):
        self.write("app/s.py", 'U = "https://api.partner.pl"\n')
        self.commit()
        code, output, errors = self.run_main("--level", "full", "--only", "config", "--base", "main")
        self.assertEqual(code, 0)
        self.assertIn("fail", output)
        self.assertIn("tryb report", errors)

    def test_block_mode_fails_and_json_output_is_valid(self):
        self.write(".github/verify.json", json.dumps({"mode": "block"}))
        self.write("app/s.py", 'U = "https://api.partner.pl"\n')
        self.commit()
        code, output, _ = self.run_main("--level", "full", "--only", "config", "--json", "--base", "main")
        self.assertEqual(code, 1)
        self.assertFalse(json.loads(output)["passed"])

    def test_invalid_mode_in_configuration_is_an_error(self):
        self.write(".github/verify.json", json.dumps({"mode": "inny"}))
        self.commit()
        code, _, errors = self.run_main("--level", "full", "--only", "config")
        self.assertEqual(code, 2)
        self.assertIn("błąd konfiguracji", errors)

    def test_status_requires_full_level_and_clean_tree(self):
        self.write("README.md", "# a\n")
        self.commit()
        self.assertEqual(self.run_main("--level", "pre-push", "--post-status", "--only", "config")[0], 2)
        self.assertEqual(self.run_main("--level", "full", "--post-status", "--only", "config")[0], 2)
        self.write("dirty.txt", "x\n")
        self.assertEqual(self.run_main("--level", "full", "--post-status")[0], 2)

    def test_status_is_posted_for_the_head_commit(self):
        self.write("README.md", "# a\n")
        self.commit()
        subprocess.run(["git", "-C", self.root, "remote", "add", "origin", "git@github.com:AcmeOrg/acme.git"], check=True)
        sent = {}

        def dispatch(command, **kwargs):
            if command[0] != "gh":
                return REAL_RUN(command, **kwargs)
            sent["command"], sent["body"] = command, json.loads(kwargs["input"])
            return subprocess.CompletedProcess(command, 0, "", "")

        with mock.patch.object(verify.subprocess, "run", side_effect=dispatch):
            ok, message = verify.post_status(self.root, "success", "full: ok", "https://report.example.com/1")
        self.assertTrue(ok, message)
        head = subprocess.run(["git", "-C", self.root, "rev-parse", "HEAD"], capture_output=True, text=True, check=True).stdout.strip()
        self.assertEqual(sent["command"][:4], ["gh", "api", "-X", "POST"])
        self.assertTrue(sent["command"][4].endswith(f"AcmeOrg/acme/statuses/{head}"))
        self.assertEqual((sent["body"]["context"], sent["body"]["state"]), ("danaco/verification", "success"))

    def test_status_without_github_remote_fails(self):
        self.write("README.md", "# a\n")
        self.commit()
        ok, _ = verify.post_status(self.root, "success", "x", "")
        self.assertFalse(ok)


REAL_RUN = subprocess.run

if __name__ == "__main__":
    unittest.main()

# Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
# Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
# Support: support@danaco-group.pl
