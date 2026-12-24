"""Run the installed native commands without Node or credentials available."""
from pathlib import Path
import runpy
import subprocess

common = runpy.run_path(str(Path(__file__).with_name("doctor-advanced.py")))
LANGUAGES = common["LANGUAGES"]


class Peer(common["Runner"]):
    def command_line(self, *args, stdin=b"", private=b"do-not-log-this"):
        p = subprocess.run([*self.command, *args], input=stdin, capture_output=True, cwd=self.folder,
                           env=self.env, timeout=40)
        self.runs += 1
        if private:
            assert private not in p.stdout + p.stderr, (self.language, args[0], "unredacted data")
        return p
