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

const REGIONS = {
  tokyo: { upstream: 'https://vercel-vless-tokyo-ruby.vercel.app/api/vless', name: 'Vercel-Tokyo' },
  sg: { upstream: 'https://vercel-vless-singapore.vercel.app/api/vless', name: 'Vercel-Singapore' },
  us: { upstream: 'https://vercel-vless-usa.vercel.app/api/vless', name: 'Vercel-USA' },
  de: { upstream: 'https://vercel-vless-frankfurt.vercel.app/api/vless', name: 'Vercel-Germany' },
};
const JIEDIAN_UPSTREAM = 'https://jiedian25-11-25.2821735914w.workers.dev/?ed=2560';
const MIAMI_UPSTREAM = 'http://us5.nodaroo.fun:25908/vless';

function vlessLink(uuid, host, wsPath, name) {
  return 'vless://' + uuid + '@' + host + ':443'
    + '?encryption=none&security=tls&sni=' + host
    + '&type=ws&host=' + host + '&path=' + encodeURIComponent(wsPath) + '#' + encodeURIComponent(name);
}

function clashYaml(nodes) {
  const lines = ['port: 7890', 'socks-port: 7891', 'allow-lan: false', 'mode: rule', 'log-level: info', 'proxies:'];
  for (const n of nodes) {
    lines.push('  - name: "' + n.name + '"');
    lines.push('    type: vless');
    lines.push('    server: ' + n.host);
    lines.push('    port: 443');
    lines.push('    uuid: ' + n.uuid);
    lines.push('    tls: true');
    lines.push('    servername: ' + n.host);
    lines.push('    network: ws');
    lines.push('    ws-opts:');
    lines.push('      path: ' + n.wsPath);
    lines.push('      headers:');
    lines.push('        Host: ' + n.host);
  }
  lines.push('proxy-groups:');
  lines.push('  - name: "PROXY"');
  lines.push('    type: select');
  lines.push('    proxies:');
  for (const n of nodes) lines.push('      - "' + n.name + '"');
  lines.push('rules:');
  lines.push('  - MATCH,PROXY');
  lines.push('');
  return lines.join('\n');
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

function yamlResponse(text) {
  return new Response(text, { headers: { 'Content-Type': 'text/yaml; charset=utf-8', 'Cache-Control': 'no-store' } });
}
function base64Response(text) {
  return new Response(text, { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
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

      // Combined subscription: all Vercel regions + jiedian + Miami.
      if (path === '/api/sub' || path === '/api/sub.yaml') {
        if (!uuid) return new Response('UUID not configured', { status: 500 });
        const nodes = [];
        for (const [key, r] of Object.entries(REGIONS)) {
          nodes.push({ name: r.name, host, wsPath: '/' + key + '/api/vless', uuid });
        }
        if (jiedianUuid) nodes.push({ name: 'Jiedian', host, wsPath: '/jiedian/?ed=2560', uuid: jiedianUuid });
        if (miamiUuid) nodes.push({ name: 'Nodaroo-Miami', host, wsPath: '/miami', uuid: miamiUuid });
        if (wantBase64) {
          const links = nodes.map(n => vlessLink(n.uuid, host, n.wsPath, n.name)).join('\n');
          return base64Response(btoa(links + '\n') + '\n');
        }
        return yamlResponse(clashYaml(nodes));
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
    const urls = [...Object.values(REGIONS).map(r => r.upstream), MIAMI_UPSTREAM];
    ctx.waitUntil(Promise.all(urls.map(u => fetch(u, { method: 'GET' }).catch(() => null))));
  },
};
