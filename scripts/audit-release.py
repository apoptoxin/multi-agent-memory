#!/usr/bin/env python3
"""Offline, fail-closed publication audit. Never prints matched content."""
import argparse
import collections
import json
import math
import os
from pathlib import Path, PurePosixPath
import re
import socket
import stat
import subprocess
import sys

MAX_BYTES = 2 * 1024 * 1024
MANIFEST = "release-files.txt"
FORBIDDEN_DIRS = {
    ".agent-memory", ".demo-memory", ".env", ".idea", ".vscode", "__MACOSX",
    "node_modules", "runtime", "logs", "sessions", "facts", "lessons",
    "workspaces", "archive", "staging", "exports", "coverage", "dist", "build",
    "__pycache__",
}
FORBIDDEN_SUFFIXES = {
    ".db", ".sqlite", ".sqlite3", ".sqlite-wal", ".sqlite-shm", ".db-wal", ".db-shm",
    ".log", ".jsonl", ".zip", ".dmg", ".tar", ".gz", ".tgz", ".7z", ".bak",
    ".pem", ".key", ".p12", ".pfx", ".pyc", ".map", ".xattr",
}
PATTERNS = {
    "credential_signature": re.compile(
        r"(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|"
        r"sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|"
        r"xox[baprs]-[A-Za-z0-9-]{16,}|AIza[0-9A-Za-z_-]{30,}|"
        r"eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})"
    ),
    "private_key": re.compile(r"-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----"),
    "personal_home_path": re.compile(r"/(?:Users|home)/[A-Za-z0-9_.-]+"),
    "private_temporary_path": re.compile(r"/var/folders/[A-Za-z0-9_-]+/"),
    "windows_home_path": re.compile(r"[A-Za-z]:[\\/](?:Users|Documents and Settings)[\\/][^\s\\/]+", re.I),
    "private_ip": re.compile(r"\b(?:10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)\b"),
    "credential_in_url": re.compile(r"https?://[^\s/@:]+:[^\s/@]+@", re.I),
}
EMAIL = re.compile(r"(?<![\w.+-])[A-Za-z0-9_.+-]+@(?:[A-Za-z0-9-]+\.)*[A-Za-z0-9-]+")
ALLOWED_EMAIL_DOMAINS = {"example.invalid", "example.com", "local"}
ASSIGNMENT = re.compile(
    r"(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|"
    r"app[_-]?secret|password|passwd|secret|token)[\"']?\s*[:=]\s*[\"']([^\"'\r\n]{8,})[\"']", re.I
)
QUOTED_TOKEN = re.compile(r"[\"']([A-Za-z0-9+/_=-]{24,})[\"']")
SAFE_VALUES = {
    "placeholder", "replace-me", "replace_me", "your-api-key", "your_api_key",
    "example-token", "example_token", "redacted", "not-a-secret", "changeme",
    "demo-token", "test-token", "example-password",
}


def is_placeholder(value):
    lowered = value.lower()
    return (lowered in SAFE_VALUES or lowered.startswith(("${", "<", "your-", "your_")))


def entropy(value):
    counts = collections.Counter(value)
    return -sum((n / len(value)) * math.log2(n / len(value)) for n in counts.values())


def valid_path(value):
    if not value or value.startswith("/") or "\\" in value or "\x00" in value:
        return False
    parts = value.split("/")
    return not any(part in {"", ".", "..", ".git"} for part in parts)


def forbidden_path(value):
    parts = PurePosixPath(value).parts
    leaf = parts[-1].lower() if parts else ""
    return (
        any(part.lower() in FORBIDDEN_DIRS for part in parts)
        or leaf in {".ds_store", "runtime-node-path", "credentials", "id_rsa", "id_ed25519"}
        or leaf.startswith((".env", "._"))
        or any(leaf.endswith(ext) for ext in FORBIDDEN_SUFFIXES)
        or ".bak." in leaf or leaf.endswith("~")
    )


class Audit:
    def __init__(self, root, mode):
        self.root = root
        self.mode = mode
        self.findings = set()
        self.scanned = 0
        self.identities = self.local_identities()
        self.allowed = set()

    def git(self, *args, input_data=None):
        env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull,
                   GIT_TERMINAL_PROMPT="0", GIT_OPTIONAL_LOCKS="0")
        proc = subprocess.run(["git", "--no-pager", "-c", "core.hooksPath=" + os.devnull,
                               "-c", "core.fsmonitor=false", "-C", str(self.root), *args],
                              input=input_data, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              env=env, timeout=30, check=False)
        if proc.returncode:
            raise RuntimeError("git_read_failed")
        return proc.stdout

    def local_identities(self):
        values = {Path.home().name, socket.gethostname()}
        values |= {x.removesuffix(".local") for x in list(values)}
        env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        env.update(GIT_CONFIG_NOSYSTEM="1", GIT_TERMINAL_PROMPT="0")
        for key in ("user.name", "user.email"):
            try:
                result = subprocess.run(["git", "config", "--global", "--get", key],
                                        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                        env=env, timeout=5, check=False)
                if result.returncode == 0:
                    values.add(result.stdout.decode("utf-8", errors="strict").strip())
            except (OSError, UnicodeError, subprocess.SubprocessError):
                pass
        return [re.compile(r"(?<![A-Za-z0-9_])" + re.escape(x) + r"(?![A-Za-z0-9_])", re.I)
                for x in values if len(x) >= 4 and x.lower() not in {"root", "user", "localhost", "agent", "runner"}]

    def sensitive_name(self, value):
        return (any(p.search(value) for p in self.identities)
                or any(p.search(value) for p in PATTERNS.values())
                or any(m.group().split("@", 1)[1].lower() not in ALLOWED_EMAIL_DOMAINS for m in EMAIL.finditer(value)))

    def report_path(self, value):
        if value.startswith("<") and value.endswith(">"):
            return value
        if not valid_path(value):
            return "<invalid-path>"
        return "<redacted-path>" if self.sensitive_name(value) else value

    def add(self, category, path="<repository>", line=0):
        self.findings.add((category, self.report_path(path), line))

    def scan_text(self, data, name):
        self.scanned += 1
        if len(data) > MAX_BYTES:
            self.add("oversized_file", name)
            return
        if b"\x00" in data:
            self.add("binary_file", name)
            return
        try:
            text = data.decode("utf-8", errors="strict")
        except UnicodeError:
            self.add("non_utf8_or_binary_file", name)
            return
        if any(ord(c) < 32 and c not in "\n\r\t" for c in text):
            self.add("binary_control_character", name)
            return
        for row, line in enumerate(text.splitlines(), 1):
            for category, pattern in PATTERNS.items():
                if pattern.search(line):
                    self.add(category, name, row)
            if any(pattern.search(line) for pattern in self.identities):
                self.add("local_identity", name, row)
            for match in EMAIL.finditer(line):
                if match.group().split("@", 1)[1].lower() not in ALLOWED_EMAIL_DOMAINS:
                    self.add("personal_email", name, row)
            for match in ASSIGNMENT.finditer(line):
                if not is_placeholder(match.group(1)):
                    self.add("sensitive_literal_assignment", name, row)
            for match in QUOTED_TOKEN.finditer(line):
                value = match.group(1)
                if is_placeholder(value) or re.fullmatch(r"[0-9a-fA-F]+", value):
                    continue
                # Require all three character classes to avoid ordinary code identifiers.
                if all(re.search(p, value) for p in (r"[a-z]", r"[A-Z]", r"[0-9]")) and entropy(value) >= 4.5:
                    self.add("high_entropy_review_required", name, row)

    def check_name(self, name):
        if not valid_path(name):
            self.add("unsafe_path", name)
            return False
        if forbidden_path(name):
            self.add("forbidden_release_file", name)
            return False
        if self.sensitive_name(name):
            self.add("sensitive_filename", name)
            return False
        return True

    def parse_manifest(self, raw):
        allowed = set()
        if len(raw) > MAX_BYTES:
            raise ValueError("manifest_size")
        lines = raw.decode("utf-8", errors="strict").splitlines()
        for row, line in enumerate(lines, 1):
            if not line or line.startswith("#"):
                continue
            if line != line.strip() or not self.check_name(line):
                self.add("invalid_manifest_entry", MANIFEST, row)
                continue
            if line in allowed:
                self.add("duplicate_manifest_entry", MANIFEST, row)
            allowed.add(line)
        if MANIFEST not in allowed:
            self.add("manifest_not_self_listed", MANIFEST)
        return allowed

    def manifest(self):
        try:
            if self.mode == "tree":
                target = self.root / MANIFEST
                if target.is_symlink() or not target.is_file():
                    self.add("missing_or_unsafe_manifest", MANIFEST)
                    return False
                if target.stat().st_size > MAX_BYTES:
                    raise ValueError("manifest_size")
                raw = target.read_bytes()
            else:
                spec = ":" + MANIFEST if self.mode == "staged" else "HEAD:" + MANIFEST
                if int(self.git("cat-file", "-s", spec)) > MAX_BYTES:
                    raise ValueError("manifest_size")
                raw = self.git("show", spec)
            self.allowed = self.parse_manifest(raw)
            return bool(self.allowed)
        except (OSError, ValueError, UnicodeError, RuntimeError):
            self.add("manifest_unreadable", MANIFEST)
            return False

    def check_inventory(self, found, allowed=None):
        expected = self.allowed if allowed is None else allowed
        for name in sorted(found - expected):
            self.add("not_allowlisted", name)
        for name in sorted(expected - found):
            self.add("missing_allowlisted_file", name)

    def tree(self):
        found = set()
        for current, dirs, files in os.walk(self.root, followlinks=False,
                                            onerror=lambda _err: self.add("unreadable_directory")):
            current_path = Path(current)
            for name in list(dirs):
                p = current_path / name
                relative = p.relative_to(self.root).as_posix()
                if relative == ".git":
                    dirs.remove(name)
                    continue
                if p.is_symlink():
                    self.add("symlink", relative)
                    dirs.remove(name)
                elif name.lower() in FORBIDDEN_DIRS:
                    self.add("forbidden_directory", relative)
                    dirs.remove(name)
            for name in files:
                p = current_path / name
                relative = p.relative_to(self.root).as_posix()
                if relative == ".git":
                    continue
                found.add(relative)
                self.check_name(relative)
                if relative not in self.allowed:
                    continue
                try:
                    file_stat = p.lstat()
                    if stat.S_ISLNK(file_stat.st_mode):
                        self.add("symlink", relative)
                        continue
                    if not stat.S_ISREG(file_stat.st_mode):
                        self.add("non_regular_file", relative)
                        continue
                    if file_stat.st_size > MAX_BYTES:
                        self.add("oversized_file", relative)
                        continue
                    if hasattr(os, "listxattr") and os.listxattr(p, follow_symlinks=False):
                        self.add("extended_attributes", relative)
                    if not p.resolve().is_relative_to(self.root):
                        self.add("path_escape", relative)
                        continue
                    self.scan_text(p.read_bytes(), relative)
                except OSError:
                    self.add("unreadable_file", relative)
        self.check_inventory(found)

    def index_entries(self):
        for entry in self.git("ls-files", "--stage", "-z").split(b"\x00"):
            if not entry:
                continue
            meta, name = entry.split(b"\t", 1)
            mode, oid, stage = meta.decode("ascii").split()
            yield mode, oid, stage, name.decode("utf-8", errors="strict")

    def object_bytes(self, oid, name):
        size = int(self.git("cat-file", "-s", oid))
        if size > MAX_BYTES:
            self.add("oversized_file", name)
            return None
        return self.git("cat-file", "blob", oid)

    def staged(self):
        found = set()
        for mode, oid, stage, name in self.index_entries():
            found.add(name)
            self.check_name(name)
            if stage != "0":
                self.add("unmerged_index", name)
                continue
            if mode not in {"100644", "100755"}:
                self.add("symlink_or_submodule_mode", name)
                continue
            raw = self.object_bytes(oid, name)
            if raw is not None:
                self.scan_text(raw, name)
        self.check_inventory(found)

    def history(self):
        object_ids = set(self.git("rev-list", "--objects", "--all", "--no-object-names").decode("ascii").splitlines())
        if not object_ids:
            self.add("empty_history")
            return
        object_types = {}
        for oid in object_ids:
            object_types[oid] = self.git("cat-file", "-t", oid).decode("ascii").strip()
        names = collections.defaultdict(set)
        commits = [oid for oid, kind in object_types.items() if kind == "commit"]
        # Ref roots can also point directly (or via a tag) at a tree.
        root_trees = set()
        for oid in self.git("for-each-ref", "--format=%(objectname)").decode("ascii").splitlines():
            seen = set()
            while object_types.get(oid) == "tag" and oid not in seen:
                seen.add(oid)
                if int(self.git("cat-file", "-s", oid)) > MAX_BYTES:
                    self.add("oversized_metadata", "<tag-metadata>")
                    break
                tag_data = self.git("cat-file", "tag", oid)
                oid = tag_data.splitlines()[0].split(b" ", 1)[1].decode("ascii")
            if object_types.get(oid) == "tree":
                root_trees.add(oid)
        for oid in commits + sorted(root_trees):
            found = set()
            for entry in self.git("ls-tree", "-r", "-z", "--full-tree", oid).split(b"\x00"):
                if not entry:
                    continue
                meta, raw_name = entry.split(b"\t", 1)
                mode, kind, blob_id = meta.decode("ascii").split()
                name = raw_name.decode("utf-8", errors="strict")
                found.add(name)
                self.check_name(name)
                if mode not in {"100644", "100755"} or kind != "blob":
                    self.add("symlink_or_submodule_mode", name)
                names[blob_id].add(name)
            try:
                spec = oid + ":" + MANIFEST
                if int(self.git("cat-file", "-s", spec)) > MAX_BYTES:
                    raise ValueError("manifest_size")
                historical_allowed = self.parse_manifest(self.git("show", spec))
                self.check_inventory(found, historical_allowed)
            except (OSError, ValueError, UnicodeError, RuntimeError):
                self.add("historical_manifest_unreadable", MANIFEST)
        for oid, kind in object_types.items():
            if kind in {"commit", "tag"}:
                label = "<" + kind + "-metadata>"
                size = int(self.git("cat-file", "-s", oid))
                if size > MAX_BYTES:
                    self.add("oversized_metadata", label)
                else:
                    self.scan_text(self.git("cat-file", kind, oid), label)
            elif kind == "blob":
                paths = names.get(oid) or {"<unmapped-blob>"}
                if oid not in names:
                    self.add("unmapped_history_blob", "<unmapped-blob>")
                for name in paths:
                    raw = self.object_bytes(oid, name)
                    if raw is not None:
                        self.scan_text(raw, name)

    def run(self):
        try:
            if self.manifest():
                getattr(self, self.mode)()
        except (OSError, UnicodeError, ValueError, RuntimeError, subprocess.SubprocessError):
            self.add("audit_incomplete")
        records = [{"category": c, "path": p, "line": n} for c, p, n in sorted(self.findings)]
        return {"ok": not records, "mode": self.mode, "scanned_items": self.scanned,
                "finding_count": len(records), "findings": records}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--tree", action="store_true")
    mode.add_argument("--staged", action="store_true")
    mode.add_argument("--history", action="store_true")
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parent.parent)
    args = parser.parse_args()
    selected = "history" if args.history else "staged" if args.staged else "tree"
    try:
        result = Audit(args.root.resolve(), selected).run()
    except Exception:
        result = {"ok": False, "mode": selected, "scanned_items": 0, "finding_count": 1,
                  "findings": [{"category": "audit_incomplete", "path": "<repository>", "line": 0}]}
    print(json.dumps(result, ensure_ascii=True, indent=2))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
