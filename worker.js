// Webパンチングマシーン ランキングAPI
// 静的アセットは ASSETS バインディング、/api/* のみこのWorkerが先行処理する。
// スコアはクライアント申告を使わず、計測メトリクスからサーバ側で再計算する。
// 採点式・較正係数は index.html の CFG と同一（2026-12-21再較正: 921点が簡単に出たため旧係数を0.55倍）。

const SCORE_RATE_COEF = 0.1155;
const SCORE_SPEED_COEF = 0.0484;
const RANKS = [[800, "S"], [650, "A"], [500, "B"], [350, "C"], [200, "D"], [0, "E"]];
const SESSION_TTL_MS = 120_000;
const SESSION_MIN_AGE_MS = 1_500;
const RATE_LIMIT_PER_HOUR = 10;
const ALLOWED_HOSTNAMES = new Set(["punch.mct-official.com", "localhost", "127.0.0.1"]);
// ニックネーム検閲（index.html 側と同一ロジックを維持すること）
const NG_WORDS = [
  // 攻撃・自傷
  "死ね", "しね", "殺す", "ころす", "殺害", "自殺", "首吊り", "くびつり",
  // 卑語・性的
  "うんこ", "ちんこ", "まんこ", "おちんちん", "セックス", "せっくす", "エロ", "えろ",
  "レイプ", "れいぷ", "強姦", "痴漢", "ちかん", "変態", "へんたい", "童貞", "どうてい",
  "sex", "fuck", "fck", "shit", "bitch", "penis", "vagina", "porn", "rape", "dick", "pussy", "whore", "slut",
  // 差別・侮蔑
  "きちがい", "気違い", "かたわ", "つんぼ", "めくら", "nigger", "nigga", "faggot", "retard",
  // 運営なりすまし（予約名）
  "運営", "公式", "管理人", "管理者", "スタッフ", "サポート", "モデレーター",
  "admin", "official", "moderator", "support", "staff", "mifron", "tatudrag0n", "tatudragon",
];
// 伏字回避対策の正規化: 全角半角・大小・カタカナ/ひらがな・小書き・長音・記号/空白・leet・連続重複を吸収して照合する
function normalizeForNg(name) {
  let t = name.normalize("NFKC").toLowerCase();
  t = t.replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60)); // カタカナ→ひらがな
  const small = { "ぁ": "あ", "ぃ": "い", "ぅ": "う", "ぇ": "え", "ぉ": "お", "っ": "つ", "ゃ": "や", "ゅ": "ゆ", "ょ": "よ", "ゎ": "わ" };
  t = t.replace(/[ぁぃぅぇぉっゃゅょゎ]/g, (c) => small[c]);
  t = t.replace(/[@4]/g, "a").replace(/0/g, "o").replace(/[1!|]/g, "i").replace(/3/g, "e")
       .replace(/5/g, "s").replace(/7/g, "t").replace(/\$/g, "s");
  t = t.replace(/ー/g, "").replace(/[^\p{L}\p{N}]/gu, ""); // 空白・記号・長音（ー）等を除去
  t = t.replace(/(.)\1+/g, "$1"); // 連続重複を1つに（fuuuck→fuck、しーね→しね）
  return t;
}
const NG_NORMALIZED = NG_WORDS.map(normalizeForNg);

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extraHeaders },
  });
}
function err(message, status = 400) {
  return json({ ok: false, error: message }, status);
}

const enc = new TextEncoder();
function b64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlDecode(str) {
  const s = str.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(s + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
async function hmacKey(secret) {
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
async function signToken(payload, secret) {
  const body = b64url(enc.encode(JSON.stringify(payload)));
  const key = await hmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(body));
  return `${body}.${b64url(new Uint8Array(sig))}`;
}
async function verifyToken(token, secret) {
  if (typeof token !== "string" || token.length > 512) return null;
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  try {
    const key = await hmacKey(secret);
    const ok = await crypto.subtle.verify("HMAC", key, b64urlDecode(sig), enc.encode(body));
    if (!ok) return null;
    return JSON.parse(new TextDecoder().decode(b64urlDecode(body)));
  } catch {
    return null;
  }
}
async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function checkOrigin(request) {
  const origin = request.headers.get("Origin");
  if (!origin) return true; // 同一オリジンfetch以外（curl等）はTurnstile/トークンで弾く
  try {
    return ALLOWED_HOSTNAMES.has(new URL(origin).hostname);
  } catch {
    return false;
  }
}

async function handleSession(request, env) {
  if (!env.TURNSTILE_SECRET || !env.HMAC_SECRET) return err("ランキング登録は現在準備中です", 503);
  let body;
  try { body = await request.json(); } catch { return err("不正なリクエストです"); }
  const token = body?.turnstileToken;
  if (typeof token !== "string" || !token || token.length > 4096) return err("認証トークンがありません");

  const form = new FormData();
  form.append("secret", env.TURNSTILE_SECRET);
  form.append("response", token);
  const ip = request.headers.get("CF-Connecting-IP");
  if (ip) form.append("remoteip", ip);
  let outcome;
  try {
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
    outcome = await res.json();
  } catch {
    return err("認証サーバーに接続できませんでした", 502);
  }
  if (!outcome?.success) return err("認証に失敗しました。もう一度お試しください", 403);
  // hostnameはウィジェットのドメイン制限＋secretで担保されるため追加チェックしない

  const now = Date.now();
  const nonce = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const sessionToken = await signToken({ iat: now, exp: now + SESSION_TTL_MS, nonce }, env.HMAC_SECRET);
  return json({ ok: true, sessionToken, minAgeMs: SESSION_MIN_AGE_MS });
}

function validateNickname(raw) {
  if (typeof raw !== "string") return null;
  const name = raw.trim().replace(/\s+/g, " ");
  const chars = [...name];
  if (chars.length < 1 || chars.length > 12) return null;
  if (/[\u0000-\u001f\u007f<>&"'`\\]/.test(name)) return null;
  if (/https?:|www\.|\.(com|net|jp|io|xyz|top|site)\b/i.test(name)) return null;
  const normalized = normalizeForNg(name);
  if (NG_NORMALIZED.some((w) => w && normalized.includes(w))) return null;
  return name;
}

function validateMetrics(m) {
  if (!m || typeof m !== "object") return { error: "計測データがありません。もう1回測ってから登録してください" };
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const peakRate = num(m.peakRate), peakSpeed = num(m.peakSpeed);
  const reactionMs = num(m.reactionMs), ratio = num(m.ratio), fistRatio = num(m.fistRatio);
  if ([peakRate, peakSpeed, reactionMs, ratio, fistRatio].some((v) => v === null))
    return { error: "計測データが不完全です。もう1回測ってから登録してください" };
  // レンジは「物理的にありえない値だけ弾く」水準（2026-12-21: 実機の速い拳が
  // 旧レンジ peakRate≤8 / peakSpeed≤25 / ratio≤4.5 / reaction≥150ms で弾かれたため拡大。
  // 接近倍率は開始距離が遠いほど大きく、反応時間はGO直前の予備動作で150msを切りうる。
  // 改竄防止の要はサーバー再計算＋HMAC単回トークン＋レート制限であり、ここは異常値除け）
  if (peakRate < 1.4 || peakRate > 16) return { error: "ピーク接近率が計測範囲外でした。構え直してもう1回打ってみてください" };
  if (peakSpeed < 0 || peakSpeed > 60) return { error: "拳の速度が計測範囲外でした。構え直してもう1回打ってみてください" };
  if (reactionMs < 80 || reactionMs > 4500) return { error: "反応時間が計測範囲外でした。GOの合図を待ってから打ってください" };
  if (ratio < 1.22 || ratio > 8) return { error: "接近倍率が計測範囲外でした。拳全体が映る距離からもう1回打ってみてください" };
  if (fistRatio < 0.55 || fistRatio > 1) return { error: "拳の検出が不安定でした。明るい場所でもう1回打ってみてください" };
  // 接近倍率とピーク接近率の整合（計測窓0.6秒＋EMA/差分の遅れ分だけ緩く見る）
  if (Math.log(ratio) > peakRate * 0.8 + 0.5)
    return { error: "計測値の整合が取れませんでした。構え直してもう1回打ってみてください" };
  return { metrics: { peakRate, peakSpeed, reactionMs, ratio, fistRatio } };
}

async function handleScore(request, env) {
  if (!env.HMAC_SECRET || !env.IP_SALT) return err("ランキング登録は現在準備中です", 503);
  let body;
  try { body = await request.json(); } catch { return err("不正なリクエストです"); }
  if (body?.demo === true) return err("デモのスコアは登録できません");

  const session = await verifyToken(body?.sessionToken, env.HMAC_SECRET);
  if (!session) return err("セッションが無効です。認証からやり直してください", 403);
  const now = Date.now();
  if (now > session.exp) return err("セッションの有効期限が切れました。認証からやり直してください", 403);
  if (now - session.iat < SESSION_MIN_AGE_MS) return err("送信が早すぎます。少し待ってからもう一度どうぞ", 429);

  const nickname = validateNickname(body?.nickname);
  if (!nickname) return err("その名前は使えません。別のニックネーム（1〜12文字）でお試しください");
  const checked = validateMetrics(body?.metrics);
  if (!checked.metrics) return err(checked.error);
  const metrics = checked.metrics;

  // サーバ側で再計算（クライアント申告点数は使わない）
  const score = Math.round(999 * Math.tanh(SCORE_RATE_COEF * metrics.peakRate + SCORE_SPEED_COEF * metrics.peakSpeed));
  const rank = RANKS.find(([min]) => score >= min)[1];

  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const ipHash = await sha256Hex(`${env.IP_SALT}:${ip}`);

  const hourAgo = now - 3_600_000;
  const rate = await env.DB.prepare(
    "SELECT COUNT(*) AS c FROM punch_scores WHERE created_at > ? AND (ip_hash = ? OR nickname = ?)"
  ).bind(hourAgo, ipHash, nickname).first();
  if ((rate?.c ?? 0) >= RATE_LIMIT_PER_HOUR) return err("登録回数の上限に達しました。1時間ほど空けてください", 429);

  // nonce単回限り（再利用は主キー競合で弾く）
  try {
    await env.DB.prepare("INSERT INTO punch_nonces (nonce, used_at) VALUES (?, ?)").bind(session.nonce, now).run();
  } catch {
    return err("このセッションは使用済みです。認証からやり直してください", 403);
  }
  await env.DB.prepare("DELETE FROM punch_nonces WHERE used_at < ?").bind(now - 86_400_000).run();

  const inserted = await env.DB.prepare(
    `INSERT INTO punch_scores (nickname, score, rank, peak_rate, peak_speed, reaction_ms, ratio, ip_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(nickname, score, rank, metrics.peakRate, metrics.peakSpeed, Math.round(metrics.reactionMs), metrics.ratio, ipHash, now).run();
  const id = inserted.meta.last_row_id;

  const monthStart = jstMonthStart(now);
  const posAll = await env.DB.prepare("SELECT COUNT(*) AS c FROM punch_scores WHERE score > ?").bind(score).first();
  const posMonth = await env.DB.prepare("SELECT COUNT(*) AS c FROM punch_scores WHERE score > ? AND created_at >= ?")
    .bind(score, monthStart).first();

  return json({
    ok: true, id, score, rank, nickname,
    positionAll: (posAll?.c ?? 0) + 1,
    positionMonth: (posMonth?.c ?? 0) + 1,
  });
}

function jstMonthStart(now) {
  const jst = new Date(now + 9 * 3_600_000);
  return Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth(), 1) - 9 * 3_600_000;
}

async function handleRanking(request, env, ctx) {
  const cache = caches.default;
  const cacheKey = new Request(new URL("/api/ranking", request.url).toString());
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  const now = Date.now();
  const monthStart = jstMonthStart(now);
  const cols = "id, nickname, score, rank, created_at AS createdAt";
  const [all, month] = await env.DB.batch([
    env.DB.prepare(`SELECT ${cols} FROM punch_scores ORDER BY score DESC, created_at ASC LIMIT 50`),
    env.DB.prepare(`SELECT ${cols} FROM punch_scores WHERE created_at >= ? ORDER BY score DESC, created_at ASC LIMIT 50`).bind(monthStart),
  ]);
  const res = json(
    { ok: true, all: all.results, month: month.results, generatedAt: now },
    200,
    { "cache-control": "public, max-age=45" }
  );
  ctx.waitUntil(cache.put(cacheKey, res.clone()));
  return res;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      if (!checkOrigin(request)) return err("不正なオリジンです", 403);
      try {
        if (url.pathname === "/api/session" && request.method === "POST") return await handleSession(request, env);
        if (url.pathname === "/api/score" && request.method === "POST") return await handleScore(request, env);
        if (url.pathname === "/api/ranking" && request.method === "GET") return await handleRanking(request, env, ctx);
        return err("見つかりません", 404);
      } catch (e) {
        return err("サーバーエラーが発生しました", 500);
      }
    }
    return env.ASSETS.fetch(request);
  },
};
