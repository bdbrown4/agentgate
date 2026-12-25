"""Exercise the offline release checks without contacting any package registry."""
import hashlib
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from verify_release import check_run, files, verify


class ReleaseTests(unittest.TestCase):
    sha = "3" * 40

    def test_only_verified_main_run_from_this_repository(self):
        repo = {"id": 7, "full_name": "bdbrown4/agentgate"}
        run = dict(repository=repo, head_repository=repo, head_branch="main",
                   head_sha=self.sha, status="completed", conclusion="success",
                   path=".github/workflows/connect.yml", event="push")
        check_run(run, self.sha)
        check_run(dict(run, event="workflow_dispatch"), self.sha)
        for field, other in dict(head_repository={"id": 3}, head_sha="8" * 40,
                                 head_branch="test", path=".github/workflows/pages.yml",
                                 event="pull_request", status="in_progress",
                                 conclusion="failure").items():
            with self.subTest(field=field), self.assertRaises(ValueError):
                check_run(dict(run, **{field: other}), self.sha)

    def test_exact_manifest_and_revision(self):
        with TemporaryDirectory() as temp:
            folder = Path(temp)
            records = []
            for name in sorted(files()):
                data = ((self.sha if name == "REVISION" else name) + "\n").encode()
                (folder / name).write_bytes(data)
                records.append(f"{hashlib.sha256(data).hexdigest()}  {name}\n")

            def save(lines):
                data = "".join(lines).encode()
                (folder / "SHA256SUMS").write_bytes(data)
                return hashlib.sha256(data).hexdigest()

            valid = save(records)
            verify(folder, self.sha, valid)
            for revision, digest in [("1" * 40, valid), (self.sha, "4" * 64)]:
                with self.assertRaises(ValueError):
                    verify(folder, revision, digest)
            for lines in [records[1:], records + records[:1], records + ["0  ../other\n"]]:
                with self.assertRaises(ValueError):
                    verify(folder, self.sha, save(lines))
            save(records)
            extra = folder / "extra.whl"
            extra.write_bytes(b"")
            with self.assertRaises(ValueError):
                verify(folder, self.sha, valid)
            extra.unlink()
            next(folder.glob("*.whl")).write_bytes(b"changed")
            with self.assertRaises(ValueError):
                verify(folder, self.sha, valid)


if __name__ == "__main__":
    unittest.main()
