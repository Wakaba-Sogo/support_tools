// 京王のデータを中継してキャッシュするCloudflare Worker。
// 生徒が何人アクセスしても、京王側への取得は「20秒に1回(位置)」「30分に1回(時刻表)」で済みます。

const UPSTREAM = "https://i.opentidkeio.jp";
const ALLOWED_ORIGINS = [
  "https://wakaba-sogo.github.io", // ← GitHub PagesのURLに書き換える
  "http://localhost:8000",              // ← ローカル確認用
];
const TTL = { traffic: 20, config: 3600, dia: 1800, unkou: 60 }; // 秒
const UA = "tsugaku-navi/0.1 (school project; cached proxy)";

class HttpError extends Error {
  constructor(status) { super(`upstream ${status}`); this.status = status; }
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin");
    if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ error: "forbidden" }, 403);
    const cors = {
      "Access-Control-Allow-Origin": origin || ALLOWED_ORIGINS[0],
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Vary": "Origin",
    };
    if (request.method === "OPTIONS") return new Response(null, { headers: cors });
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405, cors);

    const { pathname } = new URL(request.url);
    let ttl, text;
    try {
      if (pathname === "/api/traffic") {
        ttl = TTL.traffic;
        text = await cached(ctx, "traffic", ttl, () => get(`/data/traffic_info.json?ts=${Date.now()}`));
      } else if (pathname === "/api/config") {
        ttl = TTL.config;
        text = await cached(ctx, "config", ttl, loadConfig);
      } else if (pathname === "/api/unkou") {
        ttl = TTL.unkou;
        text = await cached(ctx, "unkou", ttl, loadUnkou);
      } else if (pathname === "/api/dias") {
        // 複数の列車の時刻表をまとめて返す(最大12本)。通信回数を減らすため。
        const ids = (new URL(request.url).searchParams.get("ids") || "").split(",").filter(Boolean);
        if (ids.length === 0 || ids.length > 12 || !ids.every((id) => /^[0-9A-Za-z]{1,8}$/.test(id))) {
          return json({ error: "bad_request" }, 400, cors);
        }
        const out = {};
        await Promise.all(ids.map(async (id) => {
          try {
            const t = await cached(ctx, `dia-${id}`, TTL.dia, () => get(`/dia/${id}.json?ts=${Date.now()}`));
            out[id] = JSON.parse(t).dy || null;
          } catch {
            out[id] = null; // 見つからない・取得できない列車は null
          }
        }));
        ttl = 60;
        text = JSON.stringify(out);
      } else {
        const m = pathname.match(/^\/api\/dia\/([0-9A-Za-z]{1,8})$/);
        if (!m) return json({ error: "not_found" }, 404, cors);
        ttl = TTL.dia;
        text = await cached(ctx, `dia-${m[1]}`, ttl, () => get(`/dia/${m[1]}.json?ts=${Date.now()}`));
      }
    } catch (e) {
      return json({ error: "upstream_failed" }, e instanceof HttpError && e.status === 404 ? 404 : 502, cors);
    }
    return new Response(text, {
      headers: { ...cors, "Content-Type": "application/json; charset=utf-8", "Cache-Control": `public, max-age=${ttl}` },
    });
  },
};

async function cached(ctx, key, ttl, produce) {
  const cache = caches.default;
  const cacheKey = new Request(`https://cache.invalid/${key}`);
  const hit = await cache.match(cacheKey);
  if (hit) return hit.text();
  const text = await produce();
  ctx.waitUntil(cache.put(cacheKey, new Response(text, { headers: { "Cache-Control": `max-age=${ttl}` } })));
  return text;
}

async function get(path) {
  const res = await fetch(UPSTREAM + path, { headers: { "User-Agent": UA } });
  if (!res.ok) throw new HttpError(res.status);
  return res.text();
}

// 駅・種別・行先の一覧は、system.jsonで現在のバージョンを調べてから取得する
async function loadConfig() {
  const sys = JSON.parse(await get(`/config/system.json?ver=${Date.now()}`));
  const ver = sys.system.find((x) => x.version).version;
  const [pos, ikisaki, syasyu] = await Promise.all(
    ["position", "ikisaki", "syasyu"].map((n) => get(`/config/${n}.json?ver=${ver}`).then(JSON.parse))
  );
  return JSON.stringify({ version: ver, pos: pos.pos, ikisaki: ikisaki.ikisaki, syasyu: syasyu.syasyu });
}

// 運行情報。unkou_pub.csv は案内文、unkou_pub2.csv は路線ごとの状況コード(senku_1=京王線、senku_2=井の頭線)。
// 区切りが空白でもカンマでもタブでも読めるようにしてある。うまく読めないときは、/api/unkou の raw を見て形を確認する。
async function loadUnkou() {
  const ts = Date.now();
  const [pub, pub2] = await Promise.all([
    get(`/unkouinf/unkou_pub.csv?_=${ts}`),
    get(`/unkouinf/unkou_pub2.csv?_=${ts + 1}`),
  ]);
  const lines = (t) => t.replace(/^﻿/, "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  // 案内文: 「unkou_type1 本文,本文」の形。同じ文が2つ並んでいるので、1つ目だけ使う。
  const messages = [];
  for (const l of lines(pub)) {
    const m = /^unkou_type\d+[\s,]*(.*)$/.exec(l);
    if (!m) continue;
    const msg = m[1].split(",")[0].trim();
    if (msg && !messages.includes(msg)) messages.push(msg);
  }

  // 状況コード: 「senku_1 jyokyo_1」の形
  const senku = {};
  for (const l of lines(pub2)) {
    const m = /^senku_(\d+)[\s,]+(jyokyo_\d+)/.exec(l);
    if (m) senku[m[1]] = m[2];
  }

  return JSON.stringify({ keio: senku["1"] || null, inokashira: senku["2"] || null, messages, raw: { pub, pub2 } });
}

function json(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...headers, "Content-Type": "application/json; charset=utf-8" },
  });
}
