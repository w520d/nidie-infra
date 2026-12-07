#!/usr/bin/env python3
"""Sync cross-channel image dedup hashes into the Nodaroo bot container.

Reads the three Tencent-server push pipelines' sent-image dHash stores
(XHS ~/spider_xhs/.pushed_hashes.json, Weibo ~/weibo/.pushed_hashes.json,
Xiuren ~/xiuren/.pushed_hashes.json), unions them, and writes the union
to /.shared_hashes.json (volume root) via the Nodaroo panel API.

The bot checks every candidate image against this shared union in
addition to its own sent_hashes, so a picture already pushed by any
server-side channel is never re-pushed by the bot from a 360/Sogou search.

The panel files API is flaky (DaemonConnectionException 500s); the write
is retried up to 5 times with backoff. The bot treats a missing/stale
shared file as "no shared hashes" (fail-open), so a failed sync only
means cross-channel dedup is briefly out of date, never a push outage.
"""
import json
import os
import subprocess
import sys
import time

sys.path.insert(0, os.path.expanduser(
    "~/workspace/custom-connectors/custom.nodaroo/bin"))
from nodaroo import _request  # noqa: E402

SERVER = "ubuntu@124.223.197.26"
SSH = ["ssh", "-o", "ProxyCommand=none", "-o", "IdentitiesOnly=yes",
       "-i", os.path.expanduser("~/.ssh/id_ed25519"),
       "-o", "UserKnownHostsFile=" + os.path.expanduser("~/.ssh/known_hosts"),
       SERVER]
HASH_FILES = [
    "~/spider_xhs/.pushed_hashes.json",
    "~/weibo/.pushed_hashes.json",
    "~/xiuren/.pushed_hashes.json",
]
SERVER_ID = "a1a714e3"
REMOTE_PATH = "/.shared_hashes.json"
MAX_HASHES = 20000


def read_server_hashes():
    # cat the three JSON hash lists and merge locally (avoids quoting a
    # python one-liner through the remote shell).
    hashes = set()
    for path in HASH_FILES:
        r = subprocess.run(SSH + ["cat", path],
                           capture_output=True, text=True, timeout=120)
        if r.returncode != 0:
            raise RuntimeError("ssh cat %s failed: %s"
                               % (path, r.stderr.strip()[-300:]))
        hashes.update(int(h) for h in json.loads(r.stdout))
    return hashes


def write_shared(hashes):
    body = json.dumps(sorted(hashes)[-MAX_HASHES:])
    tmp = "/tmp/shared_hashes.json"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(body)
    cli = os.path.expanduser(
        "~/workspace/custom-connectors/custom.nodaroo/bin/nodaroo.py")
    last = None
    for attempt in range(5):
        r = subprocess.run(
            ["python3", cli, "write", SERVER_ID, REMOTE_PATH, tmp],
            capture_output=True, text=True, timeout=120)
        if r.returncode == 0:
            return len(hashes)
        last = (r.stdout + r.stderr).strip()[-300:]
        time.sleep(10 * (attempt + 1))
    raise RuntimeError("panel write failed after 5 tries: %s" % last)


def main():
    hashes = read_server_hashes()
    n = write_shared(hashes)
    print("shared_hashes synced: %d hashes -> %s" % (n, REMOTE_PATH))


if __name__ == "__main__":
    main()
