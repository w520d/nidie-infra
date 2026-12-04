#!/usr/bin/env python3
"""nidie node launcher - runs sing-box (VLESS over WebSocket) inside the
Nodaroo Python container. Standard library only.

- Downloads the sing-box binary from official SagerNet GitHub releases
  on first run (resolves the latest tag via redirect, falls back to the
  pinned version below).
- Generates a client UUID once, persists it to .node-state.json inside
  the container (never in git, never in this file).
- Listens on 0.0.0.0:$SERVER_PORT (panel-provided), WS path /vless.
- No TLS at origin: TLS is terminated by the Cloudflare relay.
- Runs sing-box in the foreground; if it exits, this process exits too
  so the panel's auto-restart can bring it back (no tight restart loop).
"""
import json
import os
import platform
import shutil
import subprocess
import sys
import tarfile
import threading
import time
import urllib.request
import uuid

BASE = os.path.dirname(os.path.abspath(__file__))
BIN = os.path.join(BASE, "sing-box")
STATE = os.path.join(BASE, ".node-state.json")
CONFIG = os.path.join(BASE, "sing-box-config.json")
PINNED_VERSION = "v1.14.7"
WS_PATH = "/vless"


def log(msg):
    print("[launcher] " + msg, flush=True)


def latest_version():
    try:
        req = urllib.request.Request(
            "https://github.com/SagerNet/sing-box/releases/latest", method="GET"
        )
        with urllib.request.urlopen(req, timeout=20) as resp:
            tag = resp.geturl().rstrip("/").rsplit("/", 1)[-1]
        if tag.startswith("v") and tag[1].split(".")[0].isdigit():
            return tag
    except Exception as exc:  # noqa: BLE001 - fall back to pinned version
        log("version lookup failed (%s), using pinned %s" % (exc, PINNED_VERSION))
    return PINNED_VERSION


def binary_works():
    try:
        proc = subprocess.run(
            [BIN, "version"], capture_output=True, text=True, timeout=20
        )
        return proc.returncode == 0
    except Exception:  # noqa: BLE001 - treat as broken
        return False


def download_binary():
    version = latest_version()
    machine = platform.machine().lower()
    arch = "arm64" if machine in ("aarch64", "arm64") else "amd64"
    short = version.lstrip("v")
    name = "sing-box-%s-linux-%s.tar.gz" % (short, arch)
    url = "https://github.com/SagerNet/sing-box/releases/download/%s/%s" % (
        version,
        name,
    )
    log("downloading %s" % url)
    tmp = os.path.join(BASE, name)
    urllib.request.urlretrieve(url, tmp)
    if os.path.getsize(tmp) < 5_000_000:
        raise RuntimeError("downloaded file suspiciously small")
    with tarfile.open(tmp, "r:gz") as tf:
        tf.extractall(BASE)
    os.remove(tmp)
    dirname = os.path.join(BASE, "sing-box-%s-linux-%s" % (short, arch))
    os.replace(os.path.join(dirname, "sing-box"), BIN)
    os.chmod(BIN, 0o755)
    shutil.rmtree(dirname, ignore_errors=True)
    log("sing-box %s ready" % version)


def ensure_binary():
    if os.path.isfile(BIN) and os.access(BIN, os.X_OK) and binary_works():
        log("sing-box binary present")
        return
    if os.path.isfile(BIN):
        os.remove(BIN)
    try:
        download_binary()
    except Exception as exc:  # noqa: BLE001 - surface and exit, panel retries
        log("download failed: %s" % exc)
        sys.exit(1)
    if not binary_works():
        log("downloaded binary does not run")
        sys.exit(1)


def load_state():
    if os.path.isfile(STATE):
        with open(STATE, "r", encoding="utf-8") as f:
            return json.load(f)
    state = {"uuid": str(uuid.uuid4())}
    with open(STATE, "w", encoding="utf-8") as f:
        json.dump(state, f)
    log("generated new client UUID (stored in .node-state.json)")
    return state


def write_config(port, client_uuid):
    cfg = {
        "log": {"level": "warn"},
        "inbounds": [
            {
                "type": "vless",
                "listen": "0.0.0.0",
                "listen_port": port,
                "users": [{"uuid": client_uuid, "flow": ""}],
                "transport": {"type": "ws", "path": WS_PATH},
            }
        ],
        "outbounds": [{"type": "direct"}],
    }
    with open(CONFIG, "w", encoding="utf-8") as f:
        json.dump(cfg, f)


def run_bot():
    """Run the RSS image pusher in a background thread, if configured.

    The bot is optional: without a valid bot_config.json it logs once and
    stays out of the way. Any failure is contained here and never affects
    the sing-box node process.
    """
    try:
        import bot as bot_module
    except Exception as exc:  # noqa: BLE001 - node must survive a bot bug
        log("bot unavailable: %s" % exc)
        return
    try:
        bot_module.run_forever()
    except Exception as exc:  # noqa: BLE001 - contained
        log("bot stopped: %s" % exc)


def main():
    port = int(os.environ.get("SERVER_PORT", "25908"))
    state = load_state()
    ensure_binary()
    write_config(port, state["uuid"])
    # Minimal console output: the deployer reads these three lines to
    # configure the relay. No subscription URLs are printed here.
    log("NODE_UUID=%s" % state["uuid"])
    log("NODE_PATH=%s" % WS_PATH)
    log("NODE_PORT=%d" % port)
    log("starting sing-box")
    proc = subprocess.Popen([BIN, "run", "-c", CONFIG])
    threading.Thread(target=run_bot, name="rss-bot", daemon=True).start()
    try:
        rc = proc.wait()
    except KeyboardInterrupt:
        proc.terminate()
        rc = proc.wait()
    log("sing-box exited with code %s" % rc)
    time.sleep(5)
    sys.exit(rc if isinstance(rc, int) else 1)


if __name__ == "__main__":
    main()
