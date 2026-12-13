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
  const lines = ['port: 7890', 'socks-port: 7891', 'allow-lan: false', 'mode: rule', 'log-level: info', 'proxies:'];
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
    grp('🇯🇵 日本家宽', 'url-test', jpHome, ['url: http://www.gstatic.com/generate_204', 'interval: 180', 'tolerance: 50', 'lazy: false']);
    grp('⚡ 自动优选', 'url-test', auto, ['url: http://www.gstatic.com/generate_204', 'interval: 300', 'tolerance: 50']);
    grp('🤖 AI专属', 'select', ai);
    grp('🛡️ 故障转移', 'fallback', fb, ['url: http://www.gstatic.com/generate_204', 'interval: 300']);
    grp('🗑️ 临期备用', 'select', temp);
    lines.push('  - name: "PROXY"');
    lines.push('    type: select');
    lines.push('    proxies:');
    [['🇯🇵 日本家宽', jpHome], ['⚡ 自动优选', auto], ['🤖 AI专属', ai],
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

// Fetch jiedian's own subscription natively (no third-party converter),
// 5s timeout, 30-min edge-cache snapshot fallback on upstream failure.
async function fetchJiedianNodes(jiedianUuid) {
  const cacheKey = new Request('https://cache.local/jiedian-sub-v1');
  const cache = caches.default;
  try {
    const res = await fetch('https://jiedian.allone.de5.net/' + jiedianUuid, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error('upstream ' + res.status);
    const text = await res.text();
    let decoded = text;
    try { decoded = atob(text.replace(/\s/g, '')); } catch { /* already plain */ }
    const nodes = decoded.split('\n').map(parseNodeLink).filter(Boolean);
    if (!nodes.length) throw new Error('no nodes parsed');
    const snap = new Response(JSON.stringify(nodes), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=1800' },
    });
    await cache.put(cacheKey, snap);
    return nodes;
  } catch {
    const hit = await cache.match(cacheKey);
    if (hit) { try { return await hit.json(); } catch { /* fall through */ } }
    return [];
  }
}

// ---- VPN Gate Japan residential nodes (self-written, 2026-12-13) ----
// Source: VPN Gate public relay list (volunteer-run, mostly home lines).
// Pipeline: JP only -> drop datacenter/hosting IPs (ip-api hosting flag +
// operator/ISP keyword blocklist) -> TCP liveness probe for tcp-proto
// nodes -> emit mihomo openvpn outbounds (core >= 1.19.25). Client-side
// url-test group re-checks every 180s and fails over automatically.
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
      sock.opened.then(() => true),
      new Promise(r => setTimeout(() => r(false), 4000)),
    ]);
    try { await sock.close(); } catch { /* ignore */ }
    return ok;
  } catch { return false; }
}

async function fetchVpnGateNodes() {
  const cacheKey = new Request('https://cache.local/vpngate-jp-v1');
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) { try { return await hit.json(); } catch { /* refetch */ } }
  try {
    const res = await fetch('https://www.vpngate.net/api/iphone/', {
      signal: AbortSignal.timeout(15000),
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
    // Datacenter classification via ip-api batch (hosting flag).
    let hosting = new Map();
    try {
      const r = await fetch('http://ip-api.com/batch?fields=status,query,hosting,isp,org,as', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(filtered.map(c => ({ query: c.ip }))),
        signal: AbortSignal.timeout(8000),
      });
      if (r.ok) for (const row of await r.json()) hosting.set(row.query, row);
    } catch { /* keyword filter already applied */ }
    const residential = filtered.filter(c => {
      const info = hosting.get(c.ip);
      if (!info) return true;
      if (info.hosting) return false;
      const hay = ((info.isp || '') + ' ' + (info.org || '') + ' ' + (info.as || '')).toLowerCase();
      return !DC_KEYWORDS.some(k => hay.includes(k));
    });
    // Liveness: TCP-proto nodes probed for real; UDP nodes kept after them
    // (client url-test is the final arbiter either way).
    const tcp = residential.filter(c => c.proto === 'tcp').slice(0, 20);
    const udp = residential.filter(c => c.proto !== 'tcp').slice(0, 10);
    const probed = await Promise.all(tcp.map(async c => ({ c, ok: await tcpAlive(c.server, c.port) })));
    const aliveTcp = probed.filter(p => p.ok).map(p => p.c);
    const chosen = [...aliveTcp, ...udp].slice(0, 12);
    if (!chosen.length) throw new Error('no alive JP nodes');
    const nodes = chosen.map((c, i) => {
      const name = '🇯🇵JP家宽-' + String(i + 1).padStart(2, '0')
        + ' ' + Math.round(c.speed / 1e6) + 'Mbps ' + c.proto.toUpperCase();
      const L = ['  - name: ' + JSON.stringify(name), '    type: openvpn',
        '    server: ' + c.server, '    port: ' + c.port, '    proto: ' + c.proto,
        '    username: vpn', '    password: vpn', '    udp: true', '    ping: 10'];
      const cipher = ovpnField(c.cfg, 'cipher');
      if (cipher) L.push('    cipher: ' + cipher.toUpperCase());
      const auth = ovpnField(c.cfg, 'auth');
      if (auth) L.push('    auth: ' + auth.toUpperCase());
      for (const [tag, key] of [['ca', 'ca'], ['cert', 'cert'], ['key', 'key']]) {
        const block = ovpnBlock(c.cfg, tag);
        if (block) {
          L.push('    ' + key + ': |');
          block.split('\n').forEach(x => L.push('      ' + x.trim()));
        }
      }
      return { name, rawLines: L };
    });
    await cache.put(cacheKey, new Response(JSON.stringify(nodes), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=1800' },
    }));
    return nodes;
  } catch {
    return [];
  }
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
  async fetch(request, env) {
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
        if (authed && jiedianUuid && !wantBase64) {
          const extra = await fetchJiedianNodes(jiedianUuid);
          const seen = new Set(nodes.map(n => n.name));
          for (const n of extra) if (!seen.has(n.name)) { nodes.push(n); seen.add(n.name); }
        }
        if (authed && !wantBase64 && url.searchParams.get('vpngate') !== '0') {
          const jp = await fetchVpnGateNodes();
          jp.forEach(n => nodes.push(n));
        }
        if (wantBase64) {
          const links = nodes.filter(n => n.uuid).map(n => vlessLink(n.uuid, n.server || host, n.wsPath, n.name)).join('\n');
          return base64Response(btoa(links + '\n') + '\n');
        }
        return yamlResponse(clashYaml(nodes, {
          groups: authed,
          cfip: url.searchParams.get('cfip') || '',
        }));
      }

      // VPN Gate Japan residential subscription (token required).
      if (path.startsWith('/vpngate/api/sub')) {
        const subToken = (env.SUB_TOKEN || '').trim();
        const given = path.slice('/vpngate/api/sub'.length).replace(/^\//, '').replace(/\.yaml$/, '')
          || url.searchParams.get('token');
        if (!subToken || given !== subToken) return new Response('Not Found', { status: 404 });
        const jp = await fetchVpnGateNodes();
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
    ctx.waitUntil(Promise.all(urls.map(u => fetch(u, { method: 'GET' }).catch(() => null))));
  },
};
