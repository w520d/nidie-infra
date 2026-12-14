/**
 * vercel-tokyo-relay — Cloudflare Worker front door for the VLESS nodes.
 *
 * Why this exists: *.vercel.app and *.workers.dev are unreachable from
 * mainland China (DNS resolves to a wrong address and TCP/443 is blocked),
 * so clients there cannot reach the Vercel functions or the Workers
 * directly. This Worker runs on Cloudflare's edge behind the user's own
 * domains (which resolve correctly) and relays WebSocket traffic.
 * The VLESS protocol and the UUID check still happen end-to-end at the
 * origin (Vercel function / jiedian Worker / Nodaroo container); this
 * Worker only passes frames through.
 *
 * One shared domain (nodes.allone.qzz.io) serves every node by path, so
 * no new domain is needed per node:
 *   /tokyo, /sg, /us, /de   -> Vercel nodes (WS at /<region>/api/vless)
 *   /jiedian                -> the jiedian Worker (WS at /jiedian/?ed=2560)
 *   /miami                  -> Nodaroo container (plain WS at us5.nodaroo.fun:25908/vless)
 *   /<region>/api/sub       -> Clash YAML for that region
 *   /jiedian/api/sub        -> Clash YAML for jiedian
 *   /miami/api/sub          -> Clash YAML for the Miami node
 *   /api/sub                -> combined Clash YAML with all nodes
 *   /api/sub?format=base64  -> base64 vless:// list (Shadowrocket / v2rayNG)
 * Legacy: vercel-tokyo.allone.qzz.io still serves Tokyo at /api/vless
 * and /api/sub.
 *
 * Env: UUID (plain_text binding) — the Vercel nodes' client UUID.
 *      JIEDIAN_UUID (plain_text binding) — the jiedian node's UUID.
 *      MIAMI_UUID (plain_text binding) — the Nodaroo Miami node's UUID.
 */

import { connect } from 'cloudflare:sockets';

const REGIONS = {
  tokyo: { upstream: 'https://vercel-vless-tokyo-ruby.vercel.app/api/vless', name: 'Vercel-Tokyo' },
  sg: { upstream: 'https://vercel-vless-singapore.vercel.app/api/vless', name: 'Vercel-Singapore' },
  us: { upstream: 'https://vercel-vless-usa.vercel.app/api/vless', name: 'Vercel-USA' },
  de: { upstream: 'https://vercel-vless-frankfurt.vercel.app/api/vless', name: 'Vercel-Germany' },
};
const JIEDIAN_UPSTREAM = 'https://jiedian25-11-25.2821735914w.workers.dev/?ed=2560';
const MIAMI_UPSTREAM = 'http://us5.nodaroo.fun:25908/vless';
// Nodaroo shuts down 2026-12-30; drop Miami from subs after that (CST).
const MIAMI_EXPIRY_MS = Date.UTC(2026, 11, 29, 16, 0, 0);
const miamiAlive = () => Date.now() < MIAMI_EXPIRY_MS;

function validCfip(s) {
  return !!s && s.length <= 253 && /^[A-Za-z0-9._-]+$/.test(s) && !s.includes('..');
}

function vlessLink(uuid, host, wsPath, name) {
  return 'vless://' + uuid + '@' + host + ':443'
    + '?encryption=none&security=tls&sni=' + host
    + '&type=ws&host=' + host + '&path=' + encodeURIComponent(wsPath) + '#' + encodeURIComponent(name);
}

function clashYaml(nodes, opts) {
  opts = opts || {};
  const cfip = validCfip(opts.cfip) ? opts.cfip : null;
  const lines = ['port: 7890', 'socks-port: 7891', 'allow-lan: false', 'mode: rule', 'log-level: info'];
  // OpenVPN is an L3 outbound: with fake-ip DNS the client dials
  // 198.18.x.x inside the tunnel and every connection times out
  // (verified 2026-12-13). Profiles containing JP home nodes must use
  // redir-host so real IPs are dialed through the tunnel.
  if (nodes.some(n => n.name.startsWith('🇯🇵JP家宽'))) {
    lines.push('dns:', '  enable: true', '  enhanced-mode: redir-host',
      '  nameserver:', '    - https://dns.alidns.com/dns-query', '    - 223.5.5.5',
      '  fallback:', '    - https://dns.google/dns-query', '    - 8.8.8.8');
  }
  lines.push('proxies:');
  for (const n of nodes) {
    if (n.rawLines) { n.rawLines.forEach(l => lines.push(l)); continue; }
    const sni = n.sni || n.host;
    lines.push('  - name: ' + JSON.stringify(n.name));
    lines.push('    type: ' + (n.type || 'vless'));
    // cfip only rewrites server for our CF-fronted nodes; sni/Host stay.
    lines.push('    server: ' + ((cfip && n.cfFronted) ? cfip : (n.server || n.host)));
    lines.push('    port: ' + (n.port || 443));
    if (n.type === 'trojan') {
      lines.push('    password: ' + JSON.stringify(n.password || ''));
      lines.push('    sni: ' + sni);
    } else {
      lines.push('    uuid: ' + n.uuid);
      lines.push('    tls: true');
      lines.push('    servername: ' + sni);
    }
    if (n.fingerprint) lines.push('    client-fingerprint: ' + n.fingerprint);
    lines.push('    network: ws');
    lines.push('    ws-opts:');
    lines.push('      path: ' + JSON.stringify(n.wsPath || '/'));
    lines.push('      headers:');
    lines.push('        Host: ' + (n.wsHost || sni));
  }
  lines.push('proxy-groups:');
  const names = nodes.map(n => n.name);
  const pick = (...want) => want.filter(w => names.includes(w));
  if (opts.groups) {
    const auto = pick('Vercel-Tokyo', 'Vercel-Singapore', 'Jiedian');
    const ai = pick('Vercel-USA', 'Vercel-Tokyo', 'Vercel-Singapore');
    const fb = pick('Vercel-Tokyo', 'Vercel-Singapore', 'Jiedian', 'Vercel-USA', 'Vercel-Germany');
    const temp = pick('Nodaroo-Miami');
    const grp = (name, type, members, extra) => {
      if (!members.length) return;
      lines.push('  - name: ' + JSON.stringify(name));
      lines.push('    type: ' + type);
      (extra || []).forEach(e => lines.push('    ' + e));
      lines.push('    proxies:');
      members.forEach(m => lines.push('      - ' + JSON.stringify(m)));
    };
    const jpHome = names.filter(n => n.startsWith('🇯🇵JP家宽'));
    // OpenVPN handshake + tunnel dial regularly exceeds the default 5s
    // url-test timeout; give JP home nodes 15s or they all show red.
    // Chain mode (?vpngate=chain, 2026-12-13): mainland direct OpenVPN
    // handshakes time out, so TCP JP nodes dial THROUGH existing nodes
    // via dialer-proxy -> relay url-test group. UDP JP nodes cannot
    // chain over WS outbounds and are dropped in chain mode.
    const jpGroup = opts.chain ? '🇯🇵 日本家宽链式' : '🇯🇵 日本家宽';
    grp(jpGroup, 'url-test', jpHome, ['url: http://www.gstatic.com/generate_204', 'interval: 300', 'tolerance: 50', 'lazy: false', 'timeout: 20000']);
    if (opts.chain) {
      const relay = pick('Vercel-Tokyo', 'Jiedian-HK-vless', 'Jiedian-HK-trojan', 'Vercel-Singapore', 'Jiedian-JP-vless', 'Jiedian');
      grp('🔗 中转节点', 'url-test', relay, ['url: http://www.gstatic.com/generate_204', 'interval: 300', 'tolerance: 50', 'timeout: 5000']);
    }
    grp('⚡ 自动优选', 'url-test', auto, ['url: http://www.gstatic.com/generate_204', 'interval: 300', 'tolerance: 50']);
    grp('🤖 AI专属', 'select', ai);
    grp('🛡️ 故障转移', 'fallback', fb, ['url: http://www.gstatic.com/generate_204', 'interval: 300']);
    grp('🗑️ 临期备用', 'select', temp);
    lines.push('  - name: "PROXY"');
    lines.push('    type: select');
    lines.push('    proxies:');
    [['🇯🇵 日本家宽链式', opts.chain ? jpHome : []], ['🇯🇵 日本家宽', opts.chain ? [] : jpHome], ['⚡ 自动优选', auto], ['🤖 AI专属', ai],
     ['🛡️ 故障转移', fb], ['🗑️ 临期备用', temp]].forEach(([g, members]) => {
      if (members.length) lines.push('      - ' + JSON.stringify(g));
    });
    names.forEach(m => lines.push('      - ' + JSON.stringify(m)));
  } else {
    lines.push('  - name: "PROXY"');
    lines.push('    type: select');
    lines.push('    proxies:');
    names.forEach(m => lines.push('      - ' + JSON.stringify(m)));
  }
  lines.push('rules:');
  lines.push('  - MATCH,PROXY');
  lines.push('');
  return lines.join('\n');
}

// Parse one vless:// or trojan:// link (jiedian upstream format) to a node.
function parseNodeLink(link) {
  try {
    const u = new URL(link.trim());
    if (u.protocol !== 'vless:' && u.protocol !== 'trojan:') return null;
    const q = u.searchParams;
    const name = decodeURIComponent(u.hash.slice(1)) || u.hostname;
    const node = {
      name: 'Jiedian-' + name,
      type: u.protocol.slice(0, -1),
      server: u.hostname,
      host: u.hostname,
      port: parseInt(u.port || '443', 10),
      sni: q.get('sni') || q.get('peer') || u.hostname,
      wsHost: q.get('host') || q.get('sni') || u.hostname,
      wsPath: q.get('path') || '/',
      fingerprint: q.get('fp') || '',
    };
    if (node.type === 'vless') node.uuid = decodeURIComponent(u.username);
    else node.password = decodeURIComponent(u.username);
    return node;
  } catch { return null; }
}

// ---- Stale-while-revalidate edge cache (2026-12-13 timeout fix) ----
// caches.default is per-colo and the old 30-min max-age meant every
// expiry (and every cold colo) paid the full synchronous rebuild:
// VPN Gate list + ip-api + TCP probes measured 22-23s, jiedian 4s.
// Clash gives up long before that ("context deadline exceeded").
// Now snapshots live 24h with an embedded timestamp: fresh (<30 min)
// served as-is, stale served IMMEDIATELY while a background refresh
// (ctx.waitUntil) rebuilds. Only a never-warmed colo pays cold cost,
// and prewarming (scheduled tick + ordinary combined-sub requests)
// makes that rare. Old-format entries (bare array) parse as stale.
const CACHE_FRESH_MS = 30 * 60 * 1000;
// Snapshots live in KV (env.SUB_CACHE, namespace relay-sub-cache) so
// they are GLOBAL: a snapshot built in any colo serves every colo.
// caches.default alone was per-colo, and anycast spread imports over
// cold colos that each paid the 22s rebuild. Edge cache stays as a
// fallback if the KV binding is ever missing.
async function readSnapshot(env, kvKey, cacheKey) {
  try {
    if (env && env.SUB_CACHE) {
      const data = await env.SUB_CACHE.get(kvKey, { type: 'json', cacheTtl: 60 });
      if (data && Array.isArray(data.nodes)) return data;
      if (Array.isArray(data)) return { ts: 0, nodes: data };
    }
  } catch { /* fall through to edge */ }
  try {
    const hit = await caches.default.match(cacheKey);
    if (!hit) return null;
    const data = await hit.json();
    if (Array.isArray(data)) return { ts: 0, nodes: data };
    if (data && Array.isArray(data.nodes)) return data;
  } catch { /* treat as miss */ }
  return null;
}
async function writeSnapshot(env, kvKey, cacheKey, nodes) {
  const payload = JSON.stringify({ ts: Date.now(), nodes });
  try {
    if (env && env.SUB_CACHE) {
      await env.SUB_CACHE.put(kvKey, payload, { expirationTtl: 86400 });
    }
  } catch { /* best-effort */ }
  try {
    await caches.default.put(cacheKey, new Response(payload,
      { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=86400' } }));
  } catch { /* best-effort */ }
}
function background(ctx, promise) {
  const p = Promise.resolve(promise).catch(() => null);
  if (ctx && ctx.waitUntil) ctx.waitUntil(p);
  return p;
}

// Fetch jiedian's own subscription natively (no third-party converter).
// Cache-first SWR; cold fetch bounded at 3s.
const JIEDIAN_CACHE_KEY = new Request('https://cache.local/jiedian-sub-v1');
let jiedianRefresh = null;
function refreshJiedianNodes(jiedianUuid, env) {
  if (jiedianRefresh) return jiedianRefresh;
  jiedianRefresh = (async () => {
    try {
      const res = await fetch('https://jiedian.allone.de5.net/' + jiedianUuid, {
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) throw new Error('upstream ' + res.status);
      const text = await res.text();
      let decoded = text;
      try { decoded = atob(text.replace(/\s/g, '')); } catch { /* already plain */ }
      const nodes = decoded.split('\n').map(parseNodeLink).filter(Boolean);
      if (!nodes.length) throw new Error('no nodes parsed');
      await writeSnapshot(env, 'jiedian-sub-v1', JIEDIAN_CACHE_KEY, nodes);
      return nodes;
    } catch { return null; } finally { jiedianRefresh = null; }
  })();
  return jiedianRefresh;
}
async function fetchJiedianNodes(jiedianUuid, ctx, env) {
  const snap = await readSnapshot(env, 'jiedian-sub-v1', JIEDIAN_CACHE_KEY);
  if (snap && snap.nodes.length) {
    if (Date.now() - snap.ts > CACHE_FRESH_MS) background(ctx, refreshJiedianNodes(jiedianUuid, env));
    return snap.nodes;
  }
  return (await refreshJiedianNodes(jiedianUuid, env)) || [];
}

// ---- VPN Gate Japan residential nodes (self-written, 2026-12-13) ----
// Source: VPN Gate public relay list (volunteer-run, mostly home lines).
// Pipeline: JP only -> drop datacenter/hosting IPs (ip-api hosting flag +
// operator/ISP keyword blocklist) -> TCP liveness probe for tcp-proto
// nodes -> emit mihomo openvpn outbounds. VPN Gate data cipher is
// AES-128-CBC/SHA1 (SoftEther clone); mihomo <= 1.19.25 only supports
// AES-GCM and REJECTS THE WHOLE PROFILE on import ("unsupported openvpn
// cipher AES-128-CBC"), so these nodes must never be in the default
// combined subscription. They are opt-in only (?vpngate=1 or the
// dedicated /vpngate/ entry) and need core >= 1.19.26 (CBC support),
// ideally >= 1.19.34. Client-side url-test re-checks every 180s.
// Result cached 30 min at the edge; stale snapshot served on failure.
const DC_KEYWORDS = ['amazon', 'google', 'microsoft', 'oracle', 'alibaba', 'tencent',
  'vultr', 'digitalocean', 'linode', 'hetzner', 'ovh', 'cloud', 'hosting',
  'datacenter', 'data center', 'server', 'vps', 'university', 'academic',
  'institute', 'college', 'sakura internet', 'conoha', 'kagoya', 'xserver',
  'lolipop', 'heteml', 'muumuu', 'onamae', 'gmo', 'dti', 'interlink'];

function ovpnBlock(cfg, tag) {
  const m = cfg.match(new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>'));
  return m ? m[1].trim() : '';
}
function ovpnField(cfg, key) {
  const m = cfg.match(new RegExp('^' + key + '\\s+(\\S+)', 'm'));
  return m ? m[1] : '';
}

async function tcpAlive(host, port) {
  try {
    const sock = connect({ hostname: host, port });
    const ok = await Promise.race([
      sock.opened.then(() => true).catch(() => false),
      new Promise(r => setTimeout(() => r(false), 2000)),
    ]);
    try { sock.close().catch(() => {}); } catch { /* ignore */ } // never await: close() can hang on a pending connect
    return ok;
  } catch { return false; }
}

const VPNGATE_CACHE_KEY = new Request('https://cache.local/vpngate-jp-v3');
let vpnGateRefresh = null;
function refreshVpnGateNodes(env) {
  if (vpnGateRefresh) return vpnGateRefresh;
  vpnGateRefresh = buildVpnGateNodes(env).finally(() => { vpnGateRefresh = null; });
  return vpnGateRefresh;
}
// Cache-first SWR. opts.deadlineMs (combined sub): on a cold colo,
// don't hold the whole import hostage -- return [] after the deadline
// while the refresh finishes in the background and populates cache,
// so the client's next refresh includes the JP nodes.
async function fetchVpnGateNodes(ctx, opts, env) {
  const snap = await readSnapshot(env, 'vpngate-jp-v3', VPNGATE_CACHE_KEY);
  if (snap && snap.nodes.length) {
    if (Date.now() - snap.ts > CACHE_FRESH_MS) background(ctx, refreshVpnGateNodes(env));
    return snap.nodes;
  }
  const refresh = refreshVpnGateNodes(env);
  const deadlineMs = opts && opts.deadlineMs;
  if (deadlineMs) {
    const raced = await Promise.race([
      refresh,
      new Promise(r => setTimeout(() => r('__deadline__'), deadlineMs)),
    ]);
    if (raced === '__deadline__') { background(ctx, refresh); return []; }
    return raced || [];
  }
  return (await refresh) || [];
}

async function buildVpnGateNodes(env) {
  try {
    const res = await fetch('https://www.vpngate.net/api/iphone/', {
      signal: AbortSignal.timeout(10000),
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    if (!res.ok) throw new Error('vpngate ' + res.status);
    const text = await res.text();
    const cands = [];
    for (const line of text.split('\n')) {
      if (!line || line[0] === '*' || line[0] === '#') continue;
      const f = line.split(',');
      if (f.length < 15 || f[6] !== 'JP') continue;
      const cfgB64 = f[f.length - 1].trim();
      let cfg = '';
      try { cfg = atob(cfgB64); } catch { continue; }
      const proto = (ovpnField(cfg, 'proto') || 'udp').toLowerCase();
      const remote = cfg.match(/^remote\s+(\S+)\s+(\d+)/m);
      if (!remote) continue;
      cands.push({
        hostName: f[0], ip: f[1], score: +f[2] || 0, ping: +f[3] || 999,
        speed: +f[4] || 0, sessions: +f[7] || 0, operator: (f[12] || '').trim(),
        proto, server: remote[1], port: +remote[2], cfg,
      });
    }
    // Quality gate: decent speed, not overloaded, operator not datacenter-y.
    const filtered = cands.filter(c => {
      const hay = (c.operator + ' ' + c.hostName).toLowerCase();
      return c.speed >= 20e6 && c.sessions <= 120
        && !DC_KEYWORDS.some(k => hay.includes(k));
    }).sort((a, b) => b.score - a.score).slice(0, 40);
    if (!filtered.length) throw new Error('no JP candidates');
    // Datacenter classification (ip-api hosting flag) and TCP liveness
    // probes run CONCURRENTLY (they used to serialize: 8s + 4s).
    // Liveness: TCP-proto nodes probed for real. UDP nodes go FIRST:
    // 2026-12-13 production test, mihomo 1.19.35 vs 12 TCP-proto JP
    // nodes all failed handshake (AUTH_FAILED / timeout) while the
    // servers answered; UDP is OpenVPN's native mode for SoftEther
    // clones, so prefer it and keep probed TCP as filler. Client
    // url-test is the final arbiter either way.
    const tcpCands = filtered.filter(c => c.proto === 'tcp').slice(0, 12);
    const [hosting, probed] = await Promise.all([
      (async () => {
        const map = new Map();
        try {
          const r = await fetch('http://ip-api.com/batch?fields=status,query,hosting,isp,org,as', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(filtered.map(c => ({ query: c.ip }))),
            signal: AbortSignal.timeout(3000),
          });
          if (r.ok) for (const row of await r.json()) map.set(row.query, row);
        } catch { /* keyword filter already applied */ }
        return map;
      })(),
      Promise.all(tcpCands.map(async c => ({ c, ok: await tcpAlive(c.server, c.port) }))),
    ]);
    const isResidential = c => {
      const info = hosting.get(c.ip);
      if (!info) return true;
      if (info.hosting) return false;
      const hay = ((info.isp || '') + ' ' + (info.org || '') + ' ' + (info.as || '')).toLowerCase();
      return !DC_KEYWORDS.some(k => hay.includes(k));
    };
    const udp = filtered.filter(c => c.proto !== 'tcp' && isResidential(c)).slice(0, 12);
    const aliveTcp = probed.filter(p => p.ok && isResidential(p.c)).map(p => p.c);
    const chosen = [...udp, ...aliveTcp].slice(0, 12);
    if (!chosen.length) throw new Error('no alive JP nodes');
    const nodes = chosen.map((c, i) => {
      const name = '🇯🇵JP家宽-' + String(i + 1).padStart(2, '0')
        + ' ' + Math.round(c.speed / 1e6) + 'Mbps ' + c.proto.toUpperCase();
      const L = ['  - name: ' + JSON.stringify(name), '    type: openvpn',
        '    server: ' + c.server, '    port: ' + c.port, '    proto: ' + c.proto,
        '    username: vpn', '    password: vpn', '    udp: true', '    ping: 10',
        '    handshake-timeout: 30'];
      const cipher = ovpnField(c.cfg, 'cipher');
      if (cipher) {
        L.push('    cipher: ' + cipher.toUpperCase());
        // Negotiate exactly the server's cipher; offering GCM first made
        // SoftEther clones answer AUTH_FAILED in production tests.
        L.push('    data-ciphers: [' + cipher.toUpperCase() + ']');
        L.push('    data-ciphers-fallback: ' + cipher.toUpperCase());
      }
      const auth = ovpnField(c.cfg, 'auth');
      if (auth) L.push('    auth: ' + auth.toUpperCase());
      const compLzo = ovpnField(c.cfg, 'comp-lzo').toLowerCase();
      if (['yes', 'no', 'adaptive'].includes(compLzo)) {
        L.push('    comp-lzo: ' + JSON.stringify(compLzo));
      }
      for (const [tag, key] of [['ca', 'ca'], ['cert', 'cert'], ['key', 'key']]) {
        const block = ovpnBlock(c.cfg, tag);
        if (block) {
          L.push('    ' + key + ': |');
          block.split('\n').forEach(x => L.push('      ' + x.trim()));
        }
      }
      // Older mihomo cores declare tls-crypt without omitempty, so a
      // missing field fails the whole profile ("has unset fields:
      // tls-crypt"). Always emit it: real key if the .ovpn has one,
      // empty string otherwise (VPN Gate servers don't use tls-crypt).
      const tlsCrypt = ovpnBlock(c.cfg, 'tls-crypt');
      if (tlsCrypt) {
        L.push('    tls-crypt: |');
        tlsCrypt.split('\n').forEach(x => L.push('      ' + x.trim()));
      } else {
        L.push('    tls-crypt: ""');
      }
      return { name, rawLines: L };
    });
    await writeSnapshot(env, 'vpngate-jp-v3', VPNGATE_CACHE_KEY, nodes);
    return nodes;
  } catch {
    return null; // keep any stale snapshot; caller decides
  }
}

// Transform JP OpenVPN nodes into chained nodes: TCP only (UDP cannot
// ride WS dialer proxies), dialer-proxy points at the relay group.
function chainifyJp(jp) {
  return jp.filter(n => n.rawLines && n.rawLines.some(l => l.trim() === 'proto: tcp'))
    .map(n => {
      const name = n.name.replace('JP家宽', 'JP家宽链式');
      const rawLines = [];
      for (const l of n.rawLines) {
        if (l.includes('- name:')) {
          rawLines.push('  - name: ' + JSON.stringify(name));
          rawLines.push('    dialer-proxy: "🔗 中转节点"');
        } else if (l.trim() === 'udp: true') rawLines.push('    udp: false');
        else rawLines.push(l);
      }
      return { name, rawLines };
    });
}

function relayWs(request, upstream) {
  if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
    return new Response('Upgrade Required', { status: 426 });
  }
  const headers = new Headers();
  headers.set('Upgrade', 'websocket');
  const key = request.headers.get('Sec-WebSocket-Key');
  if (key) headers.set('Sec-WebSocket-Key', key);
  headers.set('Sec-WebSocket-Version', request.headers.get('Sec-WebSocket-Version') || '13');
  const proto = request.headers.get('Sec-WebSocket-Protocol');
  if (proto) headers.set('Sec-WebSocket-Protocol', proto);
  return fetch(upstream, { headers }).catch(() => new Response('Bad Gateway', { status: 502 }));
}

const SUB_HEADERS = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' };
function yamlResponse(text) {
  return new Response(text, { headers: { 'Content-Type': 'text/yaml; charset=utf-8', ...SUB_HEADERS } });
}
function base64Response(text) {
  return new Response(text, { headers: { 'Content-Type': 'text/plain; charset=utf-8', ...SUB_HEADERS } });
}
function homePage() {
  return new Response('<!doctype html><meta charset=utf-8><title>OK</title><h1>Service is running</h1>', {
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const host = url.hostname;
    const uuid = (env.UUID || '').trim().toLowerCase();
    const jiedianUuid = (env.JIEDIAN_UUID || '').trim().toLowerCase();
    const miamiUuid = (env.MIAMI_UUID || '').trim().toLowerCase();
    const path = url.pathname;
    const wantBase64 = url.searchParams.get('format') === 'base64';

    // Legacy Tokyo domain: unchanged behaviour.
    if (host === 'vercel-tokyo.allone.qzz.io') {
      if (path === '/api/sub' || path === '/api/sub.yaml') {
        if (!uuid) return new Response('UUID not configured', { status: 500 });
        if (wantBase64) return base64Response(btoa(vlessLink(uuid, host, '/api/vless', 'Vercel-Tokyo') + '\n') + '\n');
        return yamlResponse(clashYaml([{ name: 'Vercel-Tokyo', host, wsPath: '/api/vless', uuid }]));
      }
      if (path === '/') return homePage();
      if (path === '/api/vless') return relayWs(request, REGIONS.tokyo.upstream);
      return new Response('Not Found', { status: 404 });
    }

    // Shared domain: path-based routing.
    if (host === 'nodes.allone.qzz.io') {
      if (path === '/') return homePage();
      const seg = path.split('/')[1];

      // URnetwork Clash subscription (unguessable path; YAML in env binding).
      if (path === '/ur-0af9408eb434afc6/clash.yaml') {
        if (!env.UR_CLASH_YAML) return new Response('Not configured', { status: 500 });
        return yamlResponse(env.UR_CLASH_YAML);
      }

      // Combined subscription. Legacy /api/sub (no token) stays compatible
      // for now; /api/sub/<SUB_TOKEN> (or ?token=) is the hardened entry:
      // 4 strategy groups + native jiedian aggregation + ?cfip= override.
      // A wrong token gets a disguised 404.
      const subToken = (env.SUB_TOKEN || '').trim();
      const tokenInPath = path.startsWith('/api/sub/') ? path.slice('/api/sub/'.length).replace(/\.yaml$/, '') : null;
      const tokenGiven = tokenInPath || url.searchParams.get('token');
      const isCombined = path === '/api/sub' || path === '/api/sub.yaml' || tokenInPath !== null;
      if (isCombined) {
        if (tokenGiven !== null && tokenGiven !== undefined && tokenGiven !== '') {
          if (!subToken || tokenGiven !== subToken) return new Response('Not Found', { status: 404 });
        }
        const authed = !!subToken && tokenGiven === subToken;
        if (!uuid) return new Response('UUID not configured', { status: 500 });
        const nodes = [];
        for (const [key, r] of Object.entries(REGIONS)) {
          nodes.push({ name: r.name, host, wsPath: '/' + key + '/api/vless', uuid, cfFronted: true });
        }
        if (jiedianUuid) nodes.push({ name: 'Jiedian', host, wsPath: '/jiedian/?ed=2560', uuid: jiedianUuid, cfFronted: true });
        if (miamiUuid && miamiAlive()) nodes.push({ name: 'Nodaroo-Miami', host, wsPath: '/miami', uuid: miamiUuid, cfFronted: true });
        // VPN Gate OpenVPN nodes are OPT-IN (?vpngate=1): their
        // AES-128-CBC cipher makes mihomo <= 1.19.25 reject the entire
        // profile on import, which broke the user's whole subscription
        // on 2026-12-13. Default combined sub stays old-core safe;
        // new-core users add ?vpngate=1 or use /vpngate/api/sub/<token>.
        const wantChain = authed && !wantBase64 && url.searchParams.get('vpngate') === 'chain';
        const wantVpnGate = authed && !wantBase64 && (url.searchParams.get('vpngate') === '1' || wantChain);
        if (authed && !wantBase64) {
          // Jiedian aggregation + JP home nodes in PARALLEL (they used
          // to serialize). JP gets an 8s deadline on cold colos: base
          // nodes still import, JP lands in cache for the next refresh.
          const [extra, jp] = await Promise.all([
            jiedianUuid ? fetchJiedianNodes(jiedianUuid, ctx, env) : Promise.resolve([]),
            wantVpnGate ? fetchVpnGateNodes(ctx, { deadlineMs: 5000 }, env) : Promise.resolve([]),
          ]);
          const seen = new Set(nodes.map(n => n.name));
          for (const n of extra) if (!seen.has(n.name)) { nodes.push(n); seen.add(n.name); }
          (wantChain ? chainifyJp(jp) : jp).forEach(n => nodes.push(n));
          // Prewarm this colo's JP cache on ordinary imports so a
          // following ?vpngate=1 import is instant (no-op when fresh).
          if (!wantVpnGate) background(ctx, fetchVpnGateNodes(ctx, null, env));
        }
        if (wantBase64) {
          const links = nodes.filter(n => n.uuid).map(n => vlessLink(n.uuid, n.server || host, n.wsPath, n.name)).join('\n');
          return base64Response(btoa(links + '\n') + '\n');
        }
        return yamlResponse(clashYaml(nodes, {
          groups: authed,
          chain: wantChain,
          cfip: url.searchParams.get('cfip') || '',
        }));
      }

      // VPN Gate Japan residential subscription (token required).
      if (path.startsWith('/vpngate/api/sub')) {
        const subToken = (env.SUB_TOKEN || '').trim();
        const given = path.slice('/vpngate/api/sub'.length).replace(/^\//, '').replace(/\.yaml$/, '')
          || url.searchParams.get('token');
        if (!subToken || given !== subToken) return new Response('Not Found', { status: 404 });
        const jp = await fetchVpnGateNodes(ctx, null, env);
        if (!jp.length) return new Response('No JP nodes right now', { status: 503 });
        return yamlResponse(clashYaml(jp, { groups: true }));
      }

      // Jiedian subscription (checked before the WS branch).
      if (path === '/jiedian/api/sub' || path === '/jiedian/api/sub.yaml') {
        if (!jiedianUuid) return new Response('UUID not configured', { status: 500 });
        const node = { name: 'Jiedian', host, wsPath: '/jiedian/?ed=2560', uuid: jiedianUuid };
        if (wantBase64) return base64Response(btoa(vlessLink(jiedianUuid, host, node.wsPath, 'Jiedian') + '\n') + '\n');
        return yamlResponse(clashYaml([node]));
      }

      // Miami subscription (checked before the WS branch).
      if (path === '/miami/api/sub' || path === '/miami/api/sub.yaml') {
        if (!miamiAlive()) return new Response('Not Found', { status: 404 });
        if (!miamiUuid) return new Response('UUID not configured', { status: 500 });
        const node = { name: 'Nodaroo-Miami', host, wsPath: '/miami', uuid: miamiUuid };
        if (wantBase64) return base64Response(btoa(vlessLink(miamiUuid, host, node.wsPath, 'Nodaroo-Miami') + '\n') + '\n');
        return yamlResponse(clashYaml([node]));
      }

      // Per-region subscription.
      if (seg && REGIONS[seg] && (path === '/' + seg + '/api/sub' || path === '/' + seg + '/api/sub.yaml')) {
        if (!uuid) return new Response('UUID not configured', { status: 500 });
        const r = REGIONS[seg];
        const node = { name: r.name, host, wsPath: '/' + seg + '/api/vless', uuid };
        if (wantBase64) return base64Response(btoa(vlessLink(uuid, host, node.wsPath, r.name) + '\n') + '\n');
        return yamlResponse(clashYaml([node]));
      }

      // Per-region WS.
      if (seg && REGIONS[seg] && path === '/' + seg + '/api/vless') {
        return relayWs(request, REGIONS[seg].upstream);
      }

      // Jiedian WS.
      if (path === '/jiedian/' || path === '/jiedian') {
        return relayWs(request, JIEDIAN_UPSTREAM);
      }

      // Miami WS (Nodaroo container, plain WS origin).
      if (path === '/miami') {
        return relayWs(request, MIAMI_UPSTREAM);
      }

      // Telegram push relay: the laptop cannot reach api.telegram.org
      // directly (blocked in mainland China) and the user does not want
      // to keep his Clash proxy on all day. The laptop POSTs the exact
      // multipart body it would send to sendMediaGroup here; the Worker
      // checks X-Push-Key, injects the bot token server-side, and
      // forwards the raw body to Telegram. Env: TG_BOT_TOKEN, TG_PUSH_KEY.
      if (path === '/tg-push' && request.method === 'POST') {
        const tgToken = (env.TG_BOT_TOKEN || '').trim();
        const pushKey = (env.TG_PUSH_KEY || '').trim();
        if (!tgToken || !pushKey) return new Response('TG relay not configured', { status: 500 });
        if (request.headers.get('X-Push-Key') !== pushKey) {
          return new Response('Forbidden', { status: 403 });
        }
        const ct = request.headers.get('Content-Type') || '';
        const body = await request.arrayBuffer();
        const res = await fetch('https://api.telegram.org/bot' + tgToken + '/sendMediaGroup', {
          method: 'POST',
          headers: { 'Content-Type': ct },
          body,
        }).catch(() => null);
        if (!res) return new Response('Bad Gateway', { status: 502 });
        const text = await res.text();
        return new Response(text, { status: res.status, headers: { 'Content-Type': 'application/json' } });
      }

      // Telegram delete relay (2026-12-09): remove a pushed message by id,
      // same push-key auth as /tg-push. Body JSON: {chat_id, message_id}.
      if (path === '/tg-delete' && request.method === 'POST') {
        const tgToken = (env.TG_BOT_TOKEN || '').trim();
        const pushKey = (env.TG_PUSH_KEY || '').trim();
        if (!tgToken || !pushKey) return new Response('TG relay not configured', { status: 500 });
        if (request.headers.get('X-Push-Key') !== pushKey) {
          return new Response('Forbidden', { status: 403 });
        }
        let payload;
        try { payload = await request.json(); } catch { return new Response('Bad JSON', { status: 400 }); }
        const res = await fetch('https://api.telegram.org/bot' + tgToken + '/deleteMessage', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: payload.chat_id, message_id: payload.message_id }),
        }).catch(() => null);
        if (!res) return new Response('Bad Gateway', { status: 502 });
        const text = await res.text();
        return new Response(text, { status: res.status, headers: { 'Content-Type': 'application/json' } });
      }

      return new Response('Not Found', { status: 404 });
    }

    return new Response('Not Found', { status: 404 });
  },

  // Keep-warm: every 5 minutes, lightly hit each origin so the next real
  // connection does not pay a cold start (and so a dead origin shows up
  // in logs). A plain GET returns 426/404 immediately and costs one
  // fetch per origin per tick.
  async scheduled(event, env, ctx) {
    const urls = [...Object.values(REGIONS).map(r => r.upstream)];
    if (miamiAlive()) urls.push(MIAMI_UPSTREAM);
    const jobs = urls.map(u => fetch(u, { method: 'GET' }).catch(() => null));
    // Prewarm subscription snapshots so imports never pay cold cost
    // (SWR refresh only actually rebuilds when stale/missing).
    jobs.push(fetchVpnGateNodes(ctx, null, env).catch(() => null));
    const jiedianUuid = (env.JIEDIAN_UUID || '').trim().toLowerCase();
    if (jiedianUuid) jobs.push(fetchJiedianNodes(jiedianUuid, ctx, env).catch(() => null));
    ctx.waitUntil(Promise.all(jobs));
  },
};
