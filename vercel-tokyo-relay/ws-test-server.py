"""Minimal stdlib-only VLESS-over-WebSocket smoke test.
Runs on the Shanghai Tencent server (no Node there) to prove the node works
from inside mainland China. Sends the same first message as the Node client:
VLESS header + HTTP GET for example.com in one masked binary frame.
"""
import socket, ssl, base64, os, struct, sys, uuid as uuidmod

HOST = 'vercel-tokyo.allone.qzz.io'
UUID = os.environ.get("VLESS_TEST_UUID", "<UUID>")  # 测试时填入节点 UUID（不要把真实 UUID 写进仓库）

def build_vless(uuid_str):
    host = b'example.com'
    http = b'GET / HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n'
    head = bytearray()
    head.append(0x00)
    head += uuidmod.UUID(uuid_str).bytes
    head.append(0x00)   # addon length
    head.append(0x01)   # TCP
    head += struct.pack('>H', 80)
    head.append(0x02)   # domain
    head.append(len(host))
    head += host
    return bytes(head) + http

key = base64.b64encode(os.urandom(16)).decode()
req = ("GET /api/vless HTTP/1.1\r\nHost: " + HOST + "\r\nUpgrade: websocket\r\n"
       "Connection: Upgrade\r\nSec-WebSocket-Key: " + key + "\r\n"
       "Sec-WebSocket-Version: 13\r\n\r\n").encode()
ctx = ssl.create_default_context()
ss = ctx.wrap_socket(socket.create_connection((HOST, 443), timeout=15),
                     server_hostname=HOST)
ss.sendall(req)
resp = b''
while b'\r\n\r\n' not in resp:
    chunk = ss.recv(4096)
    if not chunk:
        print('HANDSHAKE: no response')
        sys.exit(1)
    resp += chunk
print('HANDSHAKE:', resp.split(b'\r\n')[0].decode(errors='replace'))
if b'101' not in resp.split(b'\r\n')[0]:
    sys.exit(1)

payload = build_vless(UUID)
mask = os.urandom(4)
masked = bytes(x ^ mask[i % 4] for i, x in enumerate(payload))
frame = bytes([0x82, 0x80 | len(payload)]) + mask + masked
ss.sendall(frame)

data = b''
ss.settimeout(15)
try:
    while b'Example Domain' not in data and len(data) < 10000:
        hdr = ss.recv(2)
        if len(hdr) < 2:
            break
        ln = hdr[1] & 0x7f
        if ln == 126:
            ln = struct.unpack('>H', ss.recv(2))[0]
        elif ln == 127:
            ln = struct.unpack('>Q', ss.recv(8))[0]
        chunk = b''
        while len(chunk) < ln:
            c = ss.recv(ln - len(chunk))
            if not c:
                break
            chunk += c
        data += chunk
except socket.timeout:
    pass
print('GOT Example Domain:', b'Example Domain' in data, 'total bytes:', len(data))
sys.exit(0 if b'Example Domain' in data else 1)
