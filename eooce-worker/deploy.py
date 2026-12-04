import json, subprocess, sys
with open('/home/hatch/workspace/workbuddy-tmp/eooce-worker.js', 'r', encoding='utf-8') as f:
    worker_code = f.read()
code_js = (
    "async () => {\n"
    " const code = " + json.dumps(worker_code) + ";\n"
    " const metadata = {main_module: \"_worker.js\", bindings: [], compatibility_date: \"2024-01-01\"};\n"
    " const form = new FormData();\n"
    " form.append(\"metadata\", new Blob([JSON.stringify(metadata)], {type: \"application/json\"}));\n"
    " form.append(\"_worker.js\", new Blob([code], {type: \"application/javascript+module\"}), \"_worker.js\");\n"
    " return cloudflare.request({method: \"PUT\", path: \"/accounts/027eba6fe4622826f344b77af2cd2806/workers/scripts/jiedian1122\", body: form});\n"
    "}"
)
args = {"account_id": "027eba6fe4622826f344b77af2cd2806", "code": code_js}
result = subprocess.run(["/opt/hatch/bin/cloudflare", "execute", "--arguments-json", json.dumps(args)], capture_output=True, text=True, timeout=120)
print("STDOUT:", result.stdout[:4000])
print("STDERR:", result.stderr[:2000])
print("RC:", result.returncode)
