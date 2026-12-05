# Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
# Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
# https://github.com/DanacoOfficial | support@danaco-group.pl
#
# Module:           tests/standard/test_headers.py
# Responsibility:   Tests of the headers.required rule and of the tool that adds headers and footers: compliant and non-compliant files.
# Dependencies:     tools/standard/check-project-standard.py, tools/standard/add-headers.py, git
# Author:           Danaco Official
# Version:          1.0.0
# License:          see the LICENSE file or https://www.danaco-group.pl
"""Testy reguły `headers.required` i narzędzia `add-headers.py` na tymczasowych repozytoriach git."""
import contextlib
import io
import os
import subprocess
import sys
import unittest

from test_check_project_standard import BASE_FILES, HERE, CheckerCase, checker

NOTICE = ["Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.",
          "Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl",
          "https://github.com/DanacoOfficial | support@danaco-group.pl"]
FIELDS = ["Module:           a", "Responsibility:   b", "Dependencies:     none", "Author:           Danaco Official", "Version:          1.0.0",
          "License:          see the LICENSE file"]
FOOTER = [NOTICE[0], NOTICE[1], "Support: support@danaco-group.pl"]
PLACEHOLDER = "@" * 2 + "YEAR" + "@" * 2
STANDARD_TOOLS = os.path.join(HERE, "..", "..", "tools", "standard")


def commented(lines, opening="# ", closing=""):
    """Funkcja owija wiersze w komentarze jednowierszowe podanej składni."""
    return [f"{opening}{line}{closing}" if line else (opening.rstrip() + closing.lstrip()) for line in lines]


def compliant(opening="# ", closing="", body="print(1)", prefix=()):
    """Funkcja składa treść pliku zgodną z modelem: nagłówek, pola, treść i stopka."""
    header = commented(NOTICE + [""] + FIELDS, opening, closing)
    footer = commented(FOOTER, opening, closing)
    return "\n".join([*prefix, *header, "", body, "", *footer]) + "\n"


def documents():
    """Funkcja zwraca dokumenty bazowe repozytorium z poprawnym nagłówkiem i stopką."""
    files = {key: compliant("<!-- ", " -->", body="# Dokument") for key in BASE_FILES if key.endswith(".md")}
    files[".gitignore"] = compliant(body="build/")
    return files


class HeaderRuleTests(CheckerCase):
    def run_tsv(self, repository):
        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(io.StringIO()):
            code = checker.main(["--root", repository.root, "--full", "--format", "tsv"])
        return code, output.getvalue()

    def headers(self, files, header_exempt=()):
        placed = {key if "/" in key else f"apps/web/{key}": value for key, value in files.items()}
        repository = self.repository(header_exempt=header_exempt, only={**BASE_FILES, **documents(), **placed})
        return repository.run("--full")

    def test_compliant_files_pass_in_every_syntax(self):
        files = {"a.py": compliant(), "b.sh": compliant(prefix=["#!/usr/bin/env bash"]), "c.ts": compliant("// "), "d.css": compliant("/* ", " */"),
                 "e.sql": compliant("-- "), "f.md": compliant("<!-- ", " -->", body="# Tytuł")}
        self.assertNotIn("headers.required", self.headers(files)[1])

    def test_python_coding_line_and_markdown_front_matter_precede_the_header(self):
        files = {"a.py": compliant(prefix=["#!/usr/bin/env python3", "# -*- coding: utf-8 -*-"]),
                 "b.md": compliant("<!-- ", " -->", prefix=["---", "title: x", "---"])}
        self.assertNotIn("headers.required", self.headers(files)[1])

    def test_missing_header_is_reported(self):
        code, rules, _ = self.headers({"a.py": "print(1)\n"})
        self.assertEqual((code, set(rules)), (1, {"headers.required"}))

    def test_missing_fields_and_missing_footer_are_reported_separately(self):
        no_fields = "\n".join(commented(NOTICE + [""] + FIELDS[:2]) + ["", "x = 1", ""] + commented(FOOTER)) + "\n"
        no_footer = "\n".join(commented(NOTICE + [""] + FIELDS) + ["", "x = 1"]) + "\n"
        repository = self.repository(header_exempt=(), only={**BASE_FILES, **documents(), "apps/web/a.py": no_fields, "apps/web/b.py": no_footer})
        _, text = self.run_tsv(repository)
        self.assertIn("w nagłówku brak pól: Dependencies, Author, Version, License", text)
        self.assertIn("brak stopki producenta", text)
        self.assertEqual(sum(1 for line in text.splitlines() if line.startswith("headers.required\tapps/web/a.py")), 1)

    def test_wrong_notice_text_is_reported(self):
        changed = compliant().replace("Danaco Official", "Inna Firma", 1)
        self.assertEqual(self.headers({"a.py": changed})[1], ["headers.required"])

    def test_generated_empty_data_minified_and_exempt_files_are_skipped(self):
        files = {"gen.py": "# @generated by tool\nx = 1\n", "empty.py": "", "data.json": "{}\n", "min.js": "x" * 4000 + "\n", "apps/vendor/lib.py": "x = 1\n"}
        code, rules, _ = self.headers(files, header_exempt=("apps/vendor/**",))
        self.assertEqual((code, rules), (0, []))

    def test_exemption_in_configuration_removes_the_file_from_the_check(self):
        self.assertEqual(self.headers({"apps/x/a.py": "print(1)\n"}, header_exempt=("apps/x/**",))[:2], (0, []))

    def test_staged_mode_checks_only_changed_files(self):
        repository = self.repository(header_exempt=(), only={**BASE_FILES, **documents(), "apps/web/old.py": "print(1)\n"})
        subprocess.run(["git", "-c", "user.email=a@b.c", "-c", "user.name=T", "commit", "-q", "-m", "x", "--no-verify"], cwd=repository.root, check=True)
        repository.write("apps/web/new.py", compliant())
        repository.add()
        self.assertNotIn("headers.required", repository.run("--staged")[1])
        repository.write("apps/web/newer.py", "print(2)\n")
        repository.add()
        self.assertIn("headers.required", repository.run("--staged")[1])

    def test_crlf_files_are_recognised(self):
        self.assertEqual(self.headers({"a.py": compliant().replace("\n", "\r\n")})[:2], (0, []))


class AddHeadersTests(CheckerCase):
    def tool(self, repository, *arguments):
        target = os.path.join(repository.root, "tools", "standard")
        os.makedirs(target, exist_ok=True)
        for name in ("check-project-standard.py", "polish-members.txt", "add-headers.py"):
            with open(os.path.join(STANDARD_TOOLS, name), encoding="utf-8") as source, open(os.path.join(target, name), "w", encoding="utf-8") as stream:
                stream.write(source.read())
        repository.add()
        return subprocess.run([sys.executable, "-I", os.path.join(target, "add-headers.py"), "--root", repository.root, *arguments],
                              capture_output=True, text=True, check=False)

    def read(self, repository, path):
        with open(os.path.join(repository.root, path), encoding="utf-8") as stream:
            return stream.read()

    def bare(self, **extra):
        files = {**BASE_FILES, **documents(), "a.py": "#!/usr/bin/env python3\nprint(1)\n", "b.md": "# B\n", "c.ts": "const a = 1;\n", **extra}
        return self.repository(header_exempt=("tools/**",), only=files)

    def test_preview_lists_files_and_changes_nothing(self):
        repository = self.bare()
        done = self.tool(repository)
        self.assertEqual(done.returncode, 1)
        self.assertIn("a.py: nagłówek, stopka", done.stdout)
        self.assertEqual(self.read(repository, "a.py"), "#!/usr/bin/env python3\nprint(1)\n")

    def test_write_makes_the_repository_compliant_and_is_idempotent(self):
        repository = self.bare()
        done = self.tool(repository, "--write", "--year", "2026", "--date", "2026-12-05")
        self.assertEqual(done.returncode, 0, done.stderr)
        text = self.read(repository, "a.py")
        self.assertTrue(text.startswith("#!/usr/bin/env python3\n# Copyright (c) 2026 Danaco Official"))
        self.assertIn("# Module:           a.py", text)
        self.assertIn("# Version:          1.0.0, 2026-12-05", text)
        self.assertTrue(text.rstrip().endswith("# Support: support@danaco-group.pl"))
        repository.add()
        self.assertEqual(self.tool(repository, "--write").returncode, 0)
        self.assertNotIn("headers.required", repository.run("--full")[1])

    def test_markup_and_slash_syntax_are_used(self):
        repository = self.bare()
        self.tool(repository, "--write", "--year", "2026")
        self.assertTrue(self.read(repository, "b.md").startswith("<!-- Copyright (c) 2026"))
        self.assertTrue(self.read(repository, "c.ts").startswith("// Copyright (c) 2026"))
        self.assertIn("<!-- -->", self.read(repository, "b.md"))

    def test_missing_fields_are_added_after_an_existing_notice(self):
        notice_only = "\n".join(commented(NOTICE)) + "\n\nx = 1\n\n" + "\n".join(commented(FOOTER)) + "\n"
        repository = self.bare(**{"a.py": notice_only})
        self.assertEqual(self.tool(repository, "--write").returncode, 0)
        text = self.read(repository, "a.py")
        self.assertEqual(text.count("Copyright (c) 2026"), 2)
        self.assertIn("# Module:           a.py", text)

    def test_foreign_notice_is_left_for_manual_correction(self):
        foreign = "# Copyright (c) 2019 Inna Firma\nx = 1\n"
        repository = self.bare(**{"a.py": foreign})
        done = self.tool(repository, "--write")
        self.assertEqual(done.returncode, 1)
        self.assertIn("ręcznie", done.stdout)
        self.assertEqual(self.read(repository, "a.py"), foreign)

    def test_template_mode_keeps_the_year_placeholder(self):
        repository = self.bare()
        self.tool(repository, "--write", "--template", "--year", PLACEHOLDER)
        self.assertIn(f"Copyright (c) {PLACEHOLDER}", self.read(repository, "a.py"))

    def test_explicit_paths_limit_the_scope(self):
        repository = self.bare()
        done = self.tool(repository, "--write", "--year", "2026", "b.md")
        self.assertEqual(done.returncode, 0)
        self.assertEqual(self.read(repository, "a.py"), "#!/usr/bin/env python3\nprint(1)\n")

    def test_crlf_endings_are_preserved(self):
        repository = self.bare(**{"a.py": "print(1)\r\n"})
        self.tool(repository, "--write", "--year", "2026")
        with open(os.path.join(repository.root, "a.py"), "rb") as stream:
            self.assertNotIn(b"\n", stream.read().replace(b"\r\n", b""))


if __name__ == "__main__":
    unittest.main()

# Copyright (c) 2026 Danaco Official | Danaco Holding Group Sp. z o.o. All rights reserved.
# Use is subject to license terms: see the LICENSE file or https://www.danaco-group.pl
# Support: support@danaco-group.pl
