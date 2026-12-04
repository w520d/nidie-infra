import json, sys, urllib.request, pathlib
creds = json.loads(pathlib.Path.home().joinpath(".makefun/credentials").read_text())
key = creds["keys"]["https://make.fun"]["key"]
path = sys.argv[1]
out = sys.argv[2] if len(sys.argv)>2 else None
req = urllib.request.Request("https://make.fun"+path, headers={"x-api-key": key, "Accept":"application/json"})
with urllib.request.urlopen(req, timeout=60) as r:
    data = json.loads(r.read())
if out:
    pathlib.Path(out).write_text(json.dumps(data, indent=2, ensure_ascii=False))
print(json.dumps(data, indent=2, ensure_ascii=False)[:3000])
