"""Exercise portable packaging with disposable synthetic build and profile data."""

import contextlib
import io
import json
import os
import pathlib
import re
import sys
import tempfile
import unittest
import zipfile
from unittest.mock import patch
from urllib.parse import urlsplit

CHECKS = pathlib.Path(__file__).resolve().parents[1]
ROOT = CHECKS.parents[1]
sys.path.insert(0, str(CHECKS))

import release_windows

packager = release_windows.portable_package


class PortablePackagingTests(unittest.TestCase):
    def setUp(self):
        root = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))
        tauri = root / "src-tauri"
        release = tauri / "target" / "release"
        release.mkdir(parents=True)
        (tauri / "tauri.conf.json").write_text(json.dumps({"version": "1.2.3"}), encoding="utf-8")
        self.exe = release / "aerowave.exe"
        self.exe.write_bytes(b"First build")
        self.loader = root / "WebView2Loader.dll"
        self.loader.write_bytes(b"Loader")
        for name in ("README.md", "LICENSE"):
            (root / name).write_bytes((ROOT / name).read_bytes())
        self.dist = root / "dist"
        self.staging = self.dist / "Aerowave"
        self.archive = self.dist / "Aerowave-1.2.3-win-x64.zip"
        self.tauri = tauri

        self.enterContext(patch.multiple(packager, ROOT=root, TAURI=tauri, RELEASE=release, DIST=self.dist))
        self.locate_loader = self.enterContext(patch.object(packager, "find_webview2_loader", return_value=self.loader))
        self.cargo = self.enterContext(patch.object(packager.subprocess, "run"))

    def run_packager(self, *args):
        with patch.object(sys, "argv", ["tools/package.py", *args]), contextlib.redirect_stdout(io.StringIO()) as output:
            packager.main()
        return output.getvalue()

    def profile(self):
        data = self.staging / "data"
        return {path.relative_to(data): path.read_bytes() for path in data.rglob("*") if path.is_file()}

    def write_profile(self):
        data = self.staging / "data"
        (data / "aerowave.json").write_bytes(b'{"stations":["synthetic"]}')
        (data / "README.txt").write_bytes(b"Profile note")
        (data / "webview").mkdir()
        (data / "webview" / "Preferences").write_bytes(b"Synthetic preferences")

    def test_fresh_build_preserves_portable_layout_and_package_bytes(self):
        output = self.run_packager("--build")
        self.cargo.assert_called_once_with(["cargo", "build", "--release"], cwd=self.tauri, check=True)
        self.assertIn(packager.sha256(self.archive), output)
        self.assertEqual(set(self.dist.iterdir()), {self.staging, self.archive})
        with zipfile.ZipFile(self.archive) as archive:
            self.assertCountEqual(archive.namelist(), release_windows.MEMBERS)
            self.assertIsNone(archive.testzip())
            for member in archive.namelist():
                self.assertEqual(archive.read(member), (self.dist / member).read_bytes())
            for name in ("README.md", "LICENSE"):
                self.assertEqual(archive.read(f"Aerowave/{name}"), (ROOT / name).read_bytes())

    def test_extracted_readme_links_resolve_to_source_guides_and_bundled_license(self):
        self.run_packager()
        extracted = self.dist.parent / "extracted"
        with zipfile.ZipFile(self.archive) as archive:
            self.assertCountEqual(archive.namelist(), release_windows.MEMBERS)
            archive.extractall(extracted)
        portable = extracted / "Aerowave"
        readme = (portable / "README.md").read_text(encoding="utf-8")
        canonical_prefix = "https://github.com/jkkma/aerowave/blob/main/"
        repository_links = []
        local_links = []
        for link in re.findall(r"\[[^\]\n]+\]\(([^()\s]+)\)", readme):
            with self.subTest(link=link):
                url = urlsplit(link)
                if link.startswith(canonical_prefix):
                    destination = link.removeprefix(canonical_prefix)
                    repository_links.append(destination)
                    path, _, fragment = destination.partition("#")
                    target = ROOT / path
                    self.assertTrue(target.is_file(), str(target))
                    if fragment:
                        headings = re.findall(r"^#{1,6} (.+)$", target.read_text(encoding="utf-8"), re.M)
                        anchors = [re.sub(r"[^\w -]", "", heading.lower()).replace(" ", "-")
                                   for heading in headings]
                        self.assertIn(fragment, anchors)
                elif not url.scheme and not url.netloc:
                    local_links.append(link)
                    self.assertTrue((portable / url.path).is_file(), link)

        self.assertCountEqual(repository_links, [
            "docs/android.md",
            "docs/android-release.md",
            "docs/linux-testing.md",
            "docs/linux-testing.md",
            "docs/automated-checks.md#focused-local-checks",
            "docs/automated-checks.md#full-integration-checks",
            "docs/linux-testing.md",
            "docs/windows-testing.md",
            "docs/development-handoff.md",
            "src-tauri/plugins/tauri-plugin-android-audio/android/src/main/assets/licenses/lineageos-deskclock.txt",
        ])
        self.assertEqual(local_links, ["LICENSE"])
        self.assertEqual((portable / "LICENSE").read_bytes(), (ROOT / "LICENSE").read_bytes())

    def test_loader_failure_preserves_portable_profile(self):
        self.run_packager()
        self.write_profile()
        saved_profile = self.profile()
        previous_zip = self.archive.read_bytes()

        self.locate_loader.side_effect = FileNotFoundError("injected missing loader")
        with self.assertRaisesRegex(FileNotFoundError, "injected missing loader"):
            self.run_packager()

        self.assertEqual(self.profile(), saved_profile)
        self.assertEqual(self.archive.read_bytes(), previous_zip)
        self.cargo.assert_not_called()

    def test_archive_failures_preserve_previous_zip_and_profile(self):
        self.run_packager()
        self.write_profile()
        saved_profile = self.profile()
        previous_zip = self.archive.read_bytes()
        exit_zip = zipfile.ZipFile.__exit__

        def fail_finalization(archive, *args):
            exit_zip(archive, *args)
            raise OSError("injected finalization failure")

        failures = [
            ("creation", patch.object(zipfile, "ZipFile", side_effect=OSError("injected creation failure")), OSError),
            ("write", patch.object(zipfile.ZipFile, "write", side_effect=OSError("injected write failure")), OSError),
            ("finalization", patch.object(zipfile.ZipFile, "__exit__", fail_finalization), OSError),
            ("CRC check", patch.object(zipfile.ZipFile, "testzip", return_value="Aerowave/LICENSE"), zipfile.BadZipFile),
            ("promotion", patch.object(pathlib.Path, "replace", side_effect=OSError("injected promotion failure")), OSError),
        ]
        for stage, failure, error in failures:
            with self.subTest(stage=stage):
                with failure, self.assertRaises(error):
                    self.run_packager()
                self.assertEqual(self.archive.read_bytes(), previous_zip)
                self.assertEqual(self.profile(), saved_profile)
                self.assertEqual(set(self.dist.iterdir()), {self.staging, self.archive})

    def test_successful_same_version_repack_excludes_existing_profile(self):
        self.run_packager()
        self.write_profile()
        saved_profile = self.profile()
        previous_zip = self.archive.read_bytes()
        self.exe.write_bytes(b"Second build")

        self.run_packager()

        self.assertNotEqual(self.archive.read_bytes(), previous_zip)
        self.assertEqual(self.profile(), saved_profile)
        self.assertEqual((self.staging / "aerowave.exe").read_bytes(), b"First build")
        self.assertEqual(set(self.dist.iterdir()), {self.staging, self.archive})
        with zipfile.ZipFile(self.archive) as archive:
            self.assertCountEqual(archive.namelist(), release_windows.MEMBERS)
            self.assertEqual(archive.read("Aerowave/aerowave.exe"), b"Second build")
            self.assertEqual(archive.read("Aerowave/data/README.txt"),
                             packager.DATA_README.replace("\n", os.linesep).encode("utf-8"))


if __name__ == "__main__":
    unittest.main()
