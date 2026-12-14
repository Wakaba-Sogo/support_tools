// 京王のデータを中継してキャッシュするCloudflare Worker。
// 生徒が何人アクセスしても、京王側への取得は「20秒に1回(位置)」「30分に1回(時刻表)」で済みます。

const UPSTREAM = "https://i.opentidkeio.jp";
const ALLOWED_ORIGINS = [
  "https://wakaba-sogo.github.io", // ← GitHub PagesのURLに書き換える
  "http://localhost:8000",              // ← ローカル確認用
];
const TTL = { traffic: 20, config: 3600, dia: 1800, unkou: 60, crowd: 15, weather: 600 }; // 秒
// 混雑度の表示条件と投稿の制限。投稿が少ないうちは、MIN_POSTS を1にすると表示されやすくなる。
// 基本データの採用条件: 同じ(平日/土休日, 列車, 駅)に、minPosts 件以上の投稿が、minDays 日以上にまたがってあること。
const BASE = { minPosts: 1, minDays: 1, keepDays: 180 }; // 初期状態 minPosts: 5, minDays: 2
const CROWD = { windowMin: 30, minPosts: 2, maxTrains: 30, sameSpotSec: 600, perDevicePerHour: 20, perIpPerHour: 200 };
const UA = "tsugaku-navi/0.1 (cached proxy)";

class HttpError extends Error {
  constructor(status) { super(`upstream ${status}`); this.status = status; }
}

export default {
  // 定期実行(Cloudflareの「Cron Triggers」に登録したとき)。基本データを作り直す。
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      await cleanupOld(env, true).catch(() => {});
      await rebuildBase(env);
    })());
  },

  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin");
    if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ error: "forbidden" }, 403);
    const cors = {
      "Access-Control-Allow-Origin": origin || ALLOWED_ORIGINS[0],
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Vary": "Origin",
    };
    if (request.method === "OPTIONS") return new Response(null, { headers: cors });
    const { pathname } = new URL(request.url);
    if (request.method === "POST" && pathname === "/api/crowd") return postCrowd(request, env, cors);
    if (request.method === "POST" && pathname === "/api/cross") return postCross(request, env, cors);
    if (request.method === "POST" && pathname.startsWith("/api/survey")) return manageSurvey(request, env, cors, pathname);
    if (request.method === "POST" && pathname.startsWith("/api/crowd/")) return manageCrowd(request, env, cors, pathname);
    if (request.method === "POST" && pathname.startsWith("/api/schedule/")) return manageSchedule(request, env, cors, pathname);
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405, cors);
    let ttl, text;
    try {
      if (pathname === "/api/traffic") {
        ttl = TTL.traffic;
        text = await cached(ctx, "traffic", ttl, () => get(`/data/traffic_info.json?ts=${Date.now()}`));
      } else if (pathname === "/api/config") {
        ttl = TTL.config;
        text = await cached(ctx, "config", ttl, loadConfig);
      } else if (pathname === "/api/weather") {
        ttl = TTL.weather;
        text = await cached(ctx, "weather", ttl, loadWeather);
      } else if (pathname === "/api/schedule") {
        ttl = 60;
        text = await cached(ctx, "schedule", ttl, () => loadScheduleDays(env));
      } else if (pathname === "/api/crowd") {
        const ids = [...new Set((new URL(request.url).searchParams.get("trains") || "").split(",").filter(Boolean))].sort();
        if (ids.length === 0 || ids.length > CROWD.maxTrains || !ids.every((id) => /^[0-9A-Za-z]{1,8}$/.test(id))) {
          return json({ error: "bad_request" }, 400, cors);
        }
        ttl = TTL.crowd;
        const dt = dayTypeOf(Math.floor(Date.now() / 1000), await getHolidays()).daytype;
        text = await cached(ctx, `crowd-${dt}-${ids.join("_")}`, ttl, () => loadCrowd(env, ids, dt));
      } else if (pathname === "/api/cross") {
        ttl = 30;
        text = await cached(ctx, "cross", ttl, () => loadCross(env));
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

async function get(path) { return getUrl(UPSTREAM + path); }
async function getUrl(url) {
  const res = await fetch(url, { headers: { "User-Agent": UA } });
  if (!res.ok) throw new HttpError(res.status);
  return res.text();
}

// 若葉台あたりの現在の天気(Open-Meteo、10分キャッシュ)。雨・雪かどうかだけを返す。
// 天気コード: 51〜67・80〜82・95〜99 は雨、71〜77・85・86 は雪。降水量が 0.1mm 以上でも雨とみなす。
async function loadWeather() {
  const url = "https://api.open-meteo.com/v1/forecast?latitude=35.6197&longitude=139.4963&current=precipitation,weather_code&timezone=Asia%2FTokyo";
  const c = JSON.parse(await getUrl(url)).current || {};
  const code = Number(c.weather_code), precip = Number(c.precipitation) || 0;
  const snow = (code >= 71 && code <= 77) || code === 85 || code === 86;
  const rain = !snow && (precip >= 0.1 || (code >= 51 && code <= 67) || (code >= 80 && code <= 82) || (code >= 95 && code <= 99));
  return JSON.stringify({ rain, snow, precip, code: Number.isNaN(code) ? null : code, at: c.time || null });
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

// 運行情報。unkou_pub2.csv の路線ごとの状況コード(senku_1=京王線、senku_2=井の頭線)だけを使う。
// 区切りが空白でもカンマでもタブでも読める。うまく読めないときは、/api/unkou の raw を見て形を確認する。
async function loadUnkou() {
  const pub2 = await get(`/unkouinf/unkou_pub2.csv?_=${Date.now()}`);
  const senku = {};
  for (const l of pub2.replace(/^\uFEFF/, "").split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) {
    const m = /^senku_(\d+)[\s,]+(jyokyo_\d+)/.exec(l);
    if (m) senku[m[1]] = m[2];
  }
  return JSON.stringify({ keio: senku["1"] || null, inokashira: senku["2"] || null, raw: { pub2 } });
}

// 混雑度: 直近 windowMin 分の投稿を、列車ごと・駅ごとに中央値でまとめる。
// 投稿が minPosts 件に満たないものは ok:false で返す(画面ではデータなし扱い)。
async function loadCrowd(env, trains, daytype) {
  const since = Math.floor(Date.now() / 1000) - CROWD.windowMin * 60;
  const marks = trains.map(() => "?").join(",");
  const { results } = await env.DB.prepare(`SELECT train, st, level FROM posts WHERE created > ? AND train IN (${marks})`)
    .bind(since, ...trains).all();
  const acc = {};
  for (const r of results) ((acc[r.train] ||= {})[r.st] ||= []).push(r.level);
  const out = {};
  for (const [tr, byStation] of Object.entries(acc)) {
    out[tr] = {};
    for (const [st, lv] of Object.entries(byStation)) {
      lv.sort((a, b) => a - b);
      const n = lv.length;
      const m = n % 2 ? lv[(n - 1) / 2] : Math.round((lv[n / 2 - 1] + lv[n / 2]) / 2);
      out[tr][st] = { m, n, ok: n >= CROWD.minPosts };
    }
  }
  // 基本データ(過去の投稿から作った目安)。今日の種別(平日/土休日)のものを、各駅の b として添える。
  // base テーブルをまだ作っていない場合は、目安なしで返す。
  try {
    const { results: bases } = await env.DB.prepare(`SELECT train, st, level, n FROM base WHERE daytype = ? AND train IN (${marks})`)
      .bind(daytype, ...trains).all();
    for (const b of bases) {
      const e = ((out[b.train] ||= {})[b.st] ||= { m: 0, n: 0, ok: false });
      e.b = { m: b.level, n: b.n };
    }
  } catch { /* 目安なし */ }
  return JSON.stringify(out);
}

// 投稿者本人かどうかを調べるための、端末番号のハッシュ(元の端末番号には戻せない)
const ownerOf = (device) => shortHash(`o:${device}`);

async function shortHash(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].slice(0, 8).map((x) => x.toString(16).padStart(2, "0")).join("");
}

// 混雑度の投稿。ログインなし。同じ端末が同じ列車・同じ駅に10分以内に続けて投稿することと、投稿しすぎることを止める。
async function postCrowd(request, env, cors) {
  if (!env.DB) return json({ error: "not_configured" }, 503, cors);
  let b;
  try { b = await request.json(); } catch { return json({ error: "bad_request" }, 400, cors); }
  const train = String(b.train || ""), st = String(b.st || ""), device = String(b.device || ""), level = Number(b.level);
  if (!/^[0-9A-Za-z]{1,8}$/.test(train) || !/^\d{1,3}$/.test(st) || !/^[0-9a-fA-F-]{16,64}$/.test(device)
      || !Number.isInteger(level) || level < 1 || level > 5) {
    return json({ error: "bad_request" }, 400, cors);
  }
  const now = Math.floor(Date.now() / 1000);
  const ipKey = `i:${await shortHash(request.headers.get("CF-Connecting-IP") || "")}`;
  const spotKey = `s:${device}:${train}:${st}`, devKey = `d:${device}`;
  const count = async (k, sec) => (await env.DB.prepare("SELECT COUNT(*) AS c FROM rate WHERE k = ? AND ts > ?").bind(k, now - sec).first()).c;
  if (await count(spotKey, CROWD.sameSpotSec) >= 1) return json({ error: "too_soon" }, 429, cors);
  if (await count(devKey, 3600) >= CROWD.perDevicePerHour || await count(ipKey, 3600) >= CROWD.perIpPerHour) {
    return json({ error: "too_many" }, 429, cors);
  }
  const addRate = (k) => env.DB.prepare("INSERT INTO rate (k, ts) VALUES (?, ?)").bind(k, now);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO posts (train, st, level, created, owner) VALUES (?, ?, ?, ?, ?)").bind(train, st, level, now, await ownerOf(device)),
    addRate(spotKey), addRate(devKey), addRate(ipKey),
    env.DB.prepare("DELETE FROM rate WHERE ts < ?").bind(now - 3600),
  ]);
  return json({ ok: true }, 200, cors);
}

// 交差点の様子の投稿(登校の道の信号がある交差点)。ログインなし。個人を特定する情報は入れない。
// 同じ端末は2分に1回、1時間に30回まで。
async function postCross(request, env, cors) {
  if (!env.DB) return json({ error: "not_configured" }, 503, cors);
  let b;
  try { b = await request.json(); } catch { return json({ error: "bad_request" }, 400, cors); }
  const device = String(b.device || ""), level = Number(b.level);
  if (!/^[0-9a-fA-F-]{16,64}$/.test(device) || !Number.isInteger(level) || level < 1 || level > 5) return json({ error: "bad_request" }, 400, cors);
  const now = Math.floor(Date.now() / 1000);
  const ipKey = `ci:${await shortHash(request.headers.get("CF-Connecting-IP") || "")}`, devKey = `cd:${device}`, soonKey = `cs:${device}`;
  const count = async (k, sec) => (await env.DB.prepare("SELECT COUNT(*) AS c FROM rate WHERE k = ? AND ts > ?").bind(k, now - sec).first()).c;
  if (await count(soonKey, 120) >= 1) return json({ error: "too_soon" }, 429, cors);
  if (await count(devKey, 3600) >= 30 || await count(ipKey, 3600) >= 200) return json({ error: "too_many" }, 429, cors);
  const addRate = (k) => env.DB.prepare("INSERT INTO rate (k, ts) VALUES (?, ?)").bind(k, now);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO cross_posts (level, created, owner) VALUES (?, ?, ?)").bind(level, now, await ownerOf(device)),
    addRate(soonKey), addRate(devKey), addRate(ipKey),
    env.DB.prepare("DELETE FROM rate WHERE ts < ?").bind(now - 3600),
  ]);
  return json({ ok: true }, 200, cors);
}
// 直近30分の投稿(新しい順に最大40件)。[投稿時刻(UNIX秒), 段階(1〜5)] の並び
async function loadCross(env) {
  if (!env.DB) return "[]";
  const now = Math.floor(Date.now() / 1000);
  const { results } = await env.DB.prepare("SELECT created, level FROM cross_posts WHERE created > ? ORDER BY created DESC LIMIT 40").bind(now - 1800).all();
  return JSON.stringify(results.map((r) => [r.created, r.level]));
}

// 祝日の一覧(holidays-jp)。Worker の中で6時間ほど使い回す。取れなければ土日だけを休日にする。
let holidayCache = { at: 0, set: new Set() };
async function getHolidays() {
  if (Date.now() - holidayCache.at < 6 * 3600e3) return holidayCache.set;
  try {
    const r = await fetch("https://holidays-jp.github.io/api/v1/date.json");
    if (r.ok) holidayCache = { at: Date.now(), set: new Set(Object.keys(await r.json())) };
    else holidayCache.at = Date.now() - 6 * 3600e3 + 10 * 60e3; // 失敗したら10分後にもう一度試す
  } catch { holidayCache.at = Date.now() - 6 * 3600e3 + 10 * 60e3; }
  return holidayCache.set;
}
// ある時刻(UNIX秒)が、平日ダイヤか土休日ダイヤか。日本時間で数え、0〜3時は前日の運行として扱う。
function dayTypeOf(sec, holidays) {
  let t = new Date((sec + 9 * 3600) * 1000);
  if (t.getUTCHours() < 3) t = new Date(t.getTime() - 86400e3);
  const ymd = t.toISOString().slice(0, 10), wd = t.getUTCDay();
  return { ymd, daytype: wd === 0 || wd === 6 || holidays.has(ymd) ? "holiday" : "weekday" };
}

// 基本データを作り直す。過去 keepDays 日の投稿を「平日/土休日 × 列車 × 駅」でまとめ、条件を満たすものの中央値を base に入れる。
// 日付は日本時間で数え、0〜3時の投稿は前日の運行として扱う。祝日は holidays-jp から取り、取れなければ土日だけを休日にする。
async function rebuildBase(env) {
  const now = Math.floor(Date.now() / 1000);
  const { results } = await env.DB.prepare("SELECT train, st, level, created FROM posts WHERE created > ?")
    .bind(now - BASE.keepDays * 86400).all();
  const holidays = await getHolidays();

  const groups = new Map();
  for (const p of results) {
    const { daytype, ymd } = dayTypeOf(p.created, holidays);
    const key = `${daytype}|${p.train}|${p.st}`;
    const g = groups.get(key) || { daytype, train: p.train, st: p.st, levels: [], days: new Set() };
    g.levels.push(p.level);
    g.days.add(ymd);
    groups.set(key, g);
  }

  const rows = [];
  for (const g of groups.values()) {
    if (g.levels.length < BASE.minPosts || g.days.size < BASE.minDays) continue;
    g.levels.sort((a, b) => a - b);
    const n = g.levels.length;
    const level = n % 2 ? g.levels[(n - 1) / 2] : Math.round((g.levels[n / 2 - 1] + g.levels[n / 2]) / 2);
    rows.push({ ...g, level, n, days: g.days.size });
  }
  // 古い基本データを消して、新しいものを入れる(1回の処理にまとめるので、途中の状態は見えない)
  await env.DB.batch([
    env.DB.prepare("DELETE FROM base"),
    ...rows.map((r) => env.DB.prepare("INSERT INTO base (daytype, train, st, level, n, days, updated) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(r.daytype, r.train, r.st, r.level, r.n, r.days, now)),
  ]);
  return { posts: results.length, groups: groups.size, adopted: rows.length, sample: rows.slice(0, 10).map(({ daytype, train, st, level, n, days }) => ({ daytype, train, st, level, n, days })) };
}

// 特別日程。誰でも読める(GET /api/schedule)。登録・削除は管理者だけ(POST /api/schedule/save, /api/schedule/delete)。
const ymdJst = (sec) => new Date((sec + 9 * 3600) * 1000).toISOString().slice(0, 10);
const TIME_RE = /^([01]?\d|2[0-3]):[0-5]\d$/;

// 古いデータの掃除。特別日程は、日付から SPECIAL_KEEP_DAYS 日過ぎたもの、投稿制限用の記録は1時間より古いものを消す。
// 定期実行(all=true)のときは、基本データの集計に使わなくなった投稿(BASE.keepDays 日より前)も消す。
const SPECIAL_KEEP_DAYS = 7;
async function cleanupOld(env, all = false) {
  const now = Math.floor(Date.now() / 1000);
  const stmts = [
    env.DB.prepare("DELETE FROM special_days WHERE date < ?").bind(ymdJst(now - SPECIAL_KEEP_DAYS * 86400)),
    env.DB.prepare("DELETE FROM rate WHERE ts < ?").bind(now - 3600),
  ];
  if (all) {
    stmts.push(env.DB.prepare("DELETE FROM posts WHERE created < ?").bind(now - BASE.keepDays * 86400));
    stmts.push(env.DB.prepare("DELETE FROM survey WHERE created < ?").bind(now - 365 * 86400)); // アンケートは1年で消す
    stmts.push(env.DB.prepare("DELETE FROM cross_posts WHERE created < ?").bind(now - BASE.keepDays * 86400));
  }
  await env.DB.batch(stmts);
}

async function loadScheduleDays(env) {
  // 特別日程を読むついでに、古いものを消す(結果は60秒キャッシュされるので、頻繁には走らない)。失敗しても読み込みは続ける。
  await cleanupOld(env).catch(() => {});
  try {
    const from = ymdJst(Math.floor(Date.now() / 1000) - 86400);
    const { results } = await env.DB.prepare("SELECT date, name, patterns FROM special_days WHERE date >= ? ORDER BY date LIMIT 60").bind(from).all();
    // patterns 列には、{"p":[選択肢...],"note":"説明"} を入れる。説明を足す前の形(選択肢の配列だけ)も読める。
    const parse = (t) => { const v = JSON.parse(t); return Array.isArray(v) ? { patterns: v, note: "" } : { patterns: v.p || [], note: v.note || "" }; };
    return JSON.stringify({ days: results.map((r) => ({ date: r.date, name: r.name, ...parse(r.patterns) })) });
  } catch { return JSON.stringify({ days: [] }); } // 表をまだ作っていないときは、特別日程なし
}

async function manageSchedule(request, env, cors, pathname) {
  if (!env.DB) return json({ error: "not_configured" }, 503, cors);
  let b;
  try { b = await request.json(); } catch { return json({ error: "bad_request" }, 400, cors); }
  const now = Math.floor(Date.now() / 1000);
  // 管理者の確認(間違いが続く接続元は1時間止める。投稿の管理と同じ数え方)
  const failKey = `f:${await shortHash(request.headers.get("CF-Connecting-IP") || "")}`;
  const fails = (await env.DB.prepare("SELECT COUNT(*) AS c FROM rate WHERE k = ? AND ts > ?").bind(failKey, now - 3600).first()).c;
  if (fails >= 10) return json({ error: "too_many" }, 429, cors);
  const token = String(b.token || "");
  const admin = !!env.ADMIN_TOKEN && !!token && (await shortHash(token)) === (await shortHash(env.ADMIN_TOKEN));
  if (!admin) {
    await env.DB.prepare("INSERT INTO rate (k, ts) VALUES (?, ?)").bind(failKey, now).run();
    return json({ error: "forbidden" }, 403, cors);
  }
  // 日付は、1つ(date)でも複数(dates、最大62日)でもよい。存在しない日付(2月30日など)は、読み直すと別の日付になるので弾く。
  const dates = [...new Set((Array.isArray(b.dates) ? b.dates : [b.date]).map((d) => String(d || "")))];
  const validDate = (date) => {
    const d0 = new Date(`${date}T00:00:00Z`);
    return /^\d{4}-\d{2}-\d{2}$/.test(date) && !Number.isNaN(d0.getTime()) && d0.toISOString().slice(0, 10) === date;
  };
  if (dates.length === 0 || dates.length > 62 || !dates.every(validDate)) return json({ error: "bad_request" }, 400, cors);

  if (pathname === "/api/schedule/save") {
    const name = String(b.name || "").trim().slice(0, 30);
    const note = String(b.note || "").trim().slice(0, 300); // 概要・説明(任意)
    const raw = Array.isArray(b.patterns) ? b.patterns.slice(0, 8) : [];
    const patterns = raw
      .map((p) => ({ label: String((p && p.label) || "").trim().slice(0, 30), deadline: String((p && p.deadline) || "").trim() }))
      .filter((p) => p.label && (p.deadline === "" || TIME_RE.test(p.deadline))); // deadline が空 = 登校しない日
    if (!name || patterns.length === 0 || patterns.length !== raw.length) return json({ error: "bad_request" }, 400, cors);
    const json_ = JSON.stringify({ p: patterns, note });
    await env.DB.batch([
      ...dates.map((d) => env.DB.prepare("INSERT OR REPLACE INTO special_days (date, name, patterns, updated) VALUES (?, ?, ?, ?)").bind(d, name, json_, now)),
      env.DB.prepare("DELETE FROM special_days WHERE date < ?").bind(ymdJst(now - SPECIAL_KEEP_DAYS * 86400)), // 期限を過ぎたものは消す
    ]);
  } else if (pathname === "/api/schedule/delete") {
    await env.DB.batch(dates.map((d) => env.DB.prepare("DELETE FROM special_days WHERE date = ?").bind(d)));
  } else {
    return json({ error: "not_found" }, 404, cors);
  }
  try { await caches.default.delete(new Request("https://cache.invalid/schedule")); } catch { /* 消せなくても、60秒で入れ替わる */ }
  return json({ ok: true }, 200, cors);
}

// 投稿の一覧と削除。本人は自分の投稿(device で判断)、管理人は ADMIN_TOKEN を送れば全員の投稿を扱える。
//   POST /api/crowd/mine   {device}        自分の直近24時間の投稿
//   POST /api/crowd/all    {token}         管理人: 直近7日の全員の投稿(最大100件)
//   POST /api/crowd/delete {id, device|token}
// ADMIN_TOKEN は、Cloudflare の Worker の「変数とシークレット」に、シークレットとして登録する。未登録なら管理人機能は使えない。
async function manageCrowd(request, env, cors, pathname) {
  if (!env.DB) return json({ error: "not_configured" }, 503, cors);
  let b;
  try { b = await request.json(); } catch { return json({ error: "bad_request" }, 400, cors); }
  const now = Math.floor(Date.now() / 1000);
  const device = String(b.device || ""), token = String(b.token || "");
  let admin = false;
  if (token) {
    const failKey = `f:${await shortHash(request.headers.get("CF-Connecting-IP") || "")}`;
    const fails = (await env.DB.prepare("SELECT COUNT(*) AS c FROM rate WHERE k = ? AND ts > ?").bind(failKey, now - 3600).first()).c;
    if (fails >= 10) return json({ error: "too_many" }, 429, cors);
    admin = !!env.ADMIN_TOKEN && (await shortHash(token)) === (await shortHash(env.ADMIN_TOKEN));
    if (!admin) {
      await env.DB.prepare("INSERT INTO rate (k, ts) VALUES (?, ?)").bind(failKey, now).run();
      return json({ error: "forbidden" }, 403, cors);
    }
  }
  const owner = /^[0-9a-fA-F-]{16,64}$/.test(device) ? await ownerOf(device) : null;

  if (pathname === "/api/crowd/rebuild") {
    if (!admin) return json({ error: "forbidden" }, 403, cors);
    return json(await rebuildBase(env), 200, cors);
  }
  if (pathname === "/api/crowd/mine") {
    if (!owner) return json({ error: "bad_request" }, 400, cors);
    const { results } = await env.DB.prepare("SELECT id, train, st, level, created FROM posts WHERE owner = ? AND created > ? ORDER BY created DESC LIMIT 50")
      .bind(owner, now - 86400).all();
    return json({ posts: results }, 200, cors);
  }
  if (pathname === "/api/crowd/all") {
    if (!admin) return json({ error: "forbidden" }, 403, cors);
    const { results } = await env.DB.prepare("SELECT id, train, st, level, created FROM posts WHERE created > ? ORDER BY created DESC LIMIT 100")
      .bind(now - 7 * 86400).all();
    return json({ posts: results }, 200, cors);
  }
  if (pathname === "/api/crowd/delete") {
    const id = Number(b.id);
    if (!Number.isInteger(id)) return json({ error: "bad_request" }, 400, cors);
    if (!admin && !owner) return json({ error: "forbidden" }, 403, cors);
    const res = admin
      ? await env.DB.prepare("DELETE FROM posts WHERE id = ?").bind(id).run()
      : await env.DB.prepare("DELETE FROM posts WHERE id = ? AND owner = ?").bind(id, owner).run();
    return json({ deleted: res.meta.changes }, 200, cors);
  }
  return json({ error: "not_found" }, 404, cors);
}

// アンケート。
//   POST /api/survey          {device, date, result, followed, grade, reasons[], train, useful, comment}  回答(同じ日は上書き)
//   POST /api/survey/summary  {token}  管理人: 集計と、直近の自由記述
//   POST /api/survey/mine     {device}  自分の回答の一覧
//   POST /api/survey/list     {token}   管理人: 全員の回答の一覧
//   POST /api/survey/delete   {id, device|token}  回答の削除(本人は自分の分だけ、管理人はどれでも)
const SURVEY = {
  result: ["ok", "tight", "late"], followed: ["followed", "slower", "unseen"], grade: ["1", "2", "3", "other"],
  reasons: ["delay", "wrong", "slept", "walk", "full"],
};
async function manageSurvey(request, env, cors, pathname) {
  if (!env.DB) return json({ error: "not_configured" }, 503, cors);
  let b;
  try { b = await request.json(); } catch { return json({ error: "bad_request" }, 400, cors); }
  const now = Math.floor(Date.now() / 1000);

  // 管理人の確認(間違いが続くと、1時間止める)。確認に通れば null、通らなければ返す応答。
  const token = String(b.token || "");
  const checkAdmin = async () => {
    const failKey = `f:${await shortHash(request.headers.get("CF-Connecting-IP") || "")}`;
    const fails = (await env.DB.prepare("SELECT COUNT(*) AS c FROM rate WHERE k = ? AND ts > ?").bind(failKey, now - 3600).first()).c;
    if (fails >= 10) return json({ error: "too_many" }, 429, cors);
    if (!env.ADMIN_TOKEN || !token || (await shortHash(token)) !== (await shortHash(env.ADMIN_TOKEN))) {
      await env.DB.prepare("INSERT INTO rate (k, ts) VALUES (?, ?)").bind(failKey, now).run();
      return json({ error: "forbidden" }, 403, cors);
    }
    return null;
  };
  const device0 = String(b.device || "");
  const owner0 = /^[0-9a-fA-F-]{16,64}$/.test(device0) ? await ownerOf(device0) : null;

  if (pathname === "/api/survey/mine") { // 自分の回答(直近60日)
    if (!owner0) return json({ error: "bad_request" }, 400, cors);
    const { results } = await env.DB.prepare("SELECT rowid AS id, date, result, followed, grade, train, comment FROM survey WHERE owner = ? AND created > ? ORDER BY created DESC LIMIT 60")
      .bind(owner0, now - 60 * 86400).all();
    return json({ items: results }, 200, cors);
  }
  if (pathname === "/api/survey/list") { // 管理人: 全員の回答(新しい順に200件)
    const deny = await checkAdmin();
    if (deny) return deny;
    const { results } = await env.DB.prepare("SELECT rowid AS id, date, result, followed, grade, train, comment FROM survey ORDER BY created DESC LIMIT 200").all();
    return json({ items: results }, 200, cors);
  }
  if (pathname === "/api/survey/delete") { // 本人は自分の回答だけ、管理人はどれでも
    const id = Number(b.id);
    if (!Number.isInteger(id)) return json({ error: "bad_request" }, 400, cors);
    let res;
    if (token) {
      const deny = await checkAdmin();
      if (deny) return deny;
      res = await env.DB.prepare("DELETE FROM survey WHERE rowid = ?").bind(id).run();
    } else {
      if (!owner0) return json({ error: "forbidden" }, 403, cors);
      res = await env.DB.prepare("DELETE FROM survey WHERE rowid = ? AND owner = ?").bind(id, owner0).run();
    }
    return json({ deleted: res.meta.changes }, 200, cors);
  }
  if (pathname === "/api/survey/summary") {
    const deny = await checkAdmin();
    if (deny) return deny;
    const { results } = await env.DB.prepare("SELECT date, result, followed, grade, reasons, train, useful, comment FROM survey ORDER BY created DESC LIMIT 500").all();
    const tally = (key) => results.reduce((m, r) => ((m[r[key]] = (m[r[key]] || 0) + 1), m), {});
    const reasons = {};
    for (const r of results) for (const x of JSON.parse(r.reasons || "[]")) reasons[x] = (reasons[x] || 0) + 1;
    const useful = results.filter((r) => r.useful).map((r) => r.useful);
    return json({
      n: results.length, result: tally("result"), followed: tally("followed"), grade: tally("grade"), reasons,
      usefulAvg: useful.length ? Math.round((useful.reduce((a, c) => a + c, 0) / useful.length) * 10) / 10 : null,
      recent: results.filter((r) => r.comment || r.train).slice(0, 30).map((r) => ({ date: r.date, result: r.result, train: r.train, comment: r.comment })),
    }, 200, cors);
  }
  if (pathname !== "/api/survey") return json({ error: "not_found" }, 404, cors);

  const device = String(b.device || "");
  const date = String(b.date || "");
  const reasons = [...new Set(Array.isArray(b.reasons) ? b.reasons.map(String) : [])];
  const useful = b.useful == null || b.useful === "" ? null : Number(b.useful);
  const ok = /^[0-9a-fA-F-]{16,64}$/.test(device)
    && SURVEY.result.includes(b.result) && SURVEY.followed.includes(b.followed) && SURVEY.grade.includes(String(b.grade))
    && reasons.length <= 5 && reasons.every((x) => SURVEY.reasons.includes(x))
    && (useful === null || (Number.isInteger(useful) && useful >= 1 && useful <= 5))
    && /^\d{4}-\d{2}-\d{2}$/.test(date);
  if (!ok) return json({ error: "bad_request" }, 400, cors);
  // 日付は、端末の時計のずれを見込んで、今日の前後2日までを受け付ける。範囲外なら、今日の日付にする。
  const today = Date.parse(ymdJst(now) + "T00:00:00Z"), d = Date.parse(date + "T00:00:00Z");
  const useDate = Number.isNaN(d) || Math.abs(d - today) > 2 * 86400e3 ? ymdJst(now) : date;

  const ipKey = `v:${await shortHash(request.headers.get("CF-Connecting-IP") || "")}`;
  const count = (await env.DB.prepare("SELECT COUNT(*) AS c FROM rate WHERE k = ? AND ts > ?").bind(ipKey, now - 3600).first()).c;
  if (count >= 30) return json({ error: "too_many" }, 429, cors);
  await env.DB.batch([
    env.DB.prepare("INSERT OR REPLACE INTO survey (owner, date, result, followed, grade, reasons, train, useful, comment, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(await ownerOf(device), useDate, b.result, b.followed, String(b.grade), JSON.stringify(reasons),
        String(b.train || "").trim().slice(0, 60), useful, String(b.comment || "").trim().slice(0, 300), now),
    env.DB.prepare("INSERT INTO rate (k, ts) VALUES (?, ?)").bind(ipKey, now),
  ]);
  return json({ ok: true }, 200, cors);
}

function json(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...headers, "Content-Type": "application/json; charset=utf-8" },
  });
}
