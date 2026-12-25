"""Exercise the Windows gateway shutdown race without depending on OS timing."""
from pathlib import Path
import runpy
import tempfile
from unittest import TestCase, main
from unittest.mock import patch

GatewayDirectory = runpy.run_path(str(Path(__file__).with_name("gateway-conformance.py")))["GatewayDirectory"]


def locked(path, code=32):
    error = PermissionError(13, "test lock", str(path))
    error.winerror = code
    return error


class ShutdownTests(TestCase):
    def setUp(self):
        self.folder = GatewayDirectory()
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)

    def test_releases_only_the_empty_root(self):
        with patch.object(tempfile.TemporaryDirectory, "cleanup", side_effect=locked(self.root)), \
                patch("time.sleep") as pause:
            self.folder.cleanup()
        self.assertFalse(self.root.exists())
        pause.assert_called_once_with(0.025)

    def test_retries_are_bounded(self):
        error = locked(self.root)
        with patch.object(tempfile.TemporaryDirectory, "cleanup", side_effect=error), \
                patch.object(Path, "rmdir", side_effect=error) as remove, \
                patch("time.sleep") as pause, self.assertRaises(PermissionError):
            self.folder.cleanup()
        self.assertEqual((remove.call_count, pause.call_count), (10, 10))

    def test_permanent_denial_and_locked_children_propagate_immediately(self):
        for error in (locked(self.root, 5), locked(self.root / "child")):
            with self.subTest(error=error), \
                    patch.object(tempfile.TemporaryDirectory, "cleanup", side_effect=error), \
                    patch("time.sleep") as pause, self.assertRaises(PermissionError) as raised:
                self.folder.cleanup()
            self.assertIs(raised.exception, error)
            pause.assert_not_called()


if __name__ == "__main__":
    main()
