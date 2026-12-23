// sabr_downloader.mjs — Продвинутый SABR/UMP загрузчик для Deno
const SABR_DOWNLOADER_VERSION = '2026-12-03-fix19';
// Архитектура перенесена из yt-sabr-cli (YouTube.js + GoogleVideo + WebPoMinter + VISIONOS)
// Запуск: deno run -A --node-modules-dir=none sabr_downloader.mjs <url_or_video_id> <output_path> [height] [--cookies path] [--proxy url]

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
const proxyIsSocks = !!proxyUrl && /^socks5h?:\/\//i.test(proxyUrl);
const nativeFetch = globalThis.fetch.bind(globalThis);
let proxyHttpClient;
if (proxyUrl && typeof Deno !== 'undefined' && Deno.createHttpClient) {
    try {
        const proxyScheme = new URL(proxyUrl).protocol.toLowerCase();
        const transport = proxyIsSocks ? 'socks5' : (proxyScheme === 'https:' ? 'https' : 'http');
        const normalizedProxyUrl = proxyUrl.replace(/^socks5h:\/\//i, 'socks5://');
        proxyHttpClient = Deno.createHttpClient({ proxy: { transport, url: normalizedProxyUrl } });
        globalThis.fetch = (input, init = {}) => nativeFetch(input, { ...init, client: proxyHttpClient });
        console.log(`[SABR] Deno ${transport.toUpperCase()} proxy client enabled (proxy value hidden)`);
    } catch (e) {
        console.warn(`[SABR] Не удалось создать Deno proxy client: ${e.message}`);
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
        console.warn(`[SABR] Не удалось прочитать cookies: ${e.message}`);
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
        const resp = await nativeFetch(url, {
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
        if (typeof token !== 'string' || !token.trim()) throw new Error('bgutil response missing poToken');
        const returnedBinding = data?.contentBinding ?? data?.content_binding;
        if (returnedBinding != null && String(returnedBinding) !== String(contentBinding)) {
            throw new Error('bgutil returned a PO token for a different content binding');
        }
        console.log(`[SABR:PO] PO token obtained via bgutil HTTP (binding=videoId, bypass_cache=${!!bypassCache})`);
        return token.trim();
    } finally {
        clearTimeout(timeout);
    }
}

function decodePoToken(token) {
    if (!token) return undefined;
    if (token instanceof Uint8Array) return token;
    if (typeof token !== 'string') return undefined;
    try {
        const decoded = base64ToU8(token);
        if (decoded instanceof Uint8Array && decoded.length > 16) return decoded;
    } catch {}
    try {
        const normalized = token.replace(/-/g, '+').replace(/_/g, '/');
        const padded = normalized + '='.repeat((4 - normalized.length % 4) % 4);
        const binary = atob(padded);
        const decoded = Uint8Array.from(binary, ch => ch.charCodeAt(0));
        return decoded.length > 16 ? decoded : undefined;
    } catch {
        return undefined;
    }
}

let bgClientPromise;

async function createWebPoMinter(videoId) {
    console.log('[SABR:PO] Инициализация BotGuard WebPoMinter (bgutils-js v4)...');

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
    const challenge = await getChallenge({ fetchFunction: resilientFetch, requestKey });

    const interpreterJavascript = challenge.interpreterJavascript?.privateDoNotAccessOrElseSafeScriptWrappedValue;
    if (interpreterJavascript) {
        new Function(interpreterJavascript)();
    } else if (challenge.interpreterUrl?.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue) {
        const url = challenge.interpreterUrl.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue;
        const resp = await resilientFetch(`https:${url}`, { signal: AbortSignal.timeout(30_000) });
        if (!resp.ok) throw new Error(`Не удалось загрузить BotGuard interpreter: HTTP ${resp.status}`);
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
    const integrityTokenResponse = await resilientFetch(buildURL('GenerateIT', true), {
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
    console.log('✅ [SABR:PO] BotGuard WebPoMinter успешно готов!');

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
    throw new Error('Не удалось извлечь 11-символьный ID видео.');
}

function safeUrlForLog(rawUrl) {
    try {
        const u = new URL(rawUrl);
        return `${u.origin}${u.pathname}`;
    } catch {
        return String(rawUrl).split('?')[0].slice(0, 180);
    }
}

function combineAbortSignals(...signals) {
    const valid = signals.filter(Boolean);
    if (!valid.length) return undefined;
    if (valid.length === 1) return valid[0];
    if (typeof AbortSignal.any === 'function') return AbortSignal.any(valid);
    const controller = new AbortController();
    for (const signal of valid) {
        if (signal.aborted) {
            controller.abort(signal.reason);
            break;
        }
        signal.addEventListener('abort', () => {
            if (!controller.signal.aborted) controller.abort(signal.reason);
        }, { once: true });
    }
    return controller.signal;
}

const curlFetch = async (input, init, url, method) => {
    const bodyFile = await Deno.makeTempFile({ prefix: 'sabr_curl_b_' });
    const hdrFile = await Deno.makeTempFile({ prefix: 'sabr_curl_h_' });
    let reqBodyTmp;
    const requestSignal = init?.signal || (input instanceof Request ? input.signal : undefined);
    const cmd = [
        '-sS', '-L', '--http1.1', '--connect-timeout', '15', '--max-time', '45',
        '-A', 'Mozilla/5.0', '-H', 'Accept-Language: en-US,en;q=0.9',
        '-o', bodyFile, '-D', hdrFile, '-w', '%{http_code}'
    ];
    if (proxyUrl) {
        const curlProxy = proxyUrl.replace(/^socks5:\/\//i, 'socks5h://');
        cmd.push('--proxy', curlProxy);
    }

    try {
        let headers = init?.headers || (input instanceof Request ? input.headers : undefined);
        if (headers?.entries) {
            for (const [k, v] of headers.entries()) cmd.push('-H', `${k}: ${v}`);
        } else if (headers && typeof headers === 'object') {
            for (const [k, v] of Object.entries(headers)) cmd.push('-H', `${k}: ${v}`);
        }

        if (method === 'POST') {
            cmd.push('-X', 'POST');
            let body = init?.body;
            if (body === undefined && input instanceof Request) {
                body = await input.clone().arrayBuffer().catch(() => undefined);
            }
            if (body !== undefined && body !== null) {
                if (typeof body === 'string') {
                    cmd.push('--data-binary', body);
                } else {
                    const u8 = body instanceof Uint8Array
                        ? body
                        : new Uint8Array(body instanceof ArrayBuffer ? body : await new Response(body).arrayBuffer());
                    reqBodyTmp = await Deno.makeTempFile({ prefix: 'sabr_curl_r_' });
                    await Deno.writeFile(reqBodyTmp, u8);
                    cmd.push('--data-binary', `@${reqBodyTmp}`);
                }
            }
        }
        cmd.push(url);

        const commandOptions = { args: cmd, stdout: 'piped', stderr: 'piped' };
        if (requestSignal) commandOptions.signal = requestSignal;
        const out = await new Deno.Command('curl', commandOptions).output();
        const statusStr = new TextDecoder().decode(out.stdout || new Uint8Array()).trim();
        const status = parseInt(statusStr, 10) || 0;
        const respBody = await Deno.readFile(bodyFile).catch(() => new Uint8Array());
        const hdrText = await Deno.readTextFile(hdrFile).catch(() => '');

        if (out.success && status >= 200 && status < 600) {
            const respHeaders = new Headers();
            // Use the last response-header block (curl -L may include redirects).
            const headerBlocks = hdrText.split(/\r?\n\r?\n/).filter(Boolean);
            const finalHeaderBlock = headerBlocks[headerBlocks.length - 1] || hdrText;
            for (const line of finalHeaderBlock.split(/\r?\n/)) {
                const idx = line.indexOf(':');
                if (idx > 0 && !line.toLowerCase().startsWith('http/')) {
                    try { respHeaders.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim()); } catch {}
                }
            }
            if (!respHeaders.has('content-type')) respHeaders.set('content-type', 'application/octet-stream');
            respHeaders.set('x-sabr-bytes', String(respBody.length));

            const prefix = Array.from(respBody.subarray(0, 16), b => b.toString(16).padStart(2, '0')).join(' ');
            console.warn(
                `[SABR:HTTP] curl response method=${method} url=${safeUrlForLog(url)} ` +
                `status=${status} bytes=${respBody.length} ` +
                `content-type=${respHeaders.get('content-type') || 'unknown'} ` +
                `content-length=${respHeaders.get('content-length') || 'unknown'} ` +
                `content-range=${respHeaders.get('content-range') || 'none'} ` +
                `prefix16=${prefix || 'empty'}`
            );
            return new Response(respBody, { status, headers: respHeaders });
        }

        const cerr = new TextDecoder().decode(out.stderr || new Uint8Array()).slice(0, 300);
        throw new Error(`curl failed code=${out.code} status=${status} ${cerr}`);
    } finally {
        try { await Deno.remove(bodyFile); } catch {}
        try { await Deno.remove(hdrFile); } catch {}
        if (reqBodyTmp) { try { await Deno.remove(reqBodyTmp); } catch {} }
    }
};

const resilientFetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : (input?.url || String(input));
    const method = (init?.method || input?.method || 'GET').toUpperCase();
    const requestSignal = init?.signal || (input instanceof Request ? input.signal : undefined);
    const safeUrl = safeUrlForLog(url);
    let isLoopbackUrl = false;
    try {
        const host = new URL(url).hostname.toLowerCase();
        isLoopbackUrl = host === 'localhost' || host === '127.0.0.1' || host === '::1';
    } catch {}
    const transportPreference = (Deno.env.get('SABR_HTTP_TRANSPORT') || 'fetch').trim().toLowerCase();
    const preferCurl = transportPreference === 'curl' && !isLoopbackUrl;

    if (requestSignal?.aborted) {
        throw requestSignal.reason || new DOMException('The operation was aborted', 'AbortError');
    }

    if (preferCurl && (method === 'GET' || method === 'POST')) {
        try {
            const resp = await curlFetch(input, { ...init, signal: requestSignal }, url, method);
            console.warn(`[SABR:HTTP] curl transport completed url=${safeUrl} status=${resp.status} bytes=${resp.headers.get('x-sabr-bytes') || 'unknown'}`);
            return resp;
        } catch (e) {
            if (requestSignal?.aborted || e?.name === 'AbortError') throw e;
            console.warn(`[SABR:HTTP] curl transport failed url=${safeUrl}: ${e?.message || e}`);
        }
    }

    let lastErr;
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            const fetchInit = { ...(init || {}) };
            if (!fetchInit.signal) fetchInit.signal = AbortSignal.timeout(25000);
            return await globalThis.fetch(input, fetchInit);
        } catch (err) {
            lastErr = err;
            if (requestSignal?.aborted || err?.name === 'AbortError') throw err;
            const cause = err?.cause?.message || err?.cause?.code || err?.cause || '';
            const msg = String(err?.message || err || '').toLowerCase();
            const transient = ['fetch failed', 'network', 'econnreset', 'etimedout', 'enotfound', 'eai_again', 'socket', 'tls', 'timed out', 'timeout', 'terminated', 'connection', 'dns', 'protocol error', 'aborted'].some(x => msg.includes(x) || String(cause).toLowerCase().includes(x));
            console.warn(`[SABR:HTTP] fetch retry ${attempt}/3 url=${safeUrl}: ${err?.message || err}${cause ? ` (cause: ${cause})` : ''}`);
            if (!transient || attempt === 3) {
                if ((method === 'GET' || method === 'POST') && !requestSignal?.aborted) {
                    try {
                        const resp = await curlFetch(input, { ...init, signal: requestSignal }, url, method);
                        console.warn(`[SABR:HTTP] curl fallback completed url=${safeUrl} status=${resp.status} bytes=${resp.headers.get('x-sabr-bytes') || 'unknown'}`);
                        return resp;
                    } catch (curlErr) {
                        if (requestSignal?.aborted || curlErr?.name === 'AbortError') throw curlErr;
                        console.warn(`[SABR:HTTP] curl fallback failed url=${safeUrl}: ${curlErr?.message || curlErr}`);
                    }
                }
                throw err;
            }
            await new Promise(r => setTimeout(r, attempt * 1200));
        }
    }
    throw lastErr;
};

async function getYouTubeClient() {
    if (!ytClientPromise) {
        Platform.shim.eval = async (data, env = {}) => {
            const names = Object.keys(env);
            const values = names.map((name) => env[name]);
            return new Function(...names, data.output)(...values);
        };

        const opts = {
            cache: new UniversalCache(false),
            generate_session_locally: true,
            fetch: resilientFetch,
            lang: Deno.env.get('SABR_LANG') || 'en',
            location: Deno.env.get('SABR_LOCATION') || 'US'
        };
        if (COOKIE_HEADER) opts.cookie = COOKIE_HEADER;

        let lastErr;
        for (let attempt = 1; attempt <= 3; attempt++) {
            try {
                const client = await Innertube.create(opts);
                ytClientPromise = Promise.resolve(client);
                return client;
            } catch (err) {
                lastErr = err;
                ytClientPromise = null;
                const msg = String(err?.message || err || '').toLowerCase();
                const transient = ['fetch failed', 'network', 'econnreset', 'etimedout', 'enotfound', 'eai_again', 'socket', 'tls', 'timed out', 'timeout', 'terminated'].some(x => msg.includes(x));
                console.warn(`[SABR] Innertube.create attempt ${attempt}/3 failed: ${err?.message || err}`);
                if (!transient || attempt === 3) throw err;
                await new Promise(r => setTimeout(r, attempt * 1500));
            }
        }
        throw lastErr;
    }
    return ytClientPromise;
}

const CLIENT_VERSIONS = {
    VISIONOS: Constants.CLIENTS?.VISIONOS?.VERSION || '0.1',
    TV_EMBEDDED: Constants.CLIENTS?.TV_EMBEDDED?.VERSION || '2.0',
    TV_SIMPLY: Constants.CLIENTS?.TV_SIMPLY?.VERSION || '1.0',
    WEB: undefined,
    MWEB: Constants.CLIENTS?.MWEB?.VERSION || '2.20260301.00.00'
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
        TV_EMBEDDED: Constants.CLIENT_NAME_IDS?.TVHTML5_SIMPLY_EMBEDDED_PLAYER || '85',
        TV_SIMPLY: Constants.CLIENT_NAME_IDS?.TVHTML5_SIMPLY || '74',
    };
    const clientName = clientNameMap?.[clientType] ?? Constants.CLIENT_NAME_IDS?.WEB ?? 1;
    let clientVersion = CLIENT_VERSIONS[clientType];
    if (!clientVersion && clientType === 'WEB') {
        clientVersion = innertube.session.context.client.clientVersion;
    }
    if (!clientVersion) clientVersion = '2.20260301.00.00';
    return { clientName: Number(clientName), clientVersion: String(clientVersion) };
}

// ==========================================
// 3. Выбор форматов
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

function audioOriginalScore(format) {
    try {
        const track = format?.audioTrack || format?.audio_track || format?._rawAudioTrack || format?.xtags?.audioTrack || null;
        const trackObj = (track && typeof track === 'object') ? track : null;
        const name = String(
            trackObj?.displayName || trackObj?.display_name || trackObj?.id ||
            format?.audioTrack?.displayName || format?.audioTrack?.id ||
            format?._rawLanguage || format?.language || format?.lang || ''
        ).toLowerCase();
        const id = String(trackObj?.id || format?.audioTrack?.id || format?.audio_track?.id || '').toLowerCase();
        const isDefault = Boolean(
            trackObj?.audioIsDefault ?? trackObj?.audio_is_default ??
            format?._rawIsDefault ?? format?.isDefault ?? format?.is_default ?? format?.audioTrack?.audioIsDefault
        );
        const isOriginal = Boolean(
            trackObj?.isOriginal ?? trackObj?.is_original ??
            format?._rawIsOriginal ?? format?.isOriginal ?? format?.is_original ?? format?.is_original_audio
        );
        const isDubbed = Boolean(
            trackObj?.isDubbed ?? trackObj?.is_dubbed ??
            format?._rawIsDubbed ?? format?.isDubbed ?? format?.is_dubbed
        );
        const isAutoDubbed = Boolean(format?._rawIsAutoDubbed ?? format?.is_auto_dubbed);
        const xtags = String(format?._rawXtags || format?.xtags || '').toLowerCase();
        let score = 0;
        if (isOriginal) score += 120;
        if (name.includes('original') || name.includes('оригин') || name.includes('ориг')) score += 120;
        if (id.includes('original') || id.endsWith('.4')) score += 20;
        if (xtags.includes('acont=original') || xtags.includes('original')) score += 120;
        if (xtags.includes('acont=dubbed') || xtags.includes('dubbed')) score -= 25;
        if (isDefault && !isDubbed && !isAutoDubbed) score += 15;
        if (isDubbed) score -= 30;
        if (isAutoDubbed) score -= 30;
        // If no track metadata at all, keep neutral (don't penalize).
        return score;
    } catch {
        return 0;
    }
}

function describeAudioFormat(format) {
    const track = format?.audioTrack || format?.audio_track || format?._rawAudioTrack || null;
    const t = (track && typeof track === 'object') ? track : {};
    return {
        itag: format?.itag,
        mime: String(format?.mimeType || '').split(';')[0],
        bitrate: format?.bitrate,
        lang: format?._rawLanguage || format?.language || format?.lang || null,
        trackId: t?.id || format?.audioTrack?.id || null,
        trackName: t?.displayName || t?.display_name || format?.audioTrack?.displayName || null,
        isDefault: t?.audioIsDefault ?? t?.audio_is_default ?? format?._rawIsDefault ?? format?.isDefault ?? null,
        isOriginal: t?.isOriginal ?? t?.is_original ?? format?._rawIsOriginal ?? format?.isOriginal ?? format?.is_original ?? null,
        isDubbed: t?.isDubbed ?? t?.is_dubbed ?? format?._rawIsDubbed ?? format?.isDubbed ?? null,
        isAutoDubbed: format?._rawIsAutoDubbed ?? format?.is_auto_dubbed ?? null,
        score: audioOriginalScore(format),
    };
}

function chooseAudioFormat(formats) {
    let candidates = formats.filter((format) => format.hasAudio && !format.hasVideo);
    if (!candidates.length) candidates = formats.filter((format) => format.hasAudio);
    try {
        const summary = candidates.map(describeAudioFormat);
        console.log('[SABR] Audio candidates: ' + JSON.stringify(summary));
    } catch {}
    candidates.sort((a, b) => {
        const originalBias = audioOriginalScore(b) - audioOriginalScore(a);
        const drcBias = Number(Boolean(a.isDrc)) - Number(Boolean(b.isDrc));
        const byBitrate = Number(b.bitrate ?? 0) - Number(a.bitrate ?? 0);
        const mp4Bias = Number(/mp4/i.test(b.mimeType ?? '')) - Number(/mp4/i.test(a.mimeType ?? ''));
        return originalBias || drcBias || byBitrate || mp4Bias;
    });
    const chosen = candidates[0];
    try {
        if (chosen) console.log('[SABR] Chosen audio: ' + JSON.stringify(describeAudioFormat(chosen)));
    } catch {}
    return chosen;
}

// ==========================================
// 4. Потоки в файлы и FFmpeg
// ==========================================
async function streamToFile(readableStream, filePath, onProgress, signal) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const writer = fs.createWriteStream(filePath);
    const reader = readableStream.getReader();
    let downloadedBytes = 0;
    let writerError = null;
    let abortListener = null;
    writer.on('error', (err) => { writerError = err; });

    const abortPromise = signal ? new Promise((_, reject) => {
        abortListener = () => reject(signal.reason || new DOMException('Stream aborted', 'AbortError'));
        if (signal.aborted) abortListener();
        else signal.addEventListener('abort', abortListener, { once: true });
    }) : null;

    try {
        while (true) {
            if (signal?.aborted) throw signal.reason || new DOMException('Stream aborted', 'AbortError');
            const readPromise = reader.read();
            const result = abortPromise ? await Promise.race([readPromise, abortPromise]) : await readPromise;
            if (result.done) break;
            if (result.value) {
                if (writerError) throw writerError;
                const ok = writer.write(result.value);
                downloadedBytes += result.value.length;
                if (onProgress) onProgress(downloadedBytes);
                if (!ok) await once(writer, 'drain');
            }
        }
        if (writerError) throw writerError;
        await new Promise((resolve, reject) => {
            writer.once('finish', resolve);
            writer.once('error', reject);
            writer.end();
        });
        return downloadedBytes;
    } catch (err) {
        try { await reader.cancel(err); } catch {}
        try { writer.destroy(); } catch {}
        throw err;
    } finally {
        if (signal && abortListener) signal.removeEventListener('abort', abortListener);
        try { reader.releaseLock(); } catch {}
    }
}

function mergeFiles(videoPath, audioPath, outputPath, signal) {
    return new Promise((resolve, reject) => {
        const ffmpeg = spawn('ffmpeg', [
            '-y',
            '-i', videoPath,
            '-i', audioPath,
            '-c', 'copy',
            '-movflags', '+faststart',
            outputPath
        ], { stdio: 'inherit' });
        let settled = false;
        let killTimer;
        const cleanup = () => {
            if (signal) signal.removeEventListener('abort', onAbort);
            if (killTimer) clearTimeout(killTimer);
        };
        const finish = (err) => {
            if (settled) return;
            settled = true;
            cleanup();
            if (err) reject(err);
            else resolve();
        };
        const onAbort = () => {
            try { ffmpeg.kill('SIGTERM'); } catch {}
            killTimer = setTimeout(() => {
                try { if (ffmpeg.exitCode === null) ffmpeg.kill('SIGKILL'); } catch {}
            }, 1500);
        };
        if (signal?.aborted) {
            try { ffmpeg.kill('SIGKILL'); } catch {}
            finish(signal.reason || new DOMException('FFmpeg merge aborted', 'AbortError'));
            return;
        }
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        ffmpeg.on('close', code => {
            if (signal?.aborted) finish(signal.reason || new DOMException('FFmpeg merge aborted', 'AbortError'));
            else if (code === 0) finish();
            else finish(new Error(`FFmpeg exited with code ${code}`));
        });
        ffmpeg.on('error', finish);
    });
}

// ==========================================
// 5. Главная функция SABR загрузки
// ==========================================
async function downloadViaSabr(rawInput, outputPath, targetHeight = 1080) {
    const videoId = extractVideoId(rawInput);
    console.log(`[SABR] Запуск скачивания для videoId: ${videoId} (целевое качество: ${targetHeight}p)`);
    if (COOKIE_HEADER) console.log('[SABR] Cookies: включены');
    if (proxyUrl) console.log('[SABR] Proxy argument: configured (value hidden)');

    const innertube = await getYouTubeClient();

    let lastErr;
    const envClients = (Deno.env.get('SABR_CLIENTS') || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
    const clientCandidates = envClients.length ? envClients : ['WEB', 'TV_SIMPLY', 'MWEB'];
    console.log(`[SABR] Client ladder: ${clientCandidates.join(' -> ')}`);
    const clientTimeoutMs = Math.max(20, parseInt(Deno.env.get('SABR_CLIENT_TIMEOUT_SEC') || '180', 10) || 180) * 1000;
    for (const clientType of clientCandidates) {
        for (let attempt = 1; attempt <= 2; attempt++) {
            let timer;
            const clientController = new AbortController();
            const timeoutMessage = `Client ${clientType} timed out after ${Math.round(clientTimeoutMs / 1000)}s`;
            try {
                console.log(`[SABR] Попытка клиента ${clientType}${attempt > 1 ? ' (повтор после временного сбоя)' : ''}...`);
                const work = downloadWithClient(innertube, videoId, outputPath, targetHeight, clientType, clientController.signal);
                const timeout = new Promise((_, reject) => {
                    timer = setTimeout(() => {
                        const timeoutError = new DOMException(timeoutMessage, 'TimeoutError');
                        clientController.abort(timeoutError);
                        reject(timeoutError);
                    }, clientTimeoutMs);
                });
                await Promise.race([work, timeout]);
                clearTimeout(timer);
                return;
            } catch (e) {
                clearTimeout(timer);
                const wasAborted = clientController.signal.aborted;
                lastErr = wasAborted ? new Error(timeoutMessage) : e;
                const msg = lastErr?.message || String(lastErr);
                console.warn(`[SABR] Клиент ${clientType} не удался: ${msg}`);
                const repeatedSpsReject = /PO token rejected repeatedly|SPS status=3 after/i.test(msg);
                const attestationLike = /attestation|po token|protection/i.test(msg);
                const transientStream = /stream stalled|fetch failed|econnreset|etimedout|network|connection reset|socket|tls/i.test(msg);
                if (attempt < 2 && !wasAborted && !repeatedSpsReject && (attestationLike || transientStream)) {
                    minterPromise = undefined;
                    console.log(`[SABR] ${clientType}: повторяем один раз с новой player response / PO-сессией...`);
                    await new Promise(resolve => setTimeout(resolve, 900));
                    continue;
                }
                break;
            }
        }
    }

    throw lastErr || new Error('SABR: все клиенты не смогли скачать видео');
}

async function downloadWithClient(innertube, videoId, outputPath, targetHeight, clientType, clientSignal) {
    console.log(`[SABR] Запрос метаданных плеера через ${clientType}...`);
    const videoInfo = await makePlayerRequest(innertube, videoId, undefined, clientType);
    const streaming = videoInfo.streaming_data;

    if (!streaming?.server_abr_streaming_url || !streaming?.adaptive_formats?.length) {
        throw new Error(`SABR streaming URL/adaptive formats не найдены для клиента ${clientType}.`);
    }
    console.log(`✅ [SABR] Метаданные плеера получены через ${clientType}`);

    const serverAbrStreamingUrl = await innertube.session.player?.decipher(streaming.server_abr_streaming_url);
    const ustreamerConfig = videoInfo.player_config?.media_common_config
        ?.media_ustreamer_request_config?.video_playback_ustreamer_config;

    if (!serverAbrStreamingUrl) throw new Error('Не удалось расшифровать server_abr_streaming_url.');
    if (!ustreamerConfig) throw new Error('Отсутствует video_playback_ustreamer_config.');

    const rawFormats = streaming.adaptive_formats;
    const formats = rawFormats.map((f) => {
        const b = buildSabrFormat(f);
        // Preserve raw audio-track metadata for original-track selection (buildSabrFormat may drop it).
        try {
            if (b && typeof b === 'object') {
                b._rawAudioTrack = f?.audio_track || f?.audioTrack || null;
                b._rawLanguage = f?.language || f?.lang || null;
                b._rawIsDefault = f?.is_default ?? f?.isDefault ?? f?.audio_track?.audio_is_default ?? null;
                b._rawIsOriginal = f?.is_original ?? f?.isOriginal ?? f?.audio_track?.is_original ?? f?.is_auto_dubbed === false ? true : null;
                b._rawIsDubbed = f?.is_dubbed ?? f?.isDubbed ?? f?.is_auto_dubbed ?? null;
                b._rawIsAutoDubbed = f?.is_auto_dubbed ?? null;
                b._rawXtags = f?.xtags || null;
            }
        } catch {}
        return b;
    });
    const clientInfo = clientInfoFor(clientType, innertube);
    console.log(`[SABR] clientInfo: name=${clientInfo.clientName} version=${clientInfo.clientVersion}`);

    const chosenVideo = chooseVideoFormat(formats, targetHeight);
    const chosenAudio = chooseAudioFormat(formats);

    if (!chosenVideo) throw new Error('Не удалось подобрать подходящий видеоформат.');
    if (!chosenAudio) throw new Error('Не удалось подобрать аудиоформат.');

    console.log(`[SABR] Выбран видео: itag ${chosenVideo.itag} (${chosenVideo.qualityLabel || chosenVideo.height + 'p'}), аудио: itag ${chosenAudio.itag}`);

    try {
        const thumbs = videoInfo.basic_info?.thumbnail || [];
        const bestThumb = thumbs.length ? (thumbs[thumbs.length - 1]?.url || thumbs[0]?.url) : '';
        const desc = videoInfo.basic_info?.short_description
            || videoInfo.secondary_info?.description?.text
            || videoInfo.secondary_info?.description?.toString?.()
            || '';
        const metaObj = {
            title: videoInfo.basic_info?.title || '',
            author: videoInfo.basic_info?.author || '',
            duration: videoInfo.basic_info?.duration || 0,
            thumbnail: bestThumb,
            width: chosenVideo.width || 0,
            height: chosenVideo.height || targetHeight,
            description: String(desc || '').slice(0, 5000),
            webpage_url: `https://www.youtube.com/watch?v=${videoId}`,
            id: videoId
        };
        console.log(`[SABR:META] ${JSON.stringify(metaObj)}`);
    } catch {}

    // Mint a content-bound GVS PO token before the first SABR request. This avoids
    // starting with an empty streamerContext.poToken and waiting for SPS status 3.
    let initialPoToken;
    let initialPoTokenBytes;
    try {
        initialPoToken = await mintPoTokenViaBgutil(videoId, true);
        initialPoTokenBytes = decodePoToken(initialPoToken);
        if (!initialPoTokenBytes) throw new Error('bgutil PO token could not be decoded');
        console.log(`[SABR:PO] Initial PO token ready before stream start (bytes=${initialPoTokenBytes.length})`);
    } catch (poErr) {
        initialPoToken = undefined;
        initialPoTokenBytes = undefined;
        console.warn(`[SABR:PO] Initial bgutil token unavailable: ${poErr.message}; callback fallback remains enabled`);
    }

    const heartbeat = videoInfo.page?.[0]?.heartbeat_params;
    let sabrPoMintAttempts = 0;
    let reuseInitialTokenInCallback = Boolean(initialPoTokenBytes);
    const protectionAbortController = new AbortController();
    const maxSpsRejectsRaw = parseInt(Deno.env.get('SABR_MAX_SPS3_REJECTS') || '4', 10);
    const maxSpsRejects = Number.isFinite(maxSpsRejectsRaw)
        ? Math.max(2, Math.min(8, maxSpsRejectsRaw))
        : 4;
    let spsRejectCount = 0;

    const sabrStream = new SabrStream({
        videoId,
        formats,
        serverAbrStreamingUrl,
        videoPlaybackUstreamerConfig: ustreamerConfig,
        poToken: initialPoToken,
        fetchFunction: (input, init = {}) => resilientFetch(input, {
            ...init,
            signal: combineAbortSignals(init.signal, clientSignal, protectionAbortController.signal)
        }),
        heartbeatParams: (heartbeat && heartbeat.heartbeat_token && heartbeat.heartbeat_server_data && Number.isFinite(Number(heartbeat.interval_milliseconds))) ? {
            heartbeatToken: heartbeat.heartbeat_token,
            heartbeatServerData: heartbeat.heartbeat_server_data,
            intervalMilliseconds: Number(heartbeat.interval_milliseconds)
        } : undefined,
        clientInfo,
        callbacks: {
            onMintPoToken: async () => {
                // SabrStream calls this once at startup. Reuse the token already
                // supplied in its initial config, then mint fresh tokens on SPS retries.
                sabrPoMintAttempts += 1;
                const bypassCache = sabrPoMintAttempts > 1;
                if (reuseInitialTokenInCallback && initialPoTokenBytes) {
                    reuseInitialTokenInCallback = false;
                    console.log(`[SABR:PO] Reusing pre-minted token in startup callback (bytes=${initialPoTokenBytes.length})`);
                    return initialPoTokenBytes;
                }
                try {
                    const token = await mintPoTokenViaBgutil(videoId, bypassCache);
                    const u8 = decodePoToken(token);
                    if (u8) {
                        console.log(`[SABR:PO] bgutil token ok (bytes=${u8.length}, attempt=${sabrPoMintAttempts})`);
                        return u8;
                    }
                    if (token) console.warn('[SABR:PO] bgutil token could not be converted to Uint8Array');
                } catch (e) {
                    console.warn(`[SABR:PO] bgutil HTTP mint failed (attempt=${sabrPoMintAttempts}): ${e.message}`);
                }
                // Fallback: built-in BotGuard/WebPoMinter if the local provider fails.
                try {
                    minterPromise = undefined;
                    const minter = await getWebPoMinter(bypassCache, videoId);
                    const token = await minter.mint(videoId);
                    const u8 = decodePoToken(token);
                    if (!u8) console.warn('[SABR:PO] builtin minter returned an empty/unconvertible token');
                    else console.log(`[SABR:PO] builtin minter token ok (bytes=${u8.length}, attempt=${sabrPoMintAttempts})`);
                    return u8;
                } catch (e) {
                    console.warn(`[SABR:PO] mint error: ${e.message}`);
                    minterPromise = undefined;
                    return undefined;
                }
            },
            onReloadPlayerResponse: async (reloadContext) => {
                console.log(`[SABR] YouTube запросил обновление сессии плеера (${clientType})...`);
                const updatedInfo = await makePlayerRequest(innertube, videoId, reloadContext, clientType);
                const updatedUrl = await innertube.session.player?.decipher(
                    updatedInfo.streaming_data?.server_abr_streaming_url
                );
                const updatedUstreamerConfig = updatedInfo.player_config?.media_common_config
                    ?.media_ustreamer_request_config?.video_playback_ustreamer_config;

                if (!updatedUrl || !updatedUstreamerConfig) {
                    throw new Error('Не удалось получить обновлённые данные сессии плеера.');
                }
                return {
                    serverAbrStreamingUrl: updatedUrl,
                    videoPlaybackUstreamerConfig: updatedUstreamerConfig
                };
            }
        }
    });

    sabrStream.on('streamProtectionStatusUpdate', (sps) => {
        console.log(`[SABR:DIAG] streamProtectionStatus=${JSON.stringify(sps)}`);
        if (Number(sps?.status) === 3 && sabrPoMintAttempts > 0) {
            spsRejectCount += 1;
            if (spsRejectCount >= maxSpsRejects && !protectionAbortController.signal.aborted) {
                const rejectError = new Error(
                    `SABR PO token rejected repeatedly by YouTube (SPS status=3 after ${spsRejectCount} responses)`
                );
                console.warn(`[SABR:PO] ${rejectError.message}; stopping this client and moving to the next client`);
                protectionAbortController.abort(rejectError);
                sabrStream.abort().catch(() => {});
            }
        }
    });
    sabrStream.on('error', (e) => console.warn(`[SABR:DIAG] stream error: ${e?.message || e}`));
    sabrStream.on('formatInitialization', (track) => console.log(`[SABR:DIAG] format init: itag=${track?.format?.itag} type=${track?.type}`));

    console.log(`[SABR] Запуск бинарного UMP потока (itag: ${chosenVideo.itag} + ${chosenAudio.itag})...`);
    const { videoStream, audioStream } = sabrStream.start({
        videoFormat: chosenVideo,
        audioFormat: chosenAudio,
        isPostLiveDvr: false
    });

    const tmpDir = path.dirname(outputPath);
    const outputStem = path.basename(outputPath, path.extname(outputPath));
    const tmpVideo = path.join(tmpDir, `${outputStem}.video.part.mp4`);
    const tmpAudio = path.join(tmpDir, `${outputStem}.audio.part.m4a`);

    try {
        console.log(`[SABR] Загрузка потоков...`);
        let vBytes = 0, aBytes = 0;
        const trackController = new AbortController();
        const trackSignal = combineAbortSignals(clientSignal, trackController.signal, protectionAbortController.signal);
        const videoTask = streamToFile(videoStream, tmpVideo, b => { vBytes = b; }, trackSignal);
        const audioTask = streamToFile(audioStream, tmpAudio, b => { aBytes = b; }, trackSignal);
        try {
            await Promise.all([videoTask, audioTask]);
        } catch (streamError) {
            trackController.abort(streamError);
            await Promise.allSettled([videoTask, audioTask]);
            throw streamError;
        }
        if (vBytes <= 0 || aBytes <= 0) {
            throw new Error(`SABR stream returned empty track(s): video=${vBytes} audio=${aBytes}`);
        }

        console.log(`[SABR] Загрузка завершена (видео: ${(vBytes / 1024 / 1024).toFixed(1)} МБ, аудио: ${(aBytes / 1024 / 1024).toFixed(1)} МБ). Склейка через FFmpeg...`);
        await mergeFiles(tmpVideo, tmpAudio, outputPath, clientSignal);
        console.log(`✅ [SABR] Успешно завершено! Файл готов: ${outputPath}`);
    } finally {
        if (fs.existsSync(tmpVideo)) try { fs.unlinkSync(tmpVideo); } catch {}
        if (fs.existsSync(tmpAudio)) try { fs.unlinkSync(tmpAudio); } catch {}
        if (!protectionAbortController.signal.aborted) {
            protectionAbortController.abort(new DOMException('SABR stream finished', 'AbortError'));
        }
        await sabrStream.abort().catch(() => {});
    }
}

// ==========================================
// CLI точка входа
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
        console.error("❌ [SABR] Ошибка загрузки:", err?.message || err);
        if (err?.stack) console.error(err.stack.split('\n').slice(0, 4).join('\n'));
        (typeof Deno !== 'undefined' ? Deno.exit(1) : process.exit(1));
    });
