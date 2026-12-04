"""Deploy vercel-tokyo-relay Worker + enable its workers.dev subdomain.
UUID, JIEDIAN_UUID and MIAMI_UUID come from env vars (never written to disk).
TG_BOT_TOKEN and TG_PUSH_KEY are optional (Telegram push relay); when set,
both are added as plain_text bindings.
Usage: UUID=<uuid> JIEDIAN_UUID=<uuid> MIAMI_UUID=<uuid> [TG_BOT_TOKEN=<t> TG_PUSH_KEY=<k>] python3 deploy.py
"""
import json, os, subprocess, sys

ACCOUNT_ID = "027eba6fe4622826f344b77af2cd2806"
WORKER = "vercel-tokyo-relay"
UUID = os.environ.get("UUID", "").strip().lower()
JIEDIAN_UUID = os.environ.get("JIEDIAN_UUID", "").strip().lower()
MIAMI_UUID = os.environ.get("MIAMI_UUID", "").strip().lower()
TG_BOT_TOKEN = os.environ.get("TG_BOT_TOKEN", "").strip()
TG_PUSH_KEY = os.environ.get("TG_PUSH_KEY", "").strip()
if not UUID or not JIEDIAN_UUID or not MIAMI_UUID:
    print("UUID, JIEDIAN_UUID and MIAMI_UUID env vars are all required", file=sys.stderr)
    sys.exit(1)
if bool(TG_BOT_TOKEN) != bool(TG_PUSH_KEY):
    print("TG_BOT_TOKEN and TG_PUSH_KEY must be set together", file=sys.stderr)
    sys.exit(1)

with open('/home/hatch/workspace/vercel-tokyo-relay/worker.js', 'r', encoding='utf-8') as f:
    worker_code = f.read()

def run(code_js):
    args = {"account_id": ACCOUNT_ID, "code": code_js}
    result = subprocess.run(
        ["/opt/hatch/bin/cloudflare", "execute", "--arguments-json", json.dumps(args)],
        capture_output=True, text=True, timeout=120)
    print("STDOUT:", result.stdout[:3000])
    print("STDERR:", result.stderr[:1500])
    print("RC:", result.returncode)
    return result.returncode == 0

# 1. Upload the script with the UUID plain_text bindings (+ TG relay if set).
bindings = [
    {"type": "plain_text", "name": "UUID", "text": UUID},
    {"type": "plain_text", "name": "JIEDIAN_UUID", "text": JIEDIAN_UUID},
    {"type": "plain_text", "name": "MIAMI_UUID", "text": MIAMI_UUID},
]
if TG_BOT_TOKEN and TG_PUSH_KEY:
    bindings.append({"type": "plain_text", "name": "TG_BOT_TOKEN", "text": TG_BOT_TOKEN})
    bindings.append({"type": "plain_text", "name": "TG_PUSH_KEY", "text": TG_PUSH_KEY})
code_js = (
    "async () => {\n"
    " const code = " + json.dumps(worker_code) + ";\n"
    " const metadata = {main_module: \"worker.js\", bindings: " + json.dumps(bindings) + ", compatibility_date: \"2024-01-01\"};\n"
    " const form = new FormData();\n"
    " form.append(\"metadata\", new Blob([JSON.stringify(metadata)], {type: \"application/json\"}));\n"
    " form.append(\"worker.js\", new Blob([code], {type: \"application/javascript+module\"}), \"worker.js\");\n"
    " return cloudflare.request({method: \"PUT\", path: \"/accounts/" + ACCOUNT_ID + "/workers/scripts/" + WORKER + "\", body: form});\n"
    "}"
)
print("=== upload script ===")
if not run(code_js):
    sys.exit(1)

# 2. Enable workers.dev for this Worker.
code_js2 = (
    "async () => {"
    " return cloudflare.request({method: \"POST\", path: \"/accounts/" + ACCOUNT_ID + "/workers/scripts/" + WORKER + "/subdomain\", body: {enabled: true}});"
    "}"
)
print("=== enable subdomain ===")
if not run(code_js2):
    sys.exit(1)
print("DEPLOY OK")
