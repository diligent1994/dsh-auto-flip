#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""link_deps.py — junction/symlink the dsh host `@deepseek-ai/*` dependencies
into this plugin's node_modules so the plugin builds against the exact same
host SDK the running dsh serves.

The dsh global install bundles all @deepseek-ai host packages inside its own
node_modules (typically
  <global>/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/* ).
This script finds that location and links the packages this plugin imports
from source as devDependencies so tsc / tsdown resolve them.

Usage:
    python scripts/link_deps.py

Override the host search root with the DSH_GLOBAL_ROOT environment variable if
auto-detection misses your install.
"""
import json
import os
import shutil
import sys
from pathlib import Path

MONOREPO_AI = "@deepseek-ai"

# Packages the plugin imports directly from source (peer + exact imports).
REQUIRED = ["cordis", "dsh-agent-loop", "dsh-api-session-controller", "schemastery"]


def find_dsh_host_node_modules():
    """Locate the @deepseek-ai host packages bundled inside the dsh install."""
    override = os.environ.get("DSH_GLOBAL_ROOT")
    candidates = []
    if override:
        candidates.append(Path(override))
    # Common global roots.
    for root in (
        str(Path.home() / ".local" / "node_modules" / "@deepseek-ai" / "dsh" / "node_modules"),
        "/usr/lib/node_modules/@deepseek-ai/dsh/node_modules",
        "/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules",
    ):
        candidates.append(Path(root))

    seen = set()
    for cand in candidates:
        try:
            real = cand.resolve()
        except OSError:
            continue
        if real in seen:
            continue
        seen.add(real)
        if (real / MONOREPO_AI / "cordis").is_dir():
            return real
    return None


def link(source_pkg_dir, target_pkg_dir):
    """Create a symlink (dir) or junction (win) pointing target at source."""
    target_pkg_dir.parent.mkdir(parents=True, exist_ok=True)
    if target_pkg_dir.is_symlink() or target_pkg_dir.is_dir():
        if target_pkg_dir.is_symlink() or (
            target_pkg_dir.is_dir() and not target_pkg_dir.is_symlink()
        ):
            # Unlink whatever is there first (npm-installed real dir, or old link).
            try:
                if target_pkg_dir.is_symlink():
                    target_pkg_dir.unlink()
                else:
                    shutil.rmtree(target_pkg_dir)
            except OSError as e:
                print(f"[link] could not clear {target_pkg_dir}: {e}", file=sys.stderr)
                return False
    try:
        if sys.platform == "win32":
            # junction dir link
            os.system(f'cmd /c mklink /J "{target_pkg_dir}" "{source_pkg_dir}"')
        else:
            target_pkg_dir.symlink_to(source_pkg_dir, target_is_directory=True)
        return True
    except OSError as e:
        print(f"[link] failed: {e}", file=sys.stderr)
        return False


def main():
    pkg_root = Path(__file__).resolve().parents[1]
    node_modules = pkg_root / "node_modules"
    nm_ai = node_modules / MONOREPO_AI

    host = find_dsh_host_node_modules()
    if host is None:
        print(
            "[link] ERROR: could not locate dsh host node_modules with "
            "@deepseek-ai/cordis. Set DSH_GLOBAL_ROOT.",
            file=sys.stderr,
        )
        sys.exit(1)
    print(f"[link] host root: {host}")

    ok = 0
    for pkg in REQUIRED:
        src = host / MONOREPO_AI / pkg
        if not src.is_dir():
            print(f"[link] WARN: host package {pkg} not found, skipping", file=sys.stderr)
            continue
        dst = nm_ai / pkg
        if pkg in ("dsh-agent-loop", "dsh-api-session-controller"):
            # Only needed for type resolution; if host lacks them, continue.
            pass
        if link(src, dst):
            ok += 1
            print(f"[link] linked {MONOREPO_AI}/{pkg}")
    print(f"[link] done, {ok}/{len(REQUIRED)} packages linked")
    if ok == 0:
        sys.exit(1)


if __name__ == "__main__":
    main()