// sabr_downloader.mjs - Advanced SABR/UMP downloader for Deno
const SABR_DOWNLOADER_VERSION = '2026-11-29-fix5';
// Architecture based on yt-sabr-cli (YouTube.js + GoogleVideo + WebPoMinter + VISIONOS)
// Run: deno run -A --node-modules-dir=none sabr_downloader.mjs <url_or_video_id> <output_path> [height] [--cookies path] [--proxy url]

import { Innertube, Platform, UniversalCache, Utils, YT, Constants } from 'npm:youtubei.js@^18.3.0';
import { SabrStream } from 'npm:googlevideo@^5.0.1/sabr-stream';
import { buildSabrFormat, base64ToU8 } from 'npm:googlevideo@^5.0.1/utils';
import { JSDOM } from 'npm:jsdom@^25.0.1';
import { BotGuardClient, getChallenge } from 'npm:bgutils-js@^4.0.3/botguard';
import { WebPoMinter } from 'npm:bgutils-js@^4.0.3/webpo';
import { USER_AGENT, buildURL, getHeaders } from 'npm:bgutils-js@^4.0.3/utils';

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

// Diagnostic + defensive fix: sanitize invalid bytes in protobuf writes.
// googlevideo@5.0.1 can produce SABR context values that @bufbuild/protobuf
// cannot encode (uint32 length undefined). Coerce to Uint8Array or drop.
function _sabrToU8(v) {
    if (v === undefined || v === null) return undefined;
    if (v instanceof Uint8Array) return v;
    if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    if (v instanceof ArrayBuffer) return new Uint8Array(v);
    if (Array.isArray(v)) {
        if (v.length === 0) return new Uint8Array(0);
        if (typeof v[0] === 'number') return Uint8Array.from(v);
        return undefined;
    }
    if (typeof v === 'string') {
        // base64/base64url (common for PO tokens/playback cookies)
        try {
            const b64 = v.replace(/-/g, '+').replace(/_/g, '/');
            const pad = b64.length % 4 ? '='.repeat(4 - (b64.length % 4)) : '';
            const bin = atob(b64 + pad);
            const out = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
            return out;
        } catch {}
        return undefined;
    }
    if (typeof v === 'object') {
        if (typeof v.length === 'number' && v.length >= 0) {
            try { return new Uint8Array(Array.from(v)); } catch {}
        }
        const keys = Object.keys(v);
        if (keys.length > 0 && keys.every((k) => /^\d+$/.test(k))) {
            const arr = keys.sort((a, b) => Number(a) - Number(b)).map((k) => v[k]);
            if (arr.every((n) => typeof n === 'number')) return Uint8Array.from(arr);
        }
    }
    return undefined;
}
try {
    const bwMod = await import('npm:@bufbuild/protobuf@^2.0.0/wire');
    const BW = bwMod.BinaryWriter;
    if (BW?.prototype?.bytes) {
        const _origBytes = BW.prototype.bytes;
        BW.prototype.bytes = function(value) {
            if (value === undefined || value === null) return this;
            let v = value;
            if (!(v instanceof Uint8Array)) {
                if (ArrayBuffer.isView(v)) v = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
                else if (v instanceof ArrayBuffer) v = new Uint8Array(v);
                else {
                    const coerced = _sabrToU8(v);
                    if (coerced) {
                        console.warn('[SABR:DIAG] coerced bytes value type=' + typeof value);
                        v = coerced;
                    } else {
                        console.error('[SABR:DIAG] dropping invalid bytes value', typeof value, value?.constructor?.name, new Error().stack.split('\n').slice(0,6).join('\n'));
                        return _origBytes.call(this, new Uint8Array(0));
                    }
                }
            }
            return _origBytes.call(this, v);
        };
    }
    if (BW?.prototype?.uint32) {
        const _origU32 = BW.prototype.uint32;
        BW.prototype.uint32 = function(value) {
            if (value === undefined || value === null || (typeof value === 'number' && !Number.isFinite(value))) {
                console.error('[SABR:DIAG] uint32 got', value, new Error().stack.split('\n').slice(0,6).join('\n'));
                return _origU32.call(this, 0);
            }
            return _origU32.call(this, value);
        };
    }
} catch (e) {
    console.warn('[SABR:DIAG] protobuf patch failed:', e?.message);
}

// Defensive: sanitize SabrStream SABR context bytes before protobuf encode.
// Prevents googlevideo@5.0.1/@bufbuild crashes on malformed SABR_CONTEXT_UPDATE values.
try {
    const _origBuild = SabrStream.prototype.buildRequestBody;
    if (typeof _origBuild === 'function') {
        SabrStream.prototype.buildRequestBody = function(...args) {
            try {
                if (this.sabrContextUpdates && typeof this.sabrContextUpdates.entries === 'function') {
                    for (const [k, ctx] of this.sabrContextUpdates.entries()) {
                        if (ctx && ctx.value !== undefined) {
                            const u8 = _sabrToU8(ctx.value);
                            if (u8 === undefined) {
                                console.warn('[SABR:DIAG] dropping bad sabrContext value for type', k, typeof ctx.value);
                                this.sabrContextUpdates.delete(k);
                            } else if (u8 !== ctx.value) {
                                ctx.value = u8;
                            }
                        }
                    }
                }
                if (this.proofOfOriginToken !== undefined) {
                    const u8 = _sabrToU8(this.proofOfOriginToken);
                    if (u8) this.proofOfOriginToken = u8;
                }
                if (this.nextRequestPolicy?.playbackCookie !== undefined) {
                    const u8 = _sabrToU8(this.nextRequestPolicy.playbackCookie);
                    if (u8) this.nextRequestPolicy.playbackCookie = u8;
                }
            } catch (e) {
                console.warn('[SABR:DIAG] buildRequestBody sanitize failed:', e?.message);
            }
            return _origBuild.apply(this, args);
        };
    }
} catch (e) {
    console.warn('[SABR:DIAG] SabrStream patch failed:', e?.message);
}

// ==========================================
// CLI args
// ==========================================
const rawArgs = (typeof Deno !== 'undefined' ? Deno.args : process.argv.slice(2));
function getArg(name) {
    const i = rawArgs.indexOf(name);
    if (i !== -1 && rawArgs[i + 1] && !rawArgs[i + 1].startsWith('--')) return rawArgs[i + 1];
    const eq = name + '=';
    const hit = rawArgs.find((a) => a.startsWith(eq));
    if (hit) return hit.slice(eq.length);
    return undefined;
}
const positional = rawArgs.filter((a, i) => {
    if (a.startsWith('--')) return false;
    const prev = rawArgs[i - 1];
    return prev !== '--cookies' && prev !== '--proxy';
});
const cookiesPath = getArg('--cookies');
const proxyUrl = getArg('--proxy');
if (proxyUrl && typeof Deno !== 'undefined' && Deno.createHttpClient) {
    try {
        const httpClient = Deno.createHttpClient({ proxy: { url: proxyUrl } });
        const _origFetch = globalThis.fetch;
        globalThis.fetch = (input, init = {}) => _origFetch(input, { ...init, client: httpClient });
        console.log(`[SABR] Deno HTTP proxy client enabled: ${proxyUrl}`);
    } catch (e) {
        console.warn(`[SABR] Failed to create Deno proxy client: ${e.message}`);
    }
}

function loadCookieHeader(filePath) {
    if (!filePath) return '';
    try {
        const txt = fs.readFileSync(filePath, 'utf8');
        const pairs = [];
        for (const line of txt.split(/\r?\n/)) {
            if (!line || line.startsWith('#')) continue;
            const parts = line.split('\t');
            if (parts.length < 7) continue;
            const domain = parts[0] || '';
            // Only include YouTube/Google cookies for this downloader
            if (!/(^|\.)youtube\.com$|(^|\.)google\.com$|(^|\.)googlevideo\.com$|(^|\.)youtu\.be$/.test(domain)) continue;
            const name = parts[5];
            const value = parts.slice(6).join('\t').trim();
            if (name) pairs.push(`${name}=${value}`);
        }
        return pairs.join('; ');
    } catch (e) {
        console.warn(`[SABR] Failed to read cookies: ${e.message}`);
        return '';
    }
}

const COOKIE_HEADER = loadCookieHeader(cookiesPath);

// ==========================================
// 1. Web PO / BotGuard Token Minter (jsdom + Canvas Stub)
// ==========================================
let minterPromise;

function installNodeDomGlobals(dom) {
    const globals = {
        yt: dom.window.yt,
        window: dom.window,
        document: dom.window.document,
        location: dom.window.location,
        origin: dom.window.origin
    };

    for (const [key, value] of Object.entries(globals)) {
        Object.defineProperty(globalThis, key, {
            value,
            configurable: true,
            writable: true
        });
    }

    try {
        Object.defineProperty(globalThis, 'navigator', {
            value: dom.window.navigator,
            configurable: true,
            writable: true
        });
    } catch {}
}

function installCanvasStub(window) {
    if (!window.HTMLCanvasElement) return;
    window.HTMLCanvasElement.prototype.getContext = function getContext(contextId) {
        if (contextId !== '2d') return null;
        return {
            fillRect() {}, clearRect() {}, putImageData() {}, setTransform() {}, drawImage() {},
            save() {}, fillText() {}, restore() {}, beginPath() {}, moveTo() {}, lineTo() {},
            closePath() {}, stroke() {}, translate() {}, scale() {}, rotate() {}, arc() {},
            fill() {}, transform() {}, rect() {}, clip() {}, createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
            getImageData: (_x, _y, width, height) => ({
                data: new Uint8ClampedArray(width * height * 4)
            }),
            measureText: () => ({ width: 0 })
        };
    };
}

const BGUTIL_POT_BASE_URL = (typeof process !== 'undefined' && process.env?.BGUTIL_POT_BASE_URL)
    || (typeof Deno !== 'undefined' && Deno.env?.get?.('BGUTIL_POT_BASE_URL'))
    || 'http://127.0.0.1:4416';

async function mintPoTokenViaBgutil(contentBinding, bypassCache = false) {
    const url = `${BGUTIL_POT_BASE_URL.replace(/\/+$/, '')}/get_pot`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    try {
        const resp = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                content_binding: contentBinding,
                bypass_cache: !!bypassCache,
                proxy: proxyUrl || undefined,
            }),
            signal: controller.signal,
        });
        if (!resp.ok) {
            const text = await resp.text().catch(() => '');
            throw new Error(`HTTP ${resp.status} ${text.slice(0, 200)}`);
        }
        const data = await resp.json();
        const token = data?.poToken || data?.po_token;
        if (!token) throw new Error('bgutil response missing poToken');
        console.log(`[SABR:PO] PO token obtained via bgutil HTTP (${url}, bypass_cache=${!!bypassCache})`);
        return token;
    } finally {
        clearTimeout(timeout);
    }
}

let bgClientPromise;

async function createWebPoMinter(videoId) {
    console.log('[SABR:PO] Initializing BotGuard WebPoMinter (bgutils-js v4)...');

    const dom = new JSDOM('<!DOCTYPE html><html lang="en"><head><title></title></head><body></body></html>', {
        url: 'https://www.youtube.com/',
        referrer: 'https://www.youtube.com/',
        userAgent: USER_AGENT
    });

    // globals for BotGuard VM
    Object.assign(globalThis, {
        window: dom.window,
        document: dom.window.document,
        location: dom.window.location,
        origin: dom.window.origin
    });
    try { Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true }); } catch {}
    installCanvasStub(dom.window);

    const requestKey = 'O43z0dpjhgX20SCx4KAo';
    const challenge = await getChallenge({ fetchFunction: globalThis.fetch, requestKey });

    const interpreterJavascript = challenge.interpreterJavascript?.privateDoNotAccessOrElseSafeScriptWrappedValue;
    if (interpreterJavascript) {
        new Function(interpreterJavascript)();
    } else if (challenge.interpreterUrl?.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue) {
        const url = challenge.interpreterUrl.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue;
        const resp = await fetch(`https:${url}`, { signal: AbortSignal.timeout(30_000) });
        if (!resp.ok) throw new Error(`Failed to download BotGuard interpreter: HTTP ${resp.status}`);
        const js = await resp.text();
        new Function(js)();
    } else {
        throw new Error('BotGuard interpreter not available');
    }

    const botGuardClient = await BotGuardClient.create({
        program: challenge.program,
        globalName: challenge.globalName,
        globalObject: globalThis
    });

    const webPoSignalOutput = [];
    const botguardResponse = await botGuardClient.snapshot({ webPoSignalOutput });

    const payload = [requestKey, botguardResponse];
    const integrityTokenResponse = await fetch(buildURL('GenerateIT', true), {
        method: 'POST',
        headers: getHeaders(),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(30_000)
    });
    if (!integrityTokenResponse.ok) {
        throw new Error(`GenerateIT failed: HTTP ${integrityTokenResponse.status}`);
    }
    const integrityTokenJson = await integrityTokenResponse.json();
    const [integrityToken, estimatedTtlSecs, mintRefreshThreshold, websafeFallbackToken] = integrityTokenJson;
    const integrityTokenData = { integrityToken, estimatedTtlSecs, mintRefreshThreshold, websafeFallbackToken };

    const minter = await WebPoMinter.create(integrityTokenData, webPoSignalOutput);
    console.log('✅ [SABR:PO] BotGuard WebPoMinter is ready!');

    // return an object with mint(videoId) returning websafe string for googlevideo
    return {
        async mint(contentBinding) {
            return await minter.mintAsWebsafeString(contentBinding);
        }
    };
}

export async function getWebPoMinter(forceRefresh = false, videoId) {
    if (forceRefresh) minterPromise = undefined;
    if (!minterPromise) {
        const p = createWebPoMinter(videoId);
        minterPromise = p;
        p.catch(() => { if (minterPromise === p) minterPromise = undefined; });
    }
    return minterPromise;
}

// ==========================================
// 2. YouTube Client & Player
// ==========================================
let ytClientPromise;

export function extractVideoId(input) {
    const value = String(input ?? '').trim();
    if (/^[a-zA-Z0-9_-]{11}$/.test(value)) return value;

    const match = value.match(/(?:v=|\/|youtu\.be\/|embed\/|shorts\/)([a-zA-Z0-9_-]{11})/);
    if (match) return match[1];
    throw new Error('Failed to extract an 11-character video ID.');
}

async function getYouTubeClient() {
    if (!ytClientPromise) {
        Platform.shim.eval = async (data, env = {}) => {
            const names = Object.keys(env);
            const values = names.map((name) => env[name]);
            return new Function(...names, data.output)(...values);
        };

        const opts = {
            cache: new UniversalCache(false),
            generate_session_locally: true
        };
        if (COOKIE_HEADER) opts.cookie = COOKIE_HEADER;
        ytClientPromise = Innertube.create(opts);
    }
    return ytClientPromise;
}

const CLIENT_VERSIONS = {
    VISIONOS: '0.1',
    TV_EMBEDDED: '2.0',
    WEB: undefined,
    MWEB: '2.20260301.00.00'
};

async function makePlayerRequest(innertube, videoId, reloadPlaybackContext, clientType = 'WEB') {
    const playbackContext = {
        contentPlaybackContext: {
            vis: 0,
            splay: false,
            signatureTimestamp: innertube.session.player?.signature_timestamp
        }
    };

    if (reloadPlaybackContext) {
        playbackContext.adPlaybackContext = { pyv: true };
        playbackContext.reloadPlaybackContext = reloadPlaybackContext;
    }

    const response = await innertube.actions.execute('/player', {
        videoId,
        contentCheckOk: true,
        racyCheckOk: true,
        client: clientType,
        playbackContext
    });

    return new YT.VideoInfo(
        [response],
        innertube.actions,
        Utils.generateRandomString(16)
    );
}

function clientInfoFor(clientType, innertube) {
    const clientNameMap = {
        ...Constants.CLIENT_NAME_IDS,
        TV_EMBEDDED: '85',
    };
    const clientName = clientNameMap?.[clientType] ?? Constants.CLIENT_NAME_IDS?.WEB ?? 1;
    let clientVersion = CLIENT_VERSIONS[clientType] || innertube.session.context.client.clientVersion;
    if (!clientVersion) clientVersion = '2.20260301.00.00';
    return { clientName: Number(clientName), clientVersion: String(clientVersion) };
}

// ==========================================
// 3. Format selection
// ==========================================
function chooseVideoFormat(formats, maxHeight) {
    let candidates = formats.filter((format) => format.hasVideo && !format.hasAudio);
    if (!candidates.length) candidates = formats.filter((format) => format.hasVideo);
    if (!candidates.length) return undefined;

    const withinLimit = Number.isFinite(maxHeight)
        ? candidates.filter((format) => Number(format.height ?? 0) <= maxHeight)
        : candidates;
    if (withinLimit.length) candidates = withinLimit;

    candidates.sort((a, b) => {
        const byHeight = Number(b.height ?? 0) - Number(a.height ?? 0);
        const byFps = Number(b.fps ?? 0) - Number(a.fps ?? 0);
        const byBitrate = Number(b.bitrate ?? 0) - Number(a.bitrate ?? 0);
        const mp4Bias = Number(/mp4/i.test(b.mimeType ?? '')) - Number(/mp4/i.test(a.mimeType ?? ''));
        return byHeight || byFps || byBitrate || mp4Bias;
    });
    return candidates[0];
}

function chooseAudioFormat(formats) {
    let candidates = formats.filter((format) => format.hasAudio && !format.hasVideo);
    if (!candidates.length) candidates = formats.filter((format) => format.hasAudio);
    candidates.sort((a, b) => {
        const drcBias = Number(Boolean(a.isDrc)) - Number(Boolean(b.isDrc));
        const byBitrate = Number(b.bitrate ?? 0) - Number(a.bitrate ?? 0);
        const mp4Bias = Number(/mp4/i.test(b.mimeType ?? '')) - Number(/mp4/i.test(a.mimeType ?? ''));
        return drcBias || byBitrate || mp4Bias;
    });
    return candidates[0];
}

// ==========================================
// 4. Streams to files and FFmpeg
// ==========================================
async function streamToFile(readableStream, filePath, onProgress) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const writer = fs.createWriteStream(filePath);
    const reader = readableStream.getReader();
    let downloadedBytes = 0;

    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value) {
                const ok = writer.write(value);
                downloadedBytes += value.length;
                if (onProgress) onProgress(downloadedBytes);
                if (!ok) await once(writer, 'drain');
            }
        }
    } finally {
        reader.releaseLock();
        writer.end();
        await once(writer, 'finish');
    }
    return downloadedBytes;
}

function mergeFiles(videoPath, audioPath, outputPath) {
    return new Promise((resolve, reject) => {
        const ffmpeg = spawn('ffmpeg', [
            '-y',
            '-i', videoPath,
            '-i', audioPath,
            '-c', 'copy',
            '-movflags', '+faststart',
            outputPath
        ], { stdio: 'inherit' });

        ffmpeg.on('close', code => {
            if (code === 0) resolve();
            else reject(new Error(`FFmpeg exited with code ${code}`));
        });
        ffmpeg.on('error', reject);
    });
}

// ==========================================
// 5. Main SABR download function
// ==========================================
async function downloadViaSabr(rawInput, outputPath, targetHeight = 1080) {
    const videoId = extractVideoId(rawInput);
    console.log(`[SABR] Starting download for videoId: ${videoId} (target quality: ${targetHeight}p)`);
    if (COOKIE_HEADER) console.log('[SABR] Cookies: enabled');
    if (proxyUrl) console.log(`[SABR] Proxy: ${proxyUrl}`);

    const innertube = await getYouTubeClient();

    let lastErr;
    const clientCandidates = ['VISIONOS', 'WEB', 'TV_EMBEDDED', 'MWEB'];
    for (const clientType of clientCandidates) {
        for (let attempt = 1; attempt <= 2; attempt++) {
            try {
                console.log(`[SABR] Trying client ${clientType}${attempt > 1 ? ' (retry after PO/minter refresh)' : ''}...`);
                await downloadWithClient(innertube, videoId, outputPath, targetHeight, clientType);
                return;
            } catch (e) {
                lastErr = e;
                const msg = e?.message || String(e);
                console.warn(`[SABR] Client ${clientType} failed: ${msg}`);
                const attestationLike = /attestation|po token|protection|sabr/i.test(msg);
                if (attestationLike) {
                    minterPromise = undefined;
                    if (attempt < 2) {
                        console.log(`[SABR] ${clientType}: resetting WebPoMinter and retrying the same client...`);
                        continue;
                    }
                }
                break;
            }
        }
    }

    throw lastErr || new Error('SABR: all clients failed to download the video');
}

async function downloadWithClient(innertube, videoId, outputPath, targetHeight, clientType) {
    console.log(`[SABR] Requesting player metadata via ${clientType}...`);
    const videoInfo = await makePlayerRequest(innertube, videoId, undefined, clientType);
    const streaming = videoInfo.streaming_data;

    if (!streaming?.server_abr_streaming_url || !streaming?.adaptive_formats?.length) {
        throw new Error(`SABR streaming URL/adaptive formats not found for client ${clientType}.`);
    }
    console.log(`✅ [SABR] Player metadata received via ${clientType}`);

    const serverAbrStreamingUrl = await innertube.session.player?.decipher(streaming.server_abr_streaming_url);
    const ustreamerConfig = videoInfo.player_config?.media_common_config
        ?.media_ustreamer_request_config?.video_playback_ustreamer_config;

    if (!serverAbrStreamingUrl) throw new Error('Failed to decipher server_abr_streaming_url.');
    if (!ustreamerConfig) throw new Error('Missing video_playback_ustreamer_config.');

    const formats = streaming.adaptive_formats.map(buildSabrFormat);
    const clientInfo = clientInfoFor(clientType, innertube);
    console.log(`[SABR] clientInfo: name=${clientInfo.clientName} version=${clientInfo.clientVersion}`);

    const chosenVideo = chooseVideoFormat(formats, targetHeight);
    const chosenAudio = chooseAudioFormat(formats);

    if (!chosenVideo) throw new Error('Failed to select a suitable video format.');
    if (!chosenAudio) throw new Error('Failed to select an audio format.');

    console.log(`[SABR] Selected video: itag ${chosenVideo.itag} (${chosenVideo.qualityLabel || chosenVideo.height + 'p'}), audio: itag ${chosenAudio.itag}`);

    try {
        const thumbs = videoInfo.basic_info?.thumbnail || [];
        const bestThumb = thumbs.length ? (thumbs[thumbs.length - 1]?.url || thumbs[0]?.url) : '';
        const metaObj = {
            title: videoInfo.basic_info?.title || '',
            author: videoInfo.basic_info?.author || '',
            duration: videoInfo.basic_info?.duration || 0,
            thumbnail: bestThumb,
            width: chosenVideo.width || 0,
            height: chosenVideo.height || targetHeight
        };
        console.log(`[SABR:META] ${JSON.stringify(metaObj)}`);
    } catch {}

    let webPoMinter;
    try {
        webPoMinter = await getWebPoMinter(false, videoId);
    } catch (poErr) {
        console.warn(`[SABR:PO] Warning: PO Minter not initialized (${poErr.message}), continuing without it...`);
    }

    const heartbeat = videoInfo.page?.[0]?.heartbeat_params;
    let sabrPoMintAttempts = 0;

    const sabrStream = new SabrStream({
        videoId,
        formats,
        serverAbrStreamingUrl,
        videoPlaybackUstreamerConfig: ustreamerConfig,
        heartbeatParams: (heartbeat && heartbeat.heartbeat_token && heartbeat.heartbeat_server_data && Number.isFinite(Number(heartbeat.interval_milliseconds))) ? {
            heartbeatToken: heartbeat.heartbeat_token,
            heartbeatServerData: heartbeat.heartbeat_server_data,
            intervalMilliseconds: Number(heartbeat.interval_milliseconds)
        } : undefined,
        clientInfo,
        callbacks: {
            onMintPoToken: async () => {
                // 1) Prefer local bgutil HTTP provider (same as yt-dlp pot:bgutil:http)
                // bypass_cache after first attempt - YouTube may reject cached/reused tokens during attestation
                sabrPoMintAttempts += 1;
                const bypassCache = sabrPoMintAttempts > 1;
                const toPoU8 = (t) => {
                    if (!t) return undefined;
                    if (t instanceof Uint8Array) return t;
                    if (typeof t === 'string') {
                        try { return base64ToU8(t); } catch {}
                        try { return Uint8Array.from(atob(t.replace(/-/g,'+').replace(/_/g,'/')), c => c.charCodeAt(0)); } catch {}
                    }
                    return undefined;
                };
                try {
                    const token = await mintPoTokenViaBgutil(videoId, bypassCache);
                    const u8 = toPoU8(token);
                    if (u8) return u8;
                    if (token) console.warn('[SABR:PO] bgutil token could not be converted to Uint8Array');
                } catch (e) {
                    console.warn(`[SABR:PO] bgutil HTTP mint failed (attempt=${sabrPoMintAttempts}): ${e.message}`);
                }
                // 2) Fallback: built-in BotGuard/WebPoMinter
                try {
                    minterPromise = undefined; // force fresh minter on attestation retries
                    const minter = await getWebPoMinter(bypassCache, videoId);
                    const token = await minter.mint(videoId);
                    const u8 = toPoU8(token);
                    if (!u8) console.warn('[SABR:PO] mint returned empty/unconvertible token');
                    return u8;
                } catch (e) {
                    console.warn(`[SABR:PO] mint error: ${e.message}`);
                    minterPromise = undefined;
                    return undefined;
                }
            },
            onReloadPlayerResponse: async (reloadContext) => {
                console.log(`[SABR] YouTube requested a player session reload (${clientType})...`);
                const updatedInfo = await makePlayerRequest(innertube, videoId, reloadContext, clientType);
                const updatedUrl = await innertube.session.player?.decipher(
                    updatedInfo.streaming_data?.server_abr_streaming_url
                );
                const updatedUstreamerConfig = updatedInfo.player_config?.media_common_config
                    ?.media_ustreamer_request_config?.video_playback_ustreamer_config;

                if (!updatedUrl || !updatedUstreamerConfig) {
                    throw new Error('Failed to get updated player session data.');
                }
                return {
                    serverAbrStreamingUrl: updatedUrl,
                    videoPlaybackUstreamerConfig: updatedUstreamerConfig
                };
            }
        }
    });

    console.log(`[SABR] Starting binary UMP stream (itag: ${chosenVideo.itag} + ${chosenAudio.itag})...`);
    const { videoStream, audioStream } = sabrStream.start({
        videoFormat: chosenVideo.itag,
        audioFormat: chosenAudio.itag,
        isPostLiveDvr: false
    });

    const tmpDir = path.dirname(outputPath);
    const tmpVideo = path.join(tmpDir, `sabr_tmp_${videoId}_v.mp4`);
    const tmpAudio = path.join(tmpDir, `sabr_tmp_${videoId}_a.m4a`);

    try {
        console.log(`[SABR] Downloading streams...`);
        let vBytes = 0, aBytes = 0;
        await Promise.all([
            streamToFile(videoStream, tmpVideo, b => { vBytes = b; }),
            streamToFile(audioStream, tmpAudio, b => { aBytes = b; })
        ]);

        console.log(`[SABR] Download complete (video: ${(vBytes / 1024 / 1024).toFixed(1)} MB, audio: ${(aBytes / 1024 / 1024).toFixed(1)} MB). Muxing with FFmpeg...`);
        await mergeFiles(tmpVideo, tmpAudio, outputPath);
        console.log(`✅ [SABR] Done! File ready: ${outputPath}`);
    } finally {
        if (fs.existsSync(tmpVideo)) try { fs.unlinkSync(tmpVideo); } catch {}
        if (fs.existsSync(tmpAudio)) try { fs.unlinkSync(tmpAudio); } catch {}
        await sabrStream.abort().catch(() => {});
    }
}

// ==========================================
// CLI entry point
// ==========================================
if (positional.length < 2) {
    console.log("Usage: deno run -A --node-modules-dir=none sabr_downloader.mjs <url_or_video_id> <output_path> [height] [--cookies path] [--proxy url]");
    (typeof Deno !== 'undefined' ? Deno.exit(1) : process.exit(1));
}

const input = positional[0];
const outputPath = path.resolve(positional[1]);
const height = parseInt(positional[2] || "1080", 10);

console.log(`[SABR] sabr_downloader.mjs ${SABR_DOWNLOADER_VERSION}`);
downloadViaSabr(input, outputPath, height)
    .then(() => (typeof Deno !== 'undefined' ? Deno.exit(0) : process.exit(0)))
    .catch(err => {
        console.error("❌ [SABR] Download error:", err?.message || err);
        if (err?.stack) console.error(err.stack.split('\n').slice(0, 4).join('\n'));
        (typeof Deno !== 'undefined' ? Deno.exit(1) : process.exit(1));
    });
