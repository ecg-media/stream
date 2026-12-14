'use strict';

const crypto = require('crypto');
const dgram = require('dgram');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const express = require('express');
const mediasoup = require('mediasoup');
const { Server } = require('socket.io');

const scrypt = promisify(crypto.scrypt);

/** Languages a channel can be spoken in; the listener page shows its texts in this language. */
const LANGUAGES = ['de', 'en', 'ru', 'uk', 'fa', 'ar', 'he', 'tr', 'ro', 'pl', 'es', 'fr', 'hy', 'ka'];
const MAX_NAME_LENGTH = 60;
const STATS_KEEP_DAYS = 400;
const SESSION_DAYS = 30;
const LOGIN_ATTEMPTS = 5;
// 111 is the Opus payload type of browsers and pion, so WHEP answers can keep the payload type of the offer.
const MEDIA_CODECS = [{ kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2, preferredPayloadType: 111 }];
const CAPTURE_PAYLOAD_TYPE = 101;
const CAPTURE_RETRY_MS = 3000;
const PAGE_SIZE = 100;
const MAX_WHEP_SESSIONS = 50;
const WHEP_CONNECT_MS = 30000;
const API_REQUESTS_PER_MINUTE = 120;
const API_FAILURES_PER_MINUTE = 10;
const API_KEY = /^ecg_([0-9a-f]{8})\.([A-Za-z0-9_-]{43})$/;

function defaultConfig() {
  return {
    title: 'E.C.G. Bremen e.V.',
    channels: [{ id: newId(), name: 'Übersetzung', language: 'de' }],
    auth: null,
    apiKeys: [],
  };
}

function newId() {
  return crypto.randomBytes(4).toString('hex');
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') console.error(`Could not read ${file}:`, err.message);
    return fallback;
  }
}

function writeJson(file, data) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

/** Returns the trimmed channel name and language, or throws an error with code invalid_name / invalid_language. */
function validateChannel({ name, language } = {}) {
  name = typeof name === 'string' ? name.trim() : '';
  if (!name || name.length > MAX_NAME_LENGTH) throw new Error('invalid_name');
  if (!LANGUAGES.includes(language)) throw new Error('invalid_language');
  return { name, language };
}

/** Returns the trimmed name of an API key, or throws an error with code invalid_name. */
function validateKeyName(name) {
  name = typeof name === 'string' ? name.trim() : '';
  if (!name || name.length > MAX_NAME_LENGTH) throw new Error('invalid_name');
  return name;
}

/** Creates an API key and resolves with { key, entry }: the key is shown once, the entry with its hash is stored. */
async function createApiKey(name) {
  const id = newId();
  const secret = crypto.randomBytes(32).toString('base64url');
  return { key: `ecg_${id}.${secret}`, entry: { id, name: validateKeyName(name), hash: await hashPassword(secret), created: new Date().toISOString() } };
}

/** Resolves with the stored entry of the given API key, or null when the key is malformed, unknown or revoked. */
async function findApiKey(entries, key) {
  const [, id, secret] = API_KEY.exec(typeof key === 'string' ? key : '') || [];
  const entry = id && entries.find((e) => e.id === id);
  return entry && (await verifyPassword(secret, entry.hash)) ? entry : null;
}

/**
 * Returns one page of channels as { totalCount, items }. filter searches the name case-insensitively; skip and take
 * page through the result (take at most 100). Throws invalid_paging for skip or take that are no valid numbers.
 */
function pageChannels(channels, { filter, skip, take } = {}) {
  const number = (value, fallback) => (value === undefined || value === '' ? fallback : /^\d+$/.test(value) ? Number(value) : NaN);
  skip = number(skip, 0);
  take = Math.min(number(take, PAGE_SIZE), PAGE_SIZE);
  if (!Number.isSafeInteger(skip) || !(take >= 1)) throw new Error('invalid_paging');
  const search = typeof filter === 'string' ? filter.trim().toLocaleLowerCase() : '';
  const matches = channels.filter((c) => c.name.toLocaleLowerCase().includes(search));
  return { totalCount: matches.length, items: matches.slice(skip, skip + take) };
}

/**
 * Parses a WHEP offer (RFC 9725). Returns the ICE and DTLS parameters, the media sections and the index of the first
 * audio section that can receive Opus, together with its Opus payload type.
 * Throws invalid_sdp when the offer lacks them.
 */
function parseOffer(sdp) {
  if (typeof sdp !== 'string') throw new Error('invalid_sdp');
  const [session, ...sections] = sdp.split(/\r?\n(?=m=)/);
  const attrs = (text) => text.split(/\r?\n/).filter((l) => l.startsWith('a=')).map((l) => l.slice(2));
  const value = (lines, name) => lines.find((l) => l.startsWith(`${name}:`))?.slice(name.length + 1).trim();
  const sessionAttrs = attrs(session);
  const media = sections.map((text) => {
    const [, kind, port, proto, formats] = /^m=(\S+) (\d+) (\S+) ?(.*)/.exec(text) || [];
    const lines = attrs(text);
    const opus = lines.map((l) => /^rtpmap:(\d+) opus\/48000(?:\/(\d+))?$/i.exec(l)).find(Boolean);
    const format = (formats || '').trim().split(/\s+/)[0] || '';
    return {
      kind, port: Number(port), proto, format, rtpmap: lines.find((l) => l.startsWith(`rtpmap:${format} `))?.slice(8 + format.length), mid: value(lines, 'mid'),
      direction: ['sendrecv', 'recvonly', 'sendonly', 'inactive'].find((d) => lines.includes(d)) || 'sendrecv',
      iceUfrag: value(lines, 'ice-ufrag'), icePwd: value(lines, 'ice-pwd'), setup: value(lines, 'setup'),
      fingerprints: lines.filter((l) => l.startsWith('fingerprint:')).map((l) => l.slice(12).trim().split(/\s+/)),
      opus: opus && { payloadType: Number(opus[1]) },
    };
  });
  const audio = media.findIndex((m) => m.kind === 'audio' && m.port > 0 && m.opus && /SAVPF/.test(m.proto) && ['sendrecv', 'recvonly'].includes(m.direction));
  const section = media[audio];
  const iceUfrag = section?.iceUfrag || value(sessionAttrs, 'ice-ufrag');
  const icePwd = section?.icePwd || value(sessionAttrs, 'ice-pwd');
  const fingerprints = (section?.fingerprints.length ? section.fingerprints : sessionAttrs.filter((l) => l.startsWith('fingerprint:')).map((l) => l.slice(12).trim().split(/\s+/)))
    .filter(([algorithm, fp]) => algorithm && fp).map(([algorithm, fp]) => ({ algorithm: algorithm.toLowerCase(), value: fp.toUpperCase() }));
  if (!section || section.mid === undefined || !iceUfrag || !icePwd || !fingerprints.length) throw new Error('invalid_sdp');
  return { media, audio, iceUfrag, icePwd, fingerprints, setup: section.setup || value(sessionAttrs, 'setup') || 'actpass' };
}

/**
 * Builds the SDP answer to a parsed WHEP offer. The audio section sends the consumer with ICE lite; every other
 * section is rejected. transport: { iceParameters, iceCandidates, dtlsParameters }, consumer: { rtpParameters }.
 */
function buildAnswer(offer, { iceParameters, iceCandidates, dtlsParameters }, { rtpParameters }) {
  const codec = rtpParameters.codecs[0];
  const { ssrc } = rtpParameters.encodings[0];
  const fingerprint = dtlsParameters.fingerprints.find((f) => f.algorithm === 'sha-256') || dtlsParameters.fingerprints.at(-1);
  const fmtp = Object.entries({ minptime: 10, useinbandfec: 1, stereo: 1, 'sprop-stereo': 1, ...codec.parameters }).map(([k, v]) => `${k}=${v}`).join(';');
  const audio = offer.media[offer.audio];
  const lines = ['v=0', `o=- ${crypto.randomInt(1, 2 ** 31)} 2 IN IP4 127.0.0.1`, 's=-', 't=0 0', 'a=ice-lite', `a=group:BUNDLE ${audio.mid}`, 'a=msid-semantic: WMS *'];
  offer.media.forEach((m, i) => {
    if (i !== offer.audio) {
      lines.push(`m=${m.kind} 0 ${m.proto} ${m.format}`.trimEnd(), 'c=IN IP4 0.0.0.0', ...(m.mid !== undefined ? [`a=mid:${m.mid}`] : []), 'a=inactive',
        ...(m.rtpmap ? [`a=rtpmap:${m.format} ${m.rtpmap}`] : []));
      return;
    }
    lines.push(`m=audio 9 ${m.proto} ${codec.payloadType}`, 'c=IN IP4 0.0.0.0', `a=mid:${m.mid}`, 'a=sendonly',
      `a=ice-ufrag:${iceParameters.usernameFragment}`, `a=ice-pwd:${iceParameters.password}`,
      `a=fingerprint:${fingerprint.algorithm} ${fingerprint.value}`, `a=setup:${offer.setup === 'passive' ? 'active' : 'passive'}`,
      'a=rtcp-mux', 'a=rtcp-rsize', `a=rtpmap:${codec.payloadType} opus/${codec.clockRate}/${codec.channels || 2}`,
      ...(fmtp ? [`a=fmtp:${codec.payloadType} ${fmtp}`] : []),
      `a=ssrc:${ssrc} cname:${rtpParameters.rtcp?.cname || 'ecg'}`, `a=msid:ecg audio`,
      ...iceCandidates.map((c) => `a=candidate:${c.foundation} 1 ${c.protocol} ${c.priority} ${c.address || c.ip} ${c.port} typ ${c.type}${c.protocol === 'tcp' ? ` tcptype ${c.tcpType || 'passive'}` : ''}`),
      'a=end-of-candidates');
  });
  return `${lines.join('\r\n')}\r\n`;
}

/** Returns the local calendar date as YYYY-MM-DD. */
function dayKey(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * Adds one listener sample per live channel (and their total) to the stats of the given day.
 * n counts live minutes, m the minutes with at least one listener, x the highest number of external consumers.
 */
function addStatsSample(stats, day, samples) {
  if (!samples.length) return;
  const entry = (stats.days[day] = stats.days[day] || {});
  const add = (key, name, count, external) => {
    const e = (entry[key] = entry[key] || { name, n: 0, m: 0, sum: 0, max: 0 });
    e.name = name;
    e.n += 1;
    if (count > 0) e.m = (e.m ?? 0) + 1;
    e.sum += count;
    e.max = Math.max(e.max, count);
    if (external > 0) e.x = Math.max(e.x ?? 0, external);
  };
  let total = 0;
  let externals = 0;
  for (const { id, name, count, external = 0 } of samples) {
    add(id, name, count, external);
    total += count;
    externals += external;
  }
  add('*', '', total, externals);
  const keep = Object.keys(stats.days).sort().slice(-STATS_KEEP_DAYS);
  for (const key of Object.keys(stats.days)) if (!keep.includes(key)) delete stats.days[key];
}

/**
 * Summarizes the stats of the last `days` days per date and per weekday (0 = Sunday) for one channel key.
 * Averages are whole listeners over the minutes in which anyone listened.
 */
function summarizeStats(stats, key = '*', days = 90, today = new Date()) {
  const from = new Date(today);
  from.setDate(from.getDate() - days + 1);
  const fromKey = dayKey(from);
  const perDay = [];
  const weekdays = Array.from({ length: 7 }, () => ({ sum: 0, days: 0, max: 0 }));
  for (const day of Object.keys(stats.days).sort()) {
    const e = stats.days[day][key];
    if (day < fromKey || !e || !e.n) continue;
    const heard = e.m ?? e.n;
    const avg = e.sum > 0 ? Math.max(1, Math.round(e.sum / heard)) : 0;
    perDay.push({ day, avg, max: e.max, minutes: e.n, external: e.x ?? 0 });
    const w = weekdays[new Date(`${day}T12:00:00`).getDay()];
    w.sum += avg;
    w.days += 1;
    w.max = Math.max(w.max, e.max);
  }
  const channels = {};
  for (const entry of Object.values(stats.days)) {
    for (const [id, e] of Object.entries(entry)) if (id !== '*') channels[id] = e.name;
  }
  return {
    perDay,
    perWeekday: weekdays.map((w, weekday) => ({ weekday, avg: w.days ? Math.round(w.sum / w.days) : 0, max: w.max, days: w.days })),
    channels,
  };
}

async function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  return `${salt}:${(await scrypt(password, salt, 32)).toString('hex')}`;
}

async function verifyPassword(password, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash || typeof password !== 'string') return false;
  const actual = Buffer.from((await hashPassword(password, salt)).split(':')[1], 'hex');
  return crypto.timingSafeEqual(actual, Buffer.from(hash, 'hex'));
}

function signToken(secret, expires) {
  return `${expires}.${crypto.createHmac('sha256', secret).update(String(expires)).digest('hex')}`;
}

function verifyToken(auth, token) {
  if (!auth || typeof token !== 'string') return false;
  const expires = Number(token.split('.')[0]);
  if (!(expires > Date.now())) return false;
  const expected = Buffer.from(signToken(auth.secret, expires));
  const given = Buffer.from(token);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

/** Returns the first external IPv4 address of this machine, preferring physical over virtual network adapters. */
function detectIp(interfaces = os.networkInterfaces()) {
  const virtual = /vethernet|virtual|vmnet|vbox|docker|veth|br-|virbr|wsl|hyper-v|tailscale|zerotier|utun|tun|tap/i;
  const candidates = Object.entries(interfaces).flatMap(([name, list]) => (list || [])
    .filter((x) => !x.internal && x.family === 'IPv4' && !x.address.startsWith('169.254.'))
    .map((x) => ({ name, address: x.address })));
  return (candidates.find((c) => !virtual.test(c.name)) || candidates[0])?.address;
}

/** Returns the ALSA capture devices listed in /proc/asound/cards and /proc/asound/pcm as [{ id, name, inputs }]. */
function parseAlsaDevices(cards, pcm, streamInfo = () => '') {
  const names = {};
  for (const m of cards.matchAll(/^\s*(\d+) \[(\S+)\s*\]: .* - (.+)$/gm)) names[Number(m[1])] = { id: m[2], name: m[3].trim() };
  const devices = [];
  for (const m of pcm.matchAll(/^(\d+)-(\d+): ([^:]*?) :.*capture \d+/gm)) {
    const card = names[Number(m[1])];
    if (!card) continue;
    const dev = Number(m[2]);
    const inputs = Number(/Capture:[\s\S]*?Channels: (\d+)/.exec(streamInfo(Number(m[1]), dev))?.[1]) || 2;
    devices.push({ id: `plughw:CARD=${card.id},DEV=${dev}`, name: `${card.name} – ${m[3].trim()}`, inputs });
  }
  return devices;
}

/** Returns the audio device names from the output of `ffmpeg -list_devices true` (dshow or avfoundation). */
function parseDeviceNames(output) {
  const dshow = [...output.matchAll(/"(.+)" \(audio\)/g)].map((m) => m[1]);
  if (dshow.length) return dshow;
  const section = output.split('AVFoundation audio devices:')[1] || '';
  return [...section.matchAll(/\] \[\d+\] (.+)$/gm)].map((m) => m[1].trim());
}

/** Returns the highest channel count named in ffmpeg device options or stream info (default 2). */
function parseChannelCount(output) {
  const counts = [...output.matchAll(/ch=\s*(\d+)|Audio: .*?Hz, (?:(\d+) channels|(mono)|(stereo))/g)]
    .map((m) => Number(m[1] || m[2]) || (m[3] ? 1 : 2));
  return counts.length ? Math.max(...counts) : 2;
}

/**
 * Returns the ffmpeg arguments that capture one device and send each output as Opus RTP to a local port.
 * outputs: [{ input, port, rtpPort, rtcpPort, ssrc }] where input is 1-based (mono) or 0 (inputs 1+2 as stereo).
 * A separate branch prints the peak level of every input ten times per second to stdout.
 */
function captureArgs(device, inputs, outputs, source = captureSource(device, inputs)) {
  // Device timestamps jitter (DirectShow); RTP timestamps must follow the sample count or playback stutters.
  const filters = [`[0:a]aresample=48000,asetpts=N/SR/TB,asplit=${outputs.length + 1}${outputs.map((_, i) => `[s${i}]`).join('')}[meter]`,
    ...outputs.map(({ input }, i) => `[s${i}]${input ? `pan=mono|c0=c${input - 1}` : 'pan=stereo|c0=c0|c1=c1'}[o${i}]`),
    '[meter]asetnsamples=n=4800,astats=metadata=1:reset=1:measure_perchannel=Peak_level:measure_overall=none,ametadata=mode=print:file=-:direct=1,anullsink'];
  return ['-hide_banner', '-nostdin', '-loglevel', 'error', '-fflags', 'nobuffer', '-flags', 'low_delay', '-probesize', '32', '-analyzeduration', '0',
    ...source, '-filter_complex', filters.join(';'),
    ...outputs.flatMap(({ input, port, rtpPort, rtcpPort, ssrc }, i) => ['-map', `[o${i}]`, '-ar', 48000,
      '-c:a', 'libopus', '-application', 'lowdelay', '-frame_duration', 10, '-b:a', input ? '64k' : '128k',
      '-payload_type', CAPTURE_PAYLOAD_TYPE, '-ssrc', ssrc, '-rtpflags', 'skip_rtcp',
      '-f', 'rtp', `rtp://127.0.0.1:${port}?localrtpport=${rtpPort}&localrtcpport=${rtcpPort}&pkt_size=1200`]),
  ].map(String);
}

function peakToLevel(db) {
  const value = (Number(db) + 50) / 50;
  return Number.isFinite(value) ? Math.round(Math.min(1, Math.max(0, value)) * 100) / 100 : 0;
}

function captureSource(device, inputs, platform = process.platform) {
  if (platform === 'linux') return ['-f', 'alsa', '-channels', inputs, '-sample_rate', 48000, '-i', device];
  if (platform === 'win32') return ['-f', 'dshow', '-audio_buffer_size', 10, '-channels', inputs, '-i', `audio=${device}`];
  if (platform === 'darwin') return ['-f', 'avfoundation', '-i', `:${device}`];
  throw new Error('capture_unsupported');
}

/** Lists the audio inputs of this computer as [{ id, name, inputs }]; throws ffmpeg_missing without ffmpeg. */
async function listCaptureDevices(ffmpeg, platform = process.platform) {
  const run = (args) => new Promise((resolve, reject) => execFile(ffmpeg, ['-hide_banner', ...args], { timeout: 5000, windowsHide: true },
    (err, stdout, stderr) => (err?.code === 'ENOENT' ? reject(new Error('ffmpeg_missing')) : resolve(`${stdout}${stderr}`))));
  if (platform === 'linux') {
    await run(['-version']);
    const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
    return parseAlsaDevices(read('/proc/asound/cards'), read('/proc/asound/pcm'), (card, dev) => read(`/proc/asound/card${card}/stream${dev}`));
  }
  const format = platform === 'win32' ? 'dshow' : 'avfoundation';
  const names = parseDeviceNames(await run(['-f', format, '-list_devices', 'true', '-i', platform === 'win32' ? 'dummy' : '']));
  return Promise.all(names.map(async (name) => {
    const probe = platform === 'win32' ? ['-f', 'dshow', '-list_options', 'true', '-i', `audio=${name}`] : ['-f', 'avfoundation', '-i', `:${name}`, '-t', '0.1', '-f', 'null', '-'];
    return { id: name, name, inputs: parseChannelCount(await run(probe)) };
  }));
}

async function freeUdpPorts(count) {
  const sockets = await Promise.all(Array.from({ length: count }, () => new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', () => resolve(socket));
  })));
  const ports = sockets.map((s) => s.address().port);
  sockets.forEach((s) => s.close());
  return ports;
}

/**
 * Starts the streaming server and resolves with { server, close } once it listens.
 * Options: port, host, rtcPort, announcedIp, dataDir, ffmpeg (path), listDevices and captureSource (replace the
 * device listing and the ffmpeg input arguments, e.g. for tests).
 */
async function start({
  port = Number(process.env.PORT) || 80,
  host = process.env.HOST || '0.0.0.0',
  rtcPort = Number(process.env.RTC_PORT) || 10000,
  announcedIp = process.env.IP,
  dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data'),
  ffmpeg = process.env.FFMPEG || 'ffmpeg',
  listDevices = () => listCaptureDevices(ffmpeg),
  captureSource: sourceArgs = captureSource,
} = {}) {
  // At boot the service may start before the network has an address.
  for (let i = 0; !announcedIp && i < 30; i++) {
    announcedIp = detectIp();
    if (!announcedIp) await new Promise((r) => setTimeout(r, 2000));
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const configFile = path.join(dataDir, 'config.json');
  const statsFile = path.join(dataDir, 'stats.json');
  const config = { ...defaultConfig(), ...readJson(configFile, {}) };
  const stats = readJson(statsFile, { days: {} });
  const saveConfig = () => writeJson(configFile, config);
  if (!fs.existsSync(configFile)) saveConfig();
  if (!announcedIp) console.warn('No network address found; listeners on other devices cannot connect. Start with IP=<address of this computer>.');

  // ---- mediasoup ----
  const worker = await mediasoup.createWorker({ logLevel: 'warn' });
  worker.on('died', () => {
    console.error('mediasoup worker died, exiting.');
    process.exit(1);
  });
  const listenInfo = { ip: '0.0.0.0', announcedAddress: announcedIp || '127.0.0.1', port: rtcPort };
  const webRtcServer = await worker.createWebRtcServer({
    listenInfos: [{ ...listenInfo, protocol: 'udp' }, { ...listenInfo, protocol: 'tcp' }],
  });
  const router = await worker.createRouter({ mediaCodecs: MEDIA_CODECS });

  async function createTransport(socket) {
    const transport = await router.createWebRtcTransport({
      webRtcServer,
      enableUdp: true,
      enableTcp: true,
      preferUdp: true,
      initialAvailableOutgoingBitrate: 1000000,
    });
    socket.data.transports.set(transport.id, transport);
    transport.observer.on('close', () => socket.data.transports.delete(transport.id));
    return {
      transport,
      params: {
        id: transport.id,
        iceParameters: transport.iceParameters,
        iceCandidates: transport.iceCandidates,
        dtlsParameters: transport.dtlsParameters,
      },
    };
  }

  const live = new Map();
  const listeners = new Map();
  const findChannel = (id) => config.channels.find((c) => c.id === id);
  const listenerCount = (id) => listeners.get(id)?.size || 0;
  const loginFailures = new Map();
  const whepSessions = new Map();
  const consumerCount = (id) => [...whepSessions.values()].filter((s) => s.channelId === id).length;

  // ---- HTTP ----
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' data:; connect-src 'self' ws: wss:",
    });
    next();
  });
  // ---- interface for external consumers (off without API keys) ----
  const apiRequests = new Map();
  const apiFailures = new Map();
  // Counts a hit for key within the current minute and returns whether the limit is exceeded.
  const exceeded = (map, key, limit, count = true) => {
    const now = Date.now();
    for (const [k, entry] of map) if (entry.until <= now) map.delete(k);
    const entry = map.get(key) || { count: 0, until: now + 60000 };
    if (count) map.set(key, Object.assign(entry, { count: entry.count + 1 }));
    return entry.count > limit;
  };
  app.use(['/api/v1', '/whep'], async (req, res, next) => {
    if (!config.apiKeys.length) return res.sendStatus(404);
    const client = req.socket.remoteAddress;
    // Keys are checked with scrypt, so a client with too many wrong keys is refused before the check.
    if (exceeded(apiRequests, client, API_REQUESTS_PER_MINUTE) || exceeded(apiFailures, client, API_FAILURES_PER_MINUTE - 1, false)) {
      return res.set('Retry-After', '60').sendStatus(429);
    }
    const [scheme, key] = (req.get('authorization') || '').split(' ');
    req.apiKey = /^bearer$/i.test(scheme) ? await findApiKey(config.apiKeys, key) : null;
    if (req.apiKey) return next();
    exceeded(apiFailures, client, API_FAILURES_PER_MINUTE);
    return res.set('WWW-Authenticate', 'Bearer').sendStatus(401);
  });

  app.get('/api/v1/channels', (req, res) => {
    try {
      res.json(pageChannels(publicChannels(), req.query));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/whep/:channelId', express.text({ type: 'application/sdp', limit: '64kb' }), async (req, res) => {
    if (!req.is('application/sdp')) return res.sendStatus(415);
    const { channelId } = req.params;
    if (!findChannel(channelId)) return res.sendStatus(404);
    const producer = live.get(channelId)?.producer;
    if (!producer) return res.sendStatus(409);
    if (whepSessions.size >= MAX_WHEP_SESSIONS) return res.set('Retry-After', '10').sendStatus(503);
    let offer;
    try {
      offer = parseOffer(req.body);
    } catch {
      return res.status(400).type('text/plain').send('invalid_sdp');
    }
    const { payloadType } = offer.media[offer.audio].opus;
    const rtpCapabilities = { codecs: [{ kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2, preferredPayloadType: payloadType, rtcpFeedback: [] }], headerExtensions: [] };
    if (!router.canConsume({ producerId: producer.id, rtpCapabilities })) return res.status(400).type('text/plain').send('cannot_consume');
    const transport = await router.createWebRtcTransport({ webRtcServer, enableUdp: true, enableTcp: true, preferUdp: true });
    const session = { id: crypto.randomBytes(16).toString('hex'), channelId, keyId: req.apiKey.id, transport };
    let consumer;
    try {
      await transport.connect({ dtlsParameters: { role: offer.setup === 'passive' ? 'server' : 'client', fingerprints: offer.fingerprints } });
      consumer = await transport.consume({ producerId: producer.id, rtpCapabilities });
      consumer.on('producerclose', () => closeSession(session));
    } catch (err) {
      transport.close();
      console.error('WHEP session failed:', err.message);
      return res.status(400).type('text/plain').send('invalid_sdp');
    }
    if (live.get(channelId)?.producer !== producer || !config.apiKeys.includes(req.apiKey)) {
      transport.close();
      return res.sendStatus(409);
    }
    whepSessions.set(session.id, session);
    transport.observer.on('close', () => closeSession(session));
    transport.on('icestatechange', (state) => state === 'disconnected' && closeSession(session));
    transport.on('dtlsstatechange', (state) => ['failed', 'closed'].includes(state) && closeSession(session));
    session.timer = setTimeout(() => transport.dtlsState !== 'connected' && closeSession(session), WHEP_CONNECT_MS);
    pushAdminState();
    res.status(201).type('application/sdp').set('Location', `/whep/${encodeURIComponent(channelId)}/${session.id}`)
      .send(buildAnswer(offer, transport, consumer));
  });

  const ownSession = (req) => {
    const session = whepSessions.get(req.params.sessionId);
    return session?.channelId === req.params.channelId && session.keyId === req.apiKey.id ? session : null;
  };
  app.delete('/whep/:channelId/:sessionId', (req, res) => {
    const session = ownSession(req);
    if (!session) return res.sendStatus(404);
    closeSession(session);
    return res.sendStatus(200);
  });
  app.patch('/whep/:channelId/:sessionId', (req, res) => res.status(ownSession(req) ? 405 : 404).set('Allow', 'DELETE').end());
  // Errors of the interface (e.g. a body above 64 kB) are answered with their status only, never with a stack trace.
  app.use(['/api/v1', '/whep'], (err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (!err.status) console.error('External consumer request failed:', err.message);
    return res.sendStatus(err.status || 500);
  });

  function closeSession(session) {
    if (whepSessions.get(session.id) !== session) return;
    whepSessions.delete(session.id);
    clearTimeout(session.timer);
    session.transport.close();
    pushAdminState();
  }

  app.get('/stats.html', (req, res) => res.redirect('/publish.html#stats'));
  app.get('/admin', (req, res) => res.redirect('/publish.html'));
  app.use(express.static(path.join(__dirname, '..', 'app')));
  app.use('/scripts/socket.io/client-dist', express.static(path.join(require.resolve('socket.io/package.json'), '..', 'client-dist')));

  const server = http.createServer(app);
  const io = new Server(server, { serveClient: false });

  const publicChannels = () => config.channels.map(({ id, name, language }) => ({ id, name, language, live: live.has(id) }));
  const captureState = (channelId) => {
    const group = devices.get(live.get(channelId)?.device);
    const output = group?.channels.get(channelId);
    return output ? { device: group.id, input: output.input, error: group.error } : null;
  };
  const adminState = () => ({
    title: config.title,
    passwordSet: !!config.auth,
    languages: LANGUAGES,
    addresses: announcedIp && !announcedIp.startsWith('127.') ? [`http://${announcedIp}${port === 80 ? '' : `:${port}`}`] : [],
    channels: config.channels.map((c) => ({ ...c, live: live.has(c.id), publisher: live.get(c.id)?.socketId || null, capture: captureState(c.id), listeners: listenerCount(c.id), consumers: consumerCount(c.id) })),
    apiKeys: config.apiKeys.map(({ id, name, created }) => ({ id, name, created, consumers: [...whepSessions.values()].filter((s) => s.keyId === id).length })),
  });
  const broadcastChannels = () => {
    io.emit('channels', { title: config.title, channels: publicChannels() });
    pushAdminState();
  };
  let adminTimer = null;
  function pushAdminState() {
    adminTimer = adminTimer || setTimeout(() => {
      adminTimer = null;
      io.to('admins').emit('admin:state', adminState());
    }, 300);
  }

  function stopPublishing(channelId) {
    const entry = live.get(channelId);
    if (!entry) return;
    live.delete(channelId);
    entry.transport.close();
    broadcastChannels();
  }

  // ---- server-side capture: one ffmpeg process per device sends one Opus RTP stream per channel ----
  const devices = new Map();
  let deviceList = null;
  const captureDevices = () => {
    if (!deviceList || deviceList.time < Date.now() - 5000) deviceList = { time: Date.now(), list: listDevices() };
    return deviceList.list;
  };

  function runDevice(group) {
    clearTimeout(group.timer);
    group.queue = group.queue.then(async () => {
      if (group.proc) {
        const old = group.proc;
        group.proc = null;
        old.kill();
        await old.done;
      }
      if (!group.channels.size) {
        if (devices.get(group.id) === group) devices.delete(group.id);
        return;
      }
      const proc = spawn(ffmpeg, captureArgs(group.id, group.inputs, [...group.channels.values()], sourceArgs(group.id, group.inputs)),
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      group.proc = proc;
      let log = '';
      let meter = '';
      proc.stderr.on('data', (chunk) => { log = (log + chunk).slice(-1000); });
      proc.stdout.on('data', (chunk) => {
        const lines = (meter + chunk).split('\n');
        meter = lines.pop();
        for (const line of lines) {
          const m = /astats\.(\d+)\.Peak_level=(\S+)/.exec(line);
          if (m) group.levels[m[1] - 1] = peakToLevel(m[2]);
        }
      });
      proc.on('error', (err) => { log = err.code === 'ENOENT' ? 'ffmpeg_missing' : err.message; });
      proc.done = new Promise((resolve) => proc.on('close', resolve));
      setTimeout(() => {
        if (group.proc === proc && group.error) {
          group.error = null;
          pushAdminState();
        }
      }, 1000);
      proc.done.then(async (code) => {
        group.levels = [];
        if (group.proc !== proc) return;
        group.proc = null;
        group.error = log.trim().split(/\r?\n/).pop() || `ffmpeg exited with code ${code}`;
        console.error(`Capture from ${group.id} stopped: ${group.error}`);
        pushAdminState();
        if (/bind failed|address already in use/i.test(log)) await renewOutputs(group).catch((err) => console.error('Could not renew capture ports:', err.message));
        if (devices.get(group.id) === group) group.timer = setTimeout(() => runDevice(group), CAPTURE_RETRY_MS);
      });
    }).catch((err) => console.error(`Capture from ${group.id} failed:`, err.message));
  }

  async function openOutput(input) {
    const transport = await router.createPlainTransport({ listenInfo: { protocol: 'udp', ip: '127.0.0.1' }, rtcpMux: true, comedia: false });
    try {
      // ffmpeg sends from fixed local ports, so a restarted process reaches the same transport.
      const [rtpPort, rtcpPort] = await freeUdpPorts(2);
      await transport.connect({ ip: '127.0.0.1', port: rtpPort });
      const ssrc = crypto.randomInt(1, 2 ** 31);
      const producer = await transport.produce({
        kind: 'audio',
        rtpParameters: { codecs: [{ mimeType: 'audio/opus', clockRate: 48000, channels: 2, payloadType: CAPTURE_PAYLOAD_TYPE }], encodings: [{ ssrc }] },
      });
      return { input, port: transport.tuple.localPort, rtpPort, rtcpPort, ssrc, transport, producer };
    } catch (err) {
      transport.close();
      throw err;
    }
  }

  function attachOutput(channelId, group, output) {
    const { transport, producer } = output;
    live.set(channelId, { producer, transport, socketId: null, device: group.id });
    group.channels.set(channelId, output);
    transport.observer.on('close', () => {
      if (live.get(channelId)?.producer === producer) stopPublishing(channelId);
      if (group.channels.get(channelId) !== output) return;
      group.channels.delete(channelId);
      runDevice(group);
    });
  }

  // Another program took a source port before ffmpeg could bind it: every channel of the device gets new ports.
  async function renewOutputs(group) {
    for (const [channelId, old] of group.channels) {
      const output = await openOutput(old.input);
      if (group.channels.get(channelId) !== old) {
        output.transport.close();
        continue;
      }
      attachOutput(channelId, group, output);
      old.transport.close();
    }
    broadcastChannels();
  }

  async function startCapture(channelId, device, input) {
    const output = await openOutput(input);
    if (live.has(channelId) || !findChannel(channelId)) {
      output.transport.close();
      throw new Error('already_live');
    }
    const group = devices.get(device.id) || { id: device.id, inputs: device.inputs, channels: new Map(), proc: null, timer: null, error: null, levels: [], queue: Promise.resolve() };
    devices.set(device.id, group);
    attachOutput(channelId, group, output);
    runDevice(group);
    broadcastChannels();
  }

  function stopListening(socket) {
    const { channelId, recvTransport } = socket.data;
    if (recvTransport) recvTransport.close();
    socket.data.recvTransport = null;
    socket.data.channelId = null;
    if (channelId && listeners.get(channelId)?.delete(socket.id)) {
      socket.leave(`ch:${channelId}`);
      pushAdminState();
    }
  }

  async function consume(socket, rtpCapabilities) {
    const transport = socket.data.recvTransport;
    const producer = live.get(socket.data.channelId)?.producer;
    if (!transport || !producer) return { producerId: null };
    if (!router.canConsume({ producerId: producer.id, rtpCapabilities })) throw new Error('cannot_consume');
    socket.data.consumer?.close();
    const consumer = socket.data.consumer = await transport.consume({ producerId: producer.id, rtpCapabilities });
    consumer.on('producerclose', () => socket.emit('consumerClosed', { channelId: socket.data.channelId }));
    return { producerId: producer.id, id: consumer.id, kind: consumer.kind, rtpParameters: consumer.rtpParameters };
  }

  io.on('connection', (socket) => {
    socket.data.transports = new Map();
    socket.data.admin = !config.auth || verifyToken(config.auth, socket.handshake.auth?.token);
    socket.emit('channels', { title: config.title, channels: publicChannels() });

    const on = (event, handler, { admin = false } = {}) => {
      socket.on(event, async (data, callback) => {
        const reply = typeof callback === 'function' ? callback : () => {};
        try {
          if (admin && !socket.data.admin) throw new Error('not_logged_in');
          reply(null, await handler(data || {}));
        } catch (err) {
          console.error(`${event} failed:`, err.message);
          reply(err.message || 'error');
        }
      });
    };

    on('getRouterRtpCapabilities', () => router.rtpCapabilities);

    on('connectTransport', async ({ transportId, dtlsParameters }) => {
      const transport = socket.data.transports.get(transportId);
      if (!transport) throw new Error('unknown_transport');
      await transport.connect({ dtlsParameters });
      return {};
    });

    // ---- listener ----
    on('listen', async ({ channelId }) => {
      if (!findChannel(channelId)) throw new Error('channel_not_found');
      stopListening(socket);
      const { transport, params } = await createTransport(socket);
      socket.data.recvTransport = transport;
      socket.data.channelId = channelId;
      if (!listeners.has(channelId)) listeners.set(channelId, new Set());
      listeners.get(channelId).add(socket.id);
      socket.join(`ch:${channelId}`);
      pushAdminState();
      return params;
    });
    on('consume', ({ rtpCapabilities }) => consume(socket, rtpCapabilities));
    on('stopListening', () => stopListening(socket));

    // ---- admin ----
    on('admin:login', async ({ password }) => {
      if (!config.auth) return { token: null };
      const client = socket.handshake.address;
      const now = Date.now();
      for (const [key, entry] of loginFailures) if (entry.until <= now) loginFailures.delete(key);
      const attempts = loginFailures.get(client) || { count: 0, until: now + 60000 };
      if (attempts.count >= LOGIN_ATTEMPTS) throw new Error('too_many_attempts');
      attempts.count += 1;
      loginFailures.set(client, attempts);
      if (!(await verifyPassword(password, config.auth.hash))) {
        await new Promise((r) => setTimeout(r, 1000));
        throw new Error('wrong_password');
      }
      loginFailures.delete(client);
      socket.data.admin = true;
      socket.join('admins');
      socket.emit('admin:state', adminState());
      return { token: signToken(config.auth.secret, Date.now() + SESSION_DAYS * 86400000) };
    });
    on('admin:state', () => {
      socket.join('admins');
      return adminState();
    }, { admin: true });
    on('admin:saveChannel', ({ id, ...data }) => {
      const values = validateChannel(data);
      const channel = id ? findChannel(id) : { id: newId() };
      if (!channel) throw new Error('channel_not_found');
      Object.assign(channel, values);
      if (!id) config.channels.push(channel);
      saveConfig();
      broadcastChannels();
      return channel;
    }, { admin: true });
    on('admin:deleteChannel', ({ id }) => {
      if (!findChannel(id)) throw new Error('channel_not_found');
      stopPublishing(id);
      config.channels = config.channels.filter((c) => c.id !== id);
      saveConfig();
      for (const socketId of listeners.get(id) || []) {
        const s = io.sockets.sockets.get(socketId);
        if (s) stopListening(s);
      }
      listeners.delete(id);
      broadcastChannels();
      return {};
    }, { admin: true });
    on('admin:setTitle', ({ title }) => {
      title = typeof title === 'string' ? title.trim() : '';
      if (title.length > MAX_NAME_LENGTH) throw new Error('invalid_title');
      config.title = title;
      saveConfig();
      broadcastChannels();
      return {};
    }, { admin: true });
    on('admin:setPassword', async ({ password }) => {
      if (password && (typeof password !== 'string' || password.length < 4)) throw new Error('password_too_short');
      config.auth = password ? { hash: await hashPassword(password), secret: crypto.randomBytes(32).toString('hex') } : null;
      saveConfig();
      if (config.auth) {
        for (const other of io.sockets.sockets.values()) {
          if (other === socket) continue;
          other.data.admin = false;
          other.leave('admins');
          other.emit('admin:loggedOut');
        }
      }
      pushAdminState();
      return { token: config.auth ? signToken(config.auth.secret, Date.now() + SESSION_DAYS * 86400000) : null };
    }, { admin: true });
    on('admin:publish', async ({ channelId }) => {
      if (!findChannel(channelId)) throw new Error('channel_not_found');
      if (live.has(channelId)) throw new Error('already_live');
      for (const old of socket.data.transports.values()) if (old.appData.channelId === channelId) old.close();
      const { transport, params } = await createTransport(socket);
      transport.appData.channelId = channelId;
      return params;
    }, { admin: true });
    on('admin:produce', async ({ transportId, kind, rtpParameters }) => {
      const transport = socket.data.transports.get(transportId);
      const channelId = transport?.appData.channelId;
      if (!channelId || !findChannel(channelId)) throw new Error('unknown_transport');
      if (kind !== 'audio') throw new Error('audio_only');
      if (live.has(channelId)) throw new Error('already_live');
      const producer = await transport.produce({ kind, rtpParameters });
      live.set(channelId, { producer, transport, socketId: socket.id });
      transport.observer.on('close', () => {
        if (live.get(channelId)?.producer === producer) stopPublishing(channelId);
      });
      broadcastChannels();
      return { id: producer.id };
    }, { admin: true });
    on('admin:devices', async () => ({ devices: await captureDevices() }), { admin: true });
    on('admin:startCapture', async ({ channelId, device: deviceId, input }) => {
      const channel = findChannel(channelId);
      if (!channel) throw new Error('channel_not_found');
      if (live.has(channelId)) throw new Error('already_live');
      const device = (await captureDevices()).find((d) => d.id === deviceId);
      if (!device || !Number.isInteger(input) || input < 0 || input > device.inputs || (input === 0 && device.inputs < 2)) throw new Error('device_not_found');
      await startCapture(channelId, device, input);
      channel.source = { device: device.id, input, inputs: device.inputs, live: true };
      saveConfig();
      return {};
    }, { admin: true });
    on('admin:stopPublish', ({ channelId }) => {
      const entry = live.get(channelId);
      if (entry?.socketId !== socket.id && !entry?.device) throw new Error('not_publisher');
      stopPublishing(channelId);
      const channel = findChannel(channelId);
      if (entry.device && channel?.source?.live) {
        channel.source.live = false;
        saveConfig();
      }
      return {};
    }, { admin: true });
    on('admin:reload', ({ channelId }) => {
      io.to(`ch:${channelId}`).emit('reloadPage');
      return {};
    }, { admin: true });
    on('admin:createApiKey', async ({ name }) => {
      const { key, entry } = await createApiKey(name);
      config.apiKeys.push(entry);
      saveConfig();
      pushAdminState();
      return { key };
    }, { admin: true });
    on('admin:revokeApiKey', ({ id }) => {
      if (!config.apiKeys.some((k) => k.id === id)) throw new Error('key_not_found');
      config.apiKeys = config.apiKeys.filter((k) => k.id !== id);
      saveConfig();
      for (const session of whepSessions.values()) if (session.keyId === id) closeSession(session);
      pushAdminState();
      return {};
    }, { admin: true });
    on('admin:stats', ({ channelId, days }) => summarizeStats(stats, channelId || '*', Math.min(Math.max(Number(days) || 90, 1), STATS_KEEP_DAYS)), { admin: true });

    socket.on('disconnect', () => {
      stopListening(socket);
      for (const transport of socket.data.transports.values()) transport.close();
    });
  });

  // ---- level meters of server captures, ten times per second ----
  const levelTimer = setInterval(() => {
    const levels = {};
    for (const group of devices.values()) {
      for (const [channelId, { input }] of group.channels) {
        levels[channelId] = input ? group.levels[input - 1] || 0 : Math.max(group.levels[0] || 0, group.levels[1] || 0);
      }
    }
    if (Object.keys(levels).length) io.to('admins').emit('admin:levels', levels);
  }, 100);

  // ---- statistics: one sample per minute for every live channel ----
  let statsDirty = false;
  const sampleTimer = setInterval(() => {
    const samples = config.channels.filter((c) => live.has(c.id)).map((c) => ({ id: c.id, name: c.name, count: listenerCount(c.id), external: consumerCount(c.id) }));
    if (!samples.length) return;
    addStatsSample(stats, dayKey(), samples);
    statsDirty = true;
  }, 60000);
  const saveStats = () => {
    if (!statsDirty) return;
    statsDirty = false;
    fs.promises.writeFile(`${statsFile}.tmp`, JSON.stringify(stats))
      .then(() => fs.promises.rename(`${statsFile}.tmp`, statsFile))
      .catch((err) => console.error('Could not save statistics:', err.message));
  };
  const saveTimer = setInterval(saveStats, 5 * 60000);

  // Server captures that were sending before a restart continue; a missing device is retried until it appears.
  for (const { id, source } of config.channels) {
    if (!source?.live) continue;
    startCapture(id, { id: source.device, inputs: source.inputs || 2 }, source.input)
      .catch((err) => console.error(`Could not resume capture of channel ${id}:`, err.message));
  }

  await new Promise((resolve) => server.listen(port, host, resolve));
  console.log(`Listening on http://${host}:${server.address().port}, media on ${announcedIp}:${rtcPort} (UDP/TCP)`);

  async function close() {
    clearInterval(sampleTimer);
    clearInterval(levelTimer);
    clearInterval(saveTimer);
    clearTimeout(adminTimer);
    for (const group of devices.values()) {
      group.channels.clear();
      clearTimeout(group.timer);
      const { proc } = group;
      group.proc = null;
      proc?.kill();
    }
    devices.clear();
    for (const session of whepSessions.values()) closeSession(session);
    if (statsDirty) writeJson(statsFile, stats);
    io.close();
    worker.close();
    await new Promise((resolve) => server.close(resolve));
  }
  return { server, close };
}

/** Prompts for a new admin password on the command line and stores it (empty input removes it). */
async function setPasswordCli(dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data')) {
  const readline = require('readline/promises');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const password = (await rl.question('Neues Admin-Passwort (leer lassen = kein Passwort): ')).trim();
  rl.close();
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'config.json');
  const config = { ...defaultConfig(), ...readJson(file, {}) };
  config.auth = password ? { hash: await hashPassword(password), secret: crypto.randomBytes(32).toString('hex') } : null;
  writeJson(file, config);
  console.log(password ? 'Passwort gespeichert. Bitte den Dienst neu starten.' : 'Passwort entfernt. Bitte den Dienst neu starten.');
}

module.exports = { start, detectIp, validateChannel, createApiKey, findApiKey, pageChannels, parseOffer, buildAnswer, parseAlsaDevices, parseDeviceNames, parseChannelCount, captureArgs, listCaptureDevices, addStatsSample, summarizeStats, dayKey, hashPassword, verifyPassword, signToken, verifyToken, LANGUAGES };

if (require.main === module) {
  if (process.argv.includes('--set-password')) {
    setPasswordCli().catch((err) => { console.error(err); process.exit(1); });
  } else {
    start().then(({ close }) => {
      const shutdown = () => close().finally(() => process.exit(0));
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    }).catch((err) => {
      console.error('Server start failed:', err);
      process.exit(1);
    });
  }
}
