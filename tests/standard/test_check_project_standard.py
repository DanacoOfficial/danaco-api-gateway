# Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
# Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
# https://github.com/DanacoOfficial | support@danaco-group.pl
#
# Module:           tests/standard/test_check_project_standard.py
# Responsibility:   Tests of the layer 1 checks: compliant and non-compliant trees, modes, exceptions, staged subset, speed.
# Dependencies:     tools/standard/check-project-standard.py, git
# Author:           Danaco Official
# Version:          1.0.0
# License:          see the LICENSE file or https://www.danaco-group.pl
"""Testy kontroli standardu projektu (warstwa 1) na tymczasowych repozytoriach git."""
import contextlib
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

for _name in [name for name in os.environ if name.startswith("GIT_")]:
    del os.environ[_name]

HERE = os.path.dirname(os.path.realpath(__file__))
CHECKER = os.path.join(HERE, "..", "..", "tools", "standard", "check-project-standard.py")
SPEC = importlib.util.spec_from_file_location("check_project_standard", CHECKER)
checker = importlib.util.module_from_spec(SPEC)
sys.dont_write_bytecode = True
sys.modules["check_project_standard"] = checker
SPEC.loader.exec_module(checker)

BASE_FILES = {
    "README.md": "# Projekt\n", "CONTRIBUTING.md": "# Wkład\n", "SECURITY.md": "# Bezpieczeństwo\n", "CHANGELOG.md": "# Zmiany\n",
    "LICENSE": "All rights reserved\n", ".gitignore": "build/\n", ".github/CODEOWNERS": "* @owner\n",
    "apps/web/README.md": "# web\n", "deploy/README.md": "# deploy\n", "docs/README.md": "# docs\n", "tests/README.md": "# tests\n",
}


class Repository:
    """Klasa tworzy tymczasowe repozytorium git z plikami dodanymi do indeksu."""

    def __init__(self, profile="aplikacja", mode="block", host_independent=False, files=None, only=None, header_exempt=("**",)):
        self.directory = tempfile.TemporaryDirectory()
        self.root = self.directory.name
        subprocess.run(["git", "init", "-q"], cwd=self.root, check=True)
        config = {"schema": "danaco.project-standard/1", "profile": profile, "mode": mode, "host_independent": host_independent,
                  "root_allow": [], "case_exempt": [], "header_exempt": list(header_exempt)}
        self.write(".github/project-standard.json", json.dumps(config))
        for path, text in (only if only is not None else {**BASE_FILES, **(files or {})}).items():
            self.write(path, text)
        self.add()

    def write(self, path, text, executable=False):
        full = os.path.join(self.root, path)
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, "w", encoding="utf-8") as stream:
            stream.write(text)
        if executable:
            os.chmod(full, 0o755)

    def add(self):
        subprocess.run(["git", "add", "-A"], cwd=self.root, check=True)

    def run(self, *arguments):
        output, errors = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
            code = checker.main(["--root", self.root, "--format", "tsv", *arguments])
        rules = [line.split("\t")[0] for line in output.getvalue().splitlines() if "\t" in line]
        return code, rules, errors.getvalue()

    def close(self):
        self.directory.cleanup()


class CheckerCase(unittest.TestCase):
    def repository(self, **options):
        repository = Repository(**options)
        self.addCleanup(repository.close)
        return repository

    def assertViolation(self, rule, **options):
        repository = self.repository(**{key: value for key, value in options.items() if key in ("profile", "mode", "host_independent", "files", "only", "header_exempt")})
        for path, text in options.get("late", {}).items():
            repository.write(path, text, executable=path.endswith("run-once.sh"))
        repository.add()
        code, rules, _ = repository.run("--full")
        self.assertIn(rule, rules)
        self.assertEqual(code, 1)


class CompliantTests(CheckerCase):
    def test_compliant_tree_has_no_violations(self):
        code, rules, _ = self.repository().run("--full")
        self.assertEqual((code, rules), (0, []))

    def test_archive_profile_needs_only_readme(self):
        repository = self.repository(profile="archiwum", only={"README.md": "# Archiwum\n"})
        code, rules, _ = repository.run("--full")
        self.assertEqual((code, rules), (0, []))


class HostPathTests(CheckerCase):
    def host_rules(self, source):
        """Funkcja zwraca identyfikatory naruszeń reguły host.paths dla pliku z podaną treścią w repozytorium globalnym."""
        repository = self.repository(host_independent=True, files={"apps/web/config.txt": source})
        return [rule for rule in repository.run("--full")[1] if rule == "host.paths"]

    def test_domain_and_url_with_the_host_name_are_compliant(self):
        for source in ("url = https://pulse.danaco-nexus.pl/start\n", 'a = "//danaco-nexus.pl"\n', "see https://danaco-nexus.pl/docs\n"):
            self.assertEqual(self.host_rules(source), [], source)

    def test_application_routes_under_home_are_compliant(self):
        for source in ('route("/home/dashboard")\n', 'href = "/home/settings"\n', "GET /home\n"):
            self.assertEqual(self.host_rules(source), [], source)

    def test_server_paths_are_violations(self):
        for source in ("path = /danaco-nexus/danaco-projects\n", 'p = "/danaco-nexus/x"\n', "PATH=/usr/bin:/danaco-nexus/bin\n", "cat /etc/danaco/x\n",
                       'dir = "/home/ubuntu/work"\n', "(/srv/data)\n", "x=/danaco-users/a\n"):
            self.assertEqual(self.host_rules(source), ["host.paths"], source)

    def test_host_names_are_violations_but_not_parts_of_domains(self):
        self.assertEqual(self.host_rules("host = danaco-server\n"), ["host.paths"])
        self.assertEqual(self.host_rules("host = x.danaco-server.pl\n"), [])


class HookEnvironmentTests(CheckerCase):
    def hook_run(self, directory, repository, extra_environment):
        """Funkcja uruchamia kopię kontroli tak jak hook git: ze zmiennymi wskazującymi repozytorium i w podanym katalogu bieżącym."""
        environment = {**os.environ, **extra_environment}
        done = subprocess.run([sys.executable, "-I", os.path.join(repository.root, "tools", "standard", "check-project-standard.py"), "--full"],
                              cwd=directory, capture_output=True, text=True, check=False, env=environment)
        return done.returncode, done.stderr

    def installed(self):
        repository = self.repository()
        target = os.path.join(repository.root, "tools", "standard")
        os.makedirs(target)
        for name in ("check-project-standard.py", "polish-members.txt"):
            with open(os.path.join(HERE, "..", "..", "tools", "standard", name), encoding="utf-8") as source, open(os.path.join(target, name), "w", encoding="utf-8") as stream:
                stream.write(source.read())
        repository.add()
        return repository

    def test_relative_git_dir_set_by_a_hook_does_not_change_the_root(self):
        repository = self.installed()
        code, summary = self.hook_run(os.path.join(repository.root, "tools", "standard"), repository, {"GIT_DIR": ".git"})
        self.assertEqual(code, 0, summary)
        self.assertIn("profil aplikacja", summary)

    def test_absolute_git_dir_and_work_tree_of_another_repository_are_ignored(self):
        repository = self.installed()
        other = self.repository(mode="report")
        code, summary = self.hook_run(other.root, repository, {"GIT_DIR": os.path.join(other.root, ".git"), "GIT_WORK_TREE": other.root})
        self.assertEqual(code, 0, summary)
        self.assertIn("tryb block", summary)

    def test_root_is_found_from_an_unrelated_current_directory(self):
        repository = self.installed()
        with tempfile.TemporaryDirectory() as outside:
            code, summary = self.hook_run(outside, repository, {})
        self.assertEqual(code, 0, summary)

    def test_git_environment_drops_the_location_variables_and_keeps_the_index(self):
        with mock.patch.dict(os.environ, {"GIT_DIR": ".git", "GIT_WORK_TREE": "x", "GIT_INDEX_FILE": "/tmp/index"}):
            environment = checker.git_environment("/some/root")
        self.assertNotIn("GIT_DIR", environment)
        self.assertNotIn("GIT_WORK_TREE", environment)
        self.assertEqual(environment["GIT_INDEX_FILE"], "/tmp/index")


class RootDetectionTests(CheckerCase):
    def run_from(self, directory, repository):
        """Funkcja uruchamia kopię kontroli z repozytorium w podanym katalogu bieżącym i zwraca kod oraz podsumowanie."""
        done = subprocess.run([sys.executable, "-I", os.path.join(repository.root, "tools", "standard", "check-project-standard.py"), "--full"],
                              cwd=directory, capture_output=True, text=True, check=False)
        return done.returncode, done.stderr

    def installed(self):
        repository = self.repository()
        target = os.path.join(repository.root, "tools", "standard")
        os.makedirs(target)
        for name in ("check-project-standard.py", "polish-members.txt"):
            with open(os.path.join(HERE, "..", "..", "tools", "standard", name), encoding="utf-8") as source, open(os.path.join(target, name), "w", encoding="utf-8") as stream:
                stream.write(source.read())
        repository.add()
        return repository

    def test_root_is_found_from_a_directory_outside_the_repository(self):
        repository = self.installed()
        with tempfile.TemporaryDirectory() as outside:
            code, summary = self.run_from(outside, repository)
        self.assertEqual(code, 0, summary)
        self.assertIn("profil aplikacja", summary)

    def test_root_is_found_from_a_subdirectory_of_the_repository(self):
        repository = self.installed()
        code, summary = self.run_from(os.path.join(repository.root, "apps", "web"), repository)
        self.assertEqual(code, 0, summary)

    def test_root_follows_the_script_not_the_current_repository(self):
        repository = self.installed()
        other = self.repository(mode="report")
        code, summary = self.run_from(other.root, repository)
        self.assertEqual(code, 0, summary)
        self.assertIn("tryb block", summary)


class ViolationTests(CheckerCase):
    def test_missing_required_directory_and_file(self):
        repository = self.repository(profile="usluga")
        _, rules, _ = repository.run("--full")
        self.assertIn("layout.required", rules)
        repository = self.repository()
        subprocess.run(["git", "rm", "-q", "-f", "SECURITY.md"], cwd=repository.root, check=True)
        self.assertIn("layout.required", repository.run("--full")[1])

    def test_root_entries(self):
        self.assertViolation("layout.root-entries", late={"materials/readme.md": "x\n"})
        self.assertViolation("layout.root-entries", late={"loose-note.txt": "x\n"})

    def test_toolchain_and_allowed_root_entries_pass(self):
        repository = self.repository()
        repository.write("package.json", "{}\n")
        repository.write("tools/ci/run.sh", "#!/bin/sh\n", executable=True)
        repository.add()
        self.assertEqual(repository.run("--full")[1], [])

    def test_nesting(self):
        self.assertViolation("layout.nesting", late={"docs/guide/docs/x.md": "# x\n"})
        self.assertViolation("layout.nesting", late={"deploy/steps/deploy/x.sh": "#!/bin/sh\n"})
        self.assertViolation("layout.nesting", late={"deploy/systemd/app.service": "[Unit]\n"})

    def test_polish_member_in_name(self):
        self.assertViolation("naming.language", late={"apps/web/adres.ts": "x\n"})
        self.assertViolation("naming.language", late={"docs/adresy/readme.md": "x\n"})

    def test_case_and_spaces(self):
        self.assertViolation("naming.case", late={"apps/Web/index.ts": "x\n"})
        self.assertViolation("naming.case", late={"docs/two words.md": "x\n"})

    def test_github_mandated_names_pass(self):
        repository = self.repository()
        repository.write(".github/ISSUE_TEMPLATE/bug_report.yml", "name: x\n")
        repository.write(".github/PULL_REQUEST_TEMPLATE.md", "x\n")
        repository.add()
        self.assertEqual(repository.run("--full")[1], [])

    def test_transient_extensions_and_names(self):
        for path in ("docs/a.bak", "apps/web/b.old", "docs/c.tmp", "docs/d.log", "docs/e.out"):
            self.assertViolation("transient.extension", late={path: "x\n"})
        for path in ("docs/scratch.md", "docs/draft-api.md", "docs/test1.md", "docs/notes.md", "docs/copy-of-api.md", "docs/kopia-api.md"):
            self.assertViolation("transient.name", late={path: "x\n"})

    def test_release_notes_is_not_a_working_name(self):
        repository = self.repository()
        repository.write("docs/release-notes.md", "# Wydanie\n")
        repository.add()
        self.assertEqual(repository.run("--full")[1], [])

    def test_phase_documents(self):
        for path in ("docs/plan-wdrozenia.md", "docs/stan-prac.md", "docs/brief-api.md", "docs/zlecenie-1.md",
                     "docs/protokol-odbioru.md", "docs/2026-12-05-notes.md", "docs/etap-2.md"):
            repository = self.repository()
            repository.write(path, "# x\n")
            repository.add()
            _, rules, _ = repository.run("--full")
            self.assertIn("docs.phase-document", rules, path)

    def test_phase_document_by_content(self):
        hours = "\n".join(f"{hour}:00 krok {hour}" for hour in (9, 10, 11)) + "\n"
        self.assertViolation("docs.phase-document", late={"docs/timeline.md": hours})
        self.assertViolation("docs.phase-document", late={"docs/progress.md": "a w toku\nb w toku\nc w toku\n"})

    def test_phase_document_exempt_marker_and_code_block(self):
        repository = self.repository()
        repository.write("docs/timeline.md", "# h\n```\n09:00 a\n09:01 b\n09:02 c\n```\n")
        repository.add()
        self.assertEqual(repository.run("--full")[1], [])

    def test_unreferenced_script(self):
        self.assertViolation("scripts.unreferenced", late={"apps/web/run-once.sh": "#!/bin/sh\necho x\n"})
        self.assertViolation("scripts.unreferenced", late={"apps/web/helper": "#!/usr/bin/env python3\nprint(1)\n"})

    def test_referenced_script_passes(self):
        repository = self.repository()
        repository.write("apps/web/build.sh", "#!/bin/sh\n", executable=True)
        repository.write("apps/web/README.md", "Budowa: `sh build.sh`.\n")
        repository.add()
        self.assertEqual(repository.run("--full")[1], [])

    def test_scripts_in_allowed_locations_pass(self):
        repository = self.repository()
        for path in ("tools/a.sh", "apps/web/scripts/c.sh", "deploy/steps/d.sh", ".githooks/pre-commit", "tests/e.sh"):
            repository.write(path, "#!/bin/sh\n", executable=True)
        repository.add()
        self.assertEqual(repository.run("--full")[1], [])

    def test_untracked_files_only_in_full_mode(self):
        repository = self.repository()
        repository.write("docs/extra.md", "# extra\n")
        code, rules, _ = repository.run("--full")
        self.assertEqual((code, rules), (1, ["worktree.untracked"]))
        self.assertEqual(repository.run("--staged")[1], [])

    def test_ignored_files_are_not_untracked(self):
        repository = self.repository()
        repository.write("build/out.txt", "x\n")
        self.assertEqual(repository.run("--full")[1], [])

    def test_host_paths_only_in_host_independent_repositories(self):
        text = "Ścieżka /" + "danaco-nexus/projekty i host " + "danaco-server.\n"
        self.assertViolation("host.paths", host_independent=True, late={"docs/setup.md": text})
        repository = self.repository(host_independent=False)
        repository.write("docs/setup.md", text)
        repository.add()
        self.assertEqual(repository.run("--full")[1], [])

    def test_host_paths_ignore_product_names_and_marker(self):
        repository = self.repository(host_independent=True)
        repository.write("docs/setup.md", "Repozytorium danaco-nexus-1.0 i github.com/DanacoOfficial/danaco-" "nexus-pulse.\n"
                         "Przykład /srv/app standard-ok\n")
        repository.add()
        self.assertEqual(repository.run("--full")[1], [])


class ExemptionTests(CheckerCase):
    def test_language_mandated_and_framework_names_pass(self):
        repository = self.repository()
        for path in ("apps/android/src/MainActivity.kt", "apps/android/app/src/androidTest/a.txt", "apps/web/app/[id]/page.tsx"):
            repository.write(path, "x\n")
        repository.add()
        self.assertEqual(repository.run("--full")[1], [])

    def test_pascal_case_component_is_reported(self):
        self.assertViolation("naming.case", late={"apps/web/AppShell.tsx": "x\n"})

    def test_changelog_content_is_not_a_phase_document(self):
        repository = self.repository()
        repository.write("CHANGELOG.md", "# Zmiany\n" + "\n".join(f"{hour}:00 wydanie" for hour in (9, 10, 11)) + "\n")
        repository.add()
        self.assertEqual(repository.run("--full")[1], [])


class ModeAndExceptionTests(CheckerCase):
    def test_report_mode_returns_zero_with_violations(self):
        repository = self.repository(mode="report", files={"docs/a.bak": "x\n"})
        code, rules, _ = repository.run("--full")
        self.assertEqual((code, rules), (0, ["transient.extension"]))

    def test_mode_override(self):
        repository = self.repository(mode="report", files={"docs/a.bak": "x\n"})
        self.assertEqual(repository.run("--full", "--mode", "block")[0], 1)

    def test_exception_with_justification_suppresses(self):
        repository = self.repository(files={"docs/a.bak": "x\n"})
        repository.write(".github/standard-exceptions.tsv", "transient.extension\tdocs/a.bak\tplik wymagany przez narzędzie zewnętrzne\n")
        repository.add()
        self.assertEqual(repository.run("--full")[1], [])

    def test_group_and_tree_exceptions(self):
        repository = self.repository(files={"docs/vendor/A B.md": "x\n", "docs/vendor/x.bak": "x\n"})
        repository.write(".github/standard-exceptions.tsv", "*\tdocs/vendor/**\tkod zewnętrzny bez zmian\n")
        repository.add()
        self.assertEqual(repository.run("--full")[1], [])

    def test_exception_without_justification_is_a_configuration_error(self):
        repository = self.repository()
        repository.write(".github/standard-exceptions.tsv", "naming.case\tdocs/**\t\n")
        repository.add()
        code, _, errors = repository.run("--full")
        self.assertEqual(code, 2)
        self.assertIn("uzasadnienie", errors)

    def test_missing_configuration_is_an_error(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        subprocess.run(["git", "init", "-q"], cwd=directory.name, check=True)
        output, errors = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
            self.assertEqual(checker.main(["--root", directory.name]), 2)

    def test_invalid_profile_is_an_error(self):
        repository = self.repository()
        repository.write(".github/project-standard.json", json.dumps({"profile": "inny"}))
        repository.add()
        self.assertEqual(repository.run("--full")[0], 2)


class StagedTests(CheckerCase):
    def test_staged_checks_only_changed_files(self):
        repository = self.repository(files={"docs/old.bak": "x\n"})
        subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.org", "commit", "-q", "-m", "chore: base"],
                       cwd=repository.root, check=True)
        self.assertEqual(repository.run("--staged")[1], [])
        repository.write("docs/new.bak", "x\n")
        repository.add()
        self.assertEqual(repository.run("--staged")[1], ["transient.extension"])


class SpeedTests(CheckerCase):
    def test_large_tree_is_checked_quickly(self):
        files = {f"apps/web/src/module-{index}/component-{index}.ts": "export {}\n" for index in range(3000)}
        files.update({f"docs/topic-{index}.md": "# Temat\n" for index in range(400)})
        repository = self.repository(files=files)
        started = time.perf_counter()
        code, rules, _ = repository.run("--full")
        elapsed = time.perf_counter() - started
        self.assertEqual((code, rules), (0, []))
        self.assertLess(elapsed, 2.0)


if __name__ == "__main__":
    unittest.main()

# Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
# Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
# Support: support@danaco-group.pl
