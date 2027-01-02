/**
 * Tubed.js - InnerTube を使う API (Cloudflare Workers / nodejs_compat)
 * 起動: npx wrangler dev   公開: npx wrangler deploy
 * 変数: HL, GL, PLAYER_CLIENTS, EMBED_URL, FFMPEG_API, FFMPEG_UPLOAD_URL, MAX_MUX_SECONDS
 */
import { env } from 'cloudflare:workers';

const BASE = '/api/v3';
const HL = env.HL || 'ja';
const EMBED_URL = env.EMBED_URL || 'https://www.google.com/'; // YouTube 以外の URL
// player で試す順番。前から順に、再生用の URL が取れるまで試す
const PLAYER_CLIENTS = (env.PLAYER_CLIENTS
  || 'visionos,ios,android,android_vr,web_embedded,tv_embedded,tv,web,web_creator').split(',');
const GL = env.GL || 'JP';
const CHUNK = 25 * 1024 * 1024; // googlevideo からは分割して取得する
const HOME_FALLBACK = ['音楽', 'ゲーム', 'ニュース']; // 履歴が無いとき
const FFMPEG_API = env.FFMPEG_API || 'https://render-ffmpeg-api-7ue5.onrender.com';
const UPLOAD_URL = env.FFMPEG_UPLOAD_URL || `${FFMPEG_API}/upload`;
const MAX_MUX_SECONDS = Number(env.MAX_MUX_SECONDS) || 1800;

// ---- InnerTube クライアント (古くなったらここを更新) ----
const CLIENTS = {
  web: { id: 1, js: true, clientName: 'WEB', clientVersion: '2.20260708.00.00',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36' },
  web_embedded: { id: 56, js: true, embedded: true, clientName: 'WEB_EMBEDDED_PLAYER', clientVersion: '2.20260708.00.00',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36' },
  tv_embedded: { id: 85, js: true, embedded: true, clientName: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER', clientVersion: '2.0',
    userAgent: 'Mozilla/5.0 (SMART-TV; Linux; Tizen 2.4.0) AppleWebKit/538.1 (KHTML, like Gecko) Version/2.4.0 TV Safari/538.1' },
  tv: { id: 7, js: true, clientName: 'TVHTML5', clientVersion: '7.20260707.07.00',
    userAgent: 'Mozilla/5.0 (ChromiumStylePlatform) Cobalt/25.lts.30.1034943-gold (unlike Gecko), Unknown_TV_Unknown_0/Unknown (Unknown, Unknown)' },
  web_creator: { id: 62, js: true, clientName: 'WEB_CREATOR', clientVersion: '1.20260708.06.00', // ログイン必須
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36' },
  android: { id: 3, clientName: 'ANDROID', clientVersion: '21.26.364', androidSdkVersion: 30, osName: 'Android', osVersion: '11',
    userAgent: 'com.google.android.youtube/21.26.364 (Linux; U; Android 11) gzip' },
  android_vr: { id: 28, clientName: 'ANDROID_VR', clientVersion: '1.65.10', deviceMake: 'Oculus', deviceModel: 'Quest 3',
    androidSdkVersion: 32, osName: 'Android', osVersion: '12L',
    userAgent: 'com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip' },
  visionos: { id: 101, clientName: 'VISIONOS', clientVersion: '1.02', deviceMake: 'Apple',
    deviceModel: 'RealityDevice17,1', osName: 'visionOS', osVersion: '26.5.23O471',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15' },
  ios: { id: 5, clientName: 'IOS', clientVersion: '21.26.4', deviceMake: 'Apple',
    deviceModel: 'iPhone16,2', osName: 'iPhone', osVersion: '18.3.2.22D82',
    userAgent: 'com.google.ios.youtube/21.26.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)' },
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

let visitorData;

async function innertube(endpoint, body, name = 'web') {
  const { id, js, embedded, ...client } = CLIENTS[name];
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': client.userAgent,
    'X-Youtube-Client-Name': String(id),
    'X-Youtube-Client-Version': client.clientVersion,
    Origin: 'https://www.youtube.com',
  };
  if (visitorData) headers['X-Goog-Visitor-Id'] = visitorData;
  if (embedded) headers.Referer = EMBED_URL;
  const r = await fetch(`https://www.youtube.com/youtubei/v1/${endpoint}?prettyPrint=false`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      context: {
        client: { ...client, hl: HL, gl: GL, visitorData },
        ...(embedded && { thirdParty: { embedUrl: EMBED_URL } }),
      },
      ...body,
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new HttpError(502, `InnerTube ${endpoint}: ${r.status}`);
  const json = await r.json();
  visitorData ||= json.responseContext?.visitorData;
  return json;
}

// ログイン必須の web_creator を除いた全クライアントを候補にする
let browseClients = ['web', 'android', 'ios', 'tv', 'android_vr', 'visionos', 'web_embedded', 'tv_embedded'];

async function fetchWithClientFallback(path, payload) {
  let lastErr;
  for (const name of [...browseClients]) {
    try {
      const res = await innertube(path, payload, name);
      // 成功したクライアントを先頭に移動（次回は最初からこれを使う）
      if (browseClients[0] !== name) {
        browseClients = [name, ...browseClients.filter((c) => c !== name)];
      }
      return res;
    } catch (e) {
      lastErr = e;
      // 403 以外のエラー（400やタイムアウトなど）なら即座に終了
      if (!/400|403/.test(String(e.message))) throw e;
      visitorData = undefined;
    }
  }
  throw lastErr;
}

// ---- レスポンス解析 ----
function* walk(node) {
  if (!node || typeof node !== 'object') return;
  for (const [key, value] of Object.entries(node)) {
    yield [key, value];
    yield* walk(value);
  }
}
const find = (node, name) => {
  for (const [key, value] of walk(node)) if (key === name) return value;
};
const text = (t) => t?.simpleText ?? t?.content ?? t?.runs?.map((r) => r.text).join('') ?? null;

function parseRenderer(v) {
  return {
    id: v.videoId,
    title: text(v.title) ?? text(v.headline),
    channel: text(v.ownerText ?? v.longBylineText ?? v.shortBylineText),
    duration: text(v.lengthText),
    views: text(v.viewCountText),
    published: text(v.publishedTimeText),
    thumbnail: v.thumbnail?.thumbnails?.at(-1)?.url ?? null,
  };
}

function parseLockup(v) {
  if (v.contentType !== 'LOCKUP_CONTENT_TYPE_VIDEO') return null;
  const meta = v.metadata?.lockupMetadataViewModel;
  const rows = (meta?.metadata?.contentMetadataViewModel?.metadataRows ?? [])
    .map((row) => (row.metadataParts ?? []).map((p) => text(p.text)));
  let duration = null;
  for (const [key, value] of walk(v.contentImage)) {
    if (key === 'thumbnailBadgeViewModel' && /^\d+:\d/.test(value.text)) duration = value.text;
  }
  return {
    id: v.contentId,
    title: text(meta?.title),
    channel: rows[0]?.[0] ?? null,
    duration,
    views: rows[1]?.[0] ?? null,
    published: rows[1]?.[1] ?? null,
    thumbnail: find(v.contentImage, 'sources')?.at(-1)?.url ?? null,
  };
}

function parseVideos(json) {
  const videos = new Map();
  for (const [key, value] of walk(json)) {
    let video = null;
    if (key === 'videoRenderer' || key === 'compactVideoRenderer') video = parseRenderer(value);
    else if (key === 'lockupViewModel') video = parseLockup(value);
    if (video?.id && !videos.has(video.id)) videos.set(video.id, video);
  }
  return [...videos.values()];
}

// ---- player (キャッシュ付き) ----
const cache = new Map();

async function getPlayer(videoId, skip = new Set()) {
  const hit = cache.get(videoId);
  if (hit && !skip.has(hit.client) && hit.expires > Date.now()) return hit;

  let reason = '再生できません';
  for (const name of PLAYER_CLIENTS.filter((n) => CLIENTS[n] && !skip.has(n))) {
    try {
      const data = await innertube('player', { videoId, contentCheckOk: true, racyCheckOk: true }, name);
      const sd = data.streamingData;
      const direct = [...(sd?.formats ?? []), ...(sd?.adaptiveFormats ?? [])].some((f) => f.url);
      // JS が必要なクライアントは、直接 URL がなければ使わない (HLS も解読が必要)
      const usable = direct || (!CLIENTS[name].js && sd?.hlsManifestUrl);
      if (data.playabilityStatus?.status === 'OK' && usable) {
        const entry = { data, client: name, ua: CLIENTS[name].userAgent, expires: Date.now() + 3600_000 };
        if (cache.size >= 500) cache.delete(cache.keys().next().value);
        cache.set(videoId, entry);
        return entry;
      }
      reason = data.playabilityStatus?.reason ?? reason;
      console.log(`player ${name}: ${data.playabilityStatus?.status} ${usable ? '' : '(直接URLなし)'}`);
    } catch (err) {
      console.log(`player ${name}: ${err.message}`);
    }
  }
  throw new HttpError(404, reason);
}

// ---- API ----
async function search(params) {
  const q = params.get('q');
  const continuation = params.get('continuation');
  if (!q && !continuation) throw new HttpError(400, 'q が必要です');
  const json = await fetchWithClientFallback('search', continuation ? { continuation } : { query: q });
  return {
    query: q,
    results: parseVideos(json),
    continuation: find(json, 'continuationCommand')?.token ?? null,
  };
}

// ヘッダー X-Watch-History: "新しいID,次のID,..."
async function home(req) {
  const history = [...new Set(String(req.headers.get('x-watch-history') ?? '')
    .split(/[^\w-]+/).filter((id) => id.length === 11))];
  const seeds = history.slice(0, 5);
  const related = await Promise.allSettled(seeds.map((videoId) => fetchWithClientFallback('next', { videoId })));

  // 新しい履歴ほど、関連順位が高いほど高得点。複数の履歴に出た動画は加点
  const seen = new Set(history);
  const scores = new Map();
  related.forEach((r, seed) => {
    if (r.status !== 'fulfilled') return;
    parseVideos(r.value).forEach((video, rank) => {
      if (seen.has(video.id)) return;
      const item = scores.get(video.id) ?? { video, score: 0 };
      item.score += 1 / (seed + 1) / Math.sqrt(rank + 1);
      scores.set(video.id, item);
    });
  });
  let videos = [...scores.values()].sort((a, b) => b.score - a.score).map((i) => i.video);
  const basedOn = videos.length ? seeds : [];

  if (!videos.length) {
    const lists = await Promise.all(HOME_FALLBACK.map(async (query) =>
      parseVideos(await fetchWithClientFallback('search', { query }))));
    const mixed = lists.flatMap((list) => list.map((video, rank) => ({ video, rank })))
      .sort((a, b) => a.rank - b.rank)
      .filter(({ video }) => !seen.has(video.id));
    videos = [...new Map(mixed.map(({ video }) => [video.id, video])).values()];
  }
  return { basedOn, results: videos.slice(0, 40) };
}

async function info(videoId, origin) {
  const streamUrl = `${origin}${BASE}/stream?v=${videoId}`;
  const [{ data, client }, next] = await Promise.all([getPlayer(videoId), fetchWithClientFallback('next', { videoId })]);
  const d = data.videoDetails ?? {};
  const s = data.streamingData;
  return {
    id: videoId,
    playerClient: client,
    title: d.title,
    description: d.shortDescription,
    channel: { id: d.channelId, name: d.author },
    duration: Number(d.lengthSeconds),
    views: Number(d.viewCount),
    published: text(find(next, 'dateText')),
    isLive: Boolean(d.isLive),
    keywords: d.keywords ?? [],
    thumbnails: d.thumbnail?.thumbnails ?? [],
    stream: streamUrl,
    video: `${streamUrl}&type=video`,
    audio: `${streamUrl}&type=audio`,
    hls: Boolean(s.hlsManifestUrl),
    formats: [...(s.formats ?? []), ...(s.adaptiveFormats ?? [])].filter((f) => f.url).map((f) => ({
      itag: f.itag, mimeType: f.mimeType, quality: f.qualityLabel ?? f.audioQuality, bitrate: f.bitrate,
    })),
    related: parseVideos(next).filter((v) => v.id !== videoId),
  };
}

// ---- ストリーミング ----
function assertMediaUrl(raw) {
  const url = URL.canParse(raw) ? new URL(raw) : null;
  if (url?.protocol !== 'https:' || !url.hostname.endsWith('.googlevideo.com')) {
    throw new HttpError(400, '許可されていない URL です'); // SSRF 対策
  }
  return url.href;
}

// HLS: プレイリスト内の URL をこの Worker 経由に書き換える
async function proxyHls(videoId, url, ua, range) {
  const headers = { 'User-Agent': ua, ...(range && { Range: range }) };
  const r = await fetch(assertMediaUrl(url), { headers });
  if (!r.ok) throw new HttpError(502, `googlevideo: ${r.status}`);
  const type = r.headers.get('content-type') ?? 'application/octet-stream';

  if (/mpegurl/i.test(type)) {
    const local = (u) => `${BASE}/stream?v=${videoId}&u=${encodeURIComponent(new URL(u, r.url).href)}`;
    const playlist = (await r.text()).split('\n').map((line) => {
      if (line.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_, u) => `URI="${local(u)}"`);
      return line.trim() ? local(line.trim()) : line;
    }).join('\n');
    return new Response(playlist, { headers: { 'Content-Type': type } });
  }
  const out = new Headers({ 'Content-Type': type });
  for (const name of ['content-length', 'content-range', 'accept-ranges']) {
    if (r.headers.has(name)) out.set(name, r.headers.get(name));
  }
  return new Response(r.body, { status: r.status, headers: out });
}

// 1080p (または quality 指定) を優先。同じ解像度なら H.264 (再エンコードなしで合体しやすい)
function pickFormat(streaming, params) {
  const progressive = (streaming.formats ?? []).filter((f) => f.url);
  const all = [...progressive, ...(streaming.adaptiveFormats ?? []).filter((f) => f.url)]
    // 吹き替え音声と DRC 版は除く
    .filter((f) => f.audioTrack?.audioIsDefault !== false && !f.isDrc);
  const itag = Number(params.get('itag'));
  if (itag) return all.find((f) => f.itag === itag);

  const type = params.get('type');
  const byBitrate = (a, b) => b.bitrate - a.bitrate;
  if (type === 'progressive') return progressive.sort(byBitrate)[0];
  if (type === 'audio') return all.filter((f) => f.mimeType.startsWith('audio/mp4')).sort(byBitrate)[0];

  const target = Number(params.get('quality')) || 1080;
  const height = (f) => parseInt(f.qualityLabel, 10) || f.height; // 縦長動画にも対応
  const avc = (f) => Number(f.mimeType.includes('avc1'));
  return all
    .filter((f) => f.mimeType.startsWith('video/mp4') && !f.audioQuality && height(f) <= target)
    .sort((a, b) => height(b) - height(a) || avc(b) - avc(a) || byBitrate(a, b))[0];
}

const getRange = (format, ua, from, to) => fetch(assertMediaUrl(format.url), {
  headers: { 'User-Agent': ua, Range: `bytes=${from}-${to}` },
});

// フォーマットと全体サイズを確定する。403 などなら、そのクライアントを除いて次を試す
async function resolveMedia(videoId, params) {
  const skip = new Set();
  let status = 404;
  while (skip.size < 4) {
    const player = await getPlayer(videoId, skip);
    const format = pickFormat(player.data.streamingData, params);
    if (format) {
      // 先頭だけ通って後で 403 になる場合があるので、末尾の 1 バイトで確認する
      const last = Number(format.contentLength) - 1 || 0;
      const probe = await getRange(format, player.ua, last, last);
      const total = Number(probe.headers.get('content-range')?.split('/')[1] ?? format.contentLength);
      await probe.body?.cancel();
      if (probe.ok && total) return { format, ua: player.ua, total };
      console.log(`media ${player.client}: ${probe.status}`);
      status = 502;
    }
    skip.add(player.client);
  }
  throw new HttpError(status, status === 404 ? '該当するフォーマットがありません' : 'googlevideo から取得できません');
}

// ---- FFmpeg API で合体 ----
async function ffmpegJson(url, options) {
  const r = await fetch(url, { ...options, signal: AbortSignal.timeout(600_000) });
  if (!r.ok) {
    console.error(url, r.status, (await r.text()).slice(0, 500));
    throw new HttpError(502, `FFmpeg API ${new URL(url).pathname}: ${r.status}`);
  }
  return r.json().catch(() => ({})); // JSON 以外の応答でも落ちないように
}

// メモリに溜めず、分割取得したものを順に流し込む
async function pump({ format, ua }, start, end, writable) {
  for (let from = start; from <= end; from += CHUNK) {
    const r = await getRange(format, ua, from, Math.min(from + CHUNK - 1, end));
    if (r.status !== 206) throw new Error(`googlevideo: ${r.status}`);
    await r.body.pipeTo(writable, { preventClose: true });
  }
}

async function write(writable, bytes) {
  const writer = writable.getWriter();
  await writer.write(bytes);
  writer.releaseLock();
}

// FormData はファイル全体をメモリに持つので、multipart (file と key) を自分で組み立てて流す
async function uploadInput(key, media, type) {
  const boundary = `tubed${crypto.randomUUID().replaceAll('-', '')}`;
  const encode = (text) => new TextEncoder().encode(text);
  const before = encode(`--${boundary}\r\nContent-Disposition: form-data; name="key"\r\n\r\n${key}\r\n`
    + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${key}"\r\nContent-Type: ${type}\r\n\r\n`);
  const after = encode(`\r\n--${boundary}--\r\n`);
  const { readable, writable } = new FixedLengthStream(before.length + media.total + after.length);

  const writing = (async () => {
    await write(writable, before);
    await pump(media, 0, media.total - 1, writable);
    await write(writable, after);
    await writable.close();
  })().catch((err) => {
    writable.abort(err).catch(() => {});
    return err;
  });

  const data = await ffmpegJson(UPLOAD_URL, {
    method: 'POST',
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    body: readable,
  });
  const failed = await writing;
  if (failed) throw failed;
  return data.key ?? key;
}

async function buildMux(videoId, quality) {
  const name = `tubed-${videoId}-${crypto.randomUUID()}`;
  const upload = async (type, ext) => {
    const media = await resolveMedia(videoId, new URLSearchParams({ type, quality }));
    return uploadInput(`${name}.${ext}`, media, `${type}/mp4`);
  };
  const [video_key, audio_key] = await Promise.all([upload('video', 'mp4'), upload('audio', 'm4a')]);

  const data = await ffmpegJson(`${FFMPEG_API}/mux`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ video_key, audio_key, replace_audio: true, shortest: true, delete_inputs: true }),
  });
  if (!data.download_url) throw new HttpError(502, 'FFmpeg API が download_url を返しません');
  return new URL(data.download_url, FFMPEG_API).href;
}

// Workers ではリクエスト間で Promise を共有できないので、完成した URL だけを30分保持
const muxCache = new Map();

async function muxed(videoId, quality) {
  const key = `${videoId}:${quality}`;
  const hit = muxCache.get(key);
  if (hit && hit.expires > Date.now()) return hit.url;

  const { data } = await getPlayer(videoId);
  if (Number(data.videoDetails?.lengthSeconds) > MAX_MUX_SECONDS) {
    throw new HttpError(413, '長すぎるため合体できません (type=video / type=audio を使ってください)');
  }
  const url = await buildMux(videoId, quality);
  if (muxCache.size >= 500) muxCache.delete(muxCache.keys().next().value);
  muxCache.set(key, { url, expires: Date.now() + 30 * 60_000 });
  return url;
}

async function stream(req, videoId, params) {
  const player = await getPlayer(videoId);
  if (params.has('u')) {
    return proxyHls(videoId, params.get('u'), player.ua, req.headers.get('range'));
  }

  const type = params.get('type');
  const streaming = player.data.streamingData;
  const live = player.data.videoDetails?.isLive;
  if (type === 'hls' || (live && !type && !params.has('itag'))) {
    if (!streaming.hlsManifestUrl) throw new HttpError(404, 'HLS はありません');
    return proxyHls(videoId, streaming.hlsManifestUrl, player.ua);
  }
  // 指定なし: 映像+音声を合体したファイルへ転送
  if (!type && !params.has('itag')) {
    const location = await muxed(videoId, Number(params.get('quality')) || 1080);
    return new Response(null, { status: 302, headers: { Location: location, 'Cache-Control': 'no-store' } });
  }

  const media = await resolveMedia(videoId, params);
  const { format, total } = media;

  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('range') ?? '');
  let start = 0;
  let end = total - 1;
  if (range?.[1]) {
    start = Number(range[1]);
    if (range[2]) end = Math.min(Number(range[2]), end);
  } else if (range?.[2]) {
    start = Math.max(total - Number(range[2]), 0);
  }
  if (start > end) {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } });
  }

  const length = end - start + 1;
  const init = {
    status: range ? 206 : 200,
    headers: {
      'Content-Type': format.mimeType.split(';')[0],
      'Content-Length': String(length),
      'Accept-Ranges': 'bytes',
      ...(range && { 'Content-Range': `bytes ${start}-${end}/${total}` }),
    },
  };
  if (req.method === 'HEAD') return new Response(null, init);

  const { readable, writable } = new FixedLengthStream(length);
  pump(media, start, end, writable)
    .then(() => writable.close())
    .catch((err) => writable.abort(err).catch(() => {})); // 視聴側の切断を含む
  return new Response(readable, init);
}

// ---- Worker ----
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Expose-Headers': '*',
  'Access-Control-Max-Age': '86400',
};

function videoIdOf(params) {
  const v = params.get('v') ?? '';
  if (!/^[\w-]{11}$/.test(v)) throw new HttpError(400, 'v (動画ID) が不正です');
  return v;
}

async function route(req) {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204 });
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'GET のみ対応');
  const { pathname, searchParams, origin } = new URL(req.url);
  if (pathname !== BASE && !pathname.startsWith(`${BASE}/`)) throw new HttpError(404, 'Not Found');

  // 末尾の "/" はあってもなくてもよい
  switch (pathname.slice(BASE.length).replace(/\/$/, '')) {
    case '':
      return Response.json({
        name: 'Tubed.js',
        version: 'v3',
        endpoints: ['search?q=', 'home', 'info?v=', 'stream?v='].map((e) => `${origin}${BASE}/${e}`),
      });
    case '/search': return Response.json(await search(searchParams));
    case '/home':
      return Response.json(await home(req), { headers: { Vary: 'X-Watch-History', 'Cache-Control': 'private, no-store' } });
    case '/info': return Response.json(await info(videoIdOf(searchParams), origin));
    case '/stream': return stream(req, videoIdOf(searchParams), searchParams);
    default: throw new HttpError(404, 'Not Found');
  }
}

export default {
  async fetch(req) {
    let res;
    try {
      res = await route(req);
    } catch (err) {
      if (!err.status || err.status >= 500) console.error(err);
      res = Response.json({ error: err.status ? err.message : 'Internal Server Error' }, { status: err.status ?? 500 });
    }
    res = new Response(res.body, res);
    for (const [name, value] of Object.entries(CORS)) res.headers.set(name, value);
    // '*' に含まれない Authorization なども、要求されたヘッダーをそのまま返して許可する
    const asked = req.headers.get('Access-Control-Request-Headers');
    if (asked) res.headers.set('Access-Control-Allow-Headers', asked);
    return res;
  },
};
