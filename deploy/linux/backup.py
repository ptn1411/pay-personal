"""Export one native Pay Linux database, including committed WAL pages."""

import argparse
import os
import sqlite3
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

PAY_LINUX_ID = 0x50504C58  # PPLX, shared with crates/pay-linux/src/db.rs


def backup(source: Path, output: Path) -> None:
    if source.is_symlink() or not source.is_file():
        raise ValueError("Source must be a regular database file")
    directory = output.parent.stat()
    if directory.st_uid != os.geteuid() or directory.st_mode & 0o077:
        raise ValueError("Use a private output directory owned by this user (0700)")

    # Stage on the same filesystem. Publish only a complete and checked file.
    with TemporaryDirectory(dir=output.parent) as tmp:
        snapshot = Path(tmp) / "snapshot.sqlite3"
        snapshot.touch(mode=0o600, exist_ok=False)
        uri = source.absolute().as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True)) as src, closing(sqlite3.connect(snapshot)) as dst:
            if src.execute("PRAGMA application_id").fetchone()[0] != PAY_LINUX_ID:
                raise ValueError("Not a Pay Linux database")
            src.backup(dst)
            if dst.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                raise ValueError("Snapshot failed SQLite integrity check")
        os.link(snapshot, output)  # Fail atomically if the destination already exists.


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    try:
        backup(args.source, args.output)
    except (OSError, ValueError, sqlite3.Error) as exc:
        parser.exit(1, f"Backup failed: {exc}\n")
