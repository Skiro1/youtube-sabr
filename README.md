# yt-sabr-cli

Minimal CLI YouTube downloader using SABR/UMP (Deno + YouTube.js + googlevideo).

Built on `youtubei.js` + `googlevideo` + `bgutils-js`, with practical fixes for real-world use: PO token via bgutil HTTP, fallback to BotGuard/WebPoMinter, protobuf/SABR context sanitization, multi-client retries, and ffmpeg muxing.

## What's inside

- `sabr_downloader.mjs` — the single main downloader file.

## Requirements

- [Deno](https://deno.com/) 2.x
- [ffmpeg](https://ffmpeg.org/) available in `PATH`
- Internet access to YouTube
- Optional: local bgutil POT provider at `http://127.0.0.1:4416/get_pot`

> Node.js is not required. Dependencies are pulled by Deno via `npm:` imports on first run.

## Quick start

```powershell
cd D:\SKKVPN\yt-sabr-cli

# Download video (up to 1080p by default)
deno run -A --node-modules-dir=none sabr_downloader.mjs "https://www.youtube.com/watch?v=VIDEO_ID" ".\out\video.mp4"
```

Via deno task (shorter):

```powershell
deno task sabr "https://www.youtube.com/watch?v=VIDEO_ID" ".\out\video.mp4" 1080
```

The first run may take longer because Deno downloads npm dependencies into its cache.

## Usage

```text
deno run -A --node-modules-dir=none sabr_downloader.mjs <url_or_video_id> <output_path> [height] [--cookies path] [--proxy url]
```

### Arguments

| Argument | Required | Description |
|---|---:|---|
| `url_or_video_id` | yes | YouTube URL (`youtube.com/watch`, `youtu.be`, `shorts`) or 11-character video ID |
| `output_path` | yes | Output `.mp4` file path |
| `height` | no | Target maximum quality, e.g. `1080`, `720`, `480`. Default: `1080` |
| `--cookies path` | no | Path to a `cookies.txt` file in Netscape format |
| `--proxy url` | no | Proxy URL, e.g. `http://127.0.0.1:8080` or `socks5://127.0.0.1:1080` |

### Examples

```powershell
# Default 1080p
deno run -A --node-modules-dir=none sabr_downloader.mjs "https://youtu.be/LSWtdT4NgCU" ".\downloads\video.mp4"

# Limit to 720p
deno run -A --node-modules-dir=none sabr_downloader.mjs "https://www.youtube.com/watch?v=LSWtdT4NgCU" ".\downloads\video_720.mp4" 720

# With cookies
deno run -A --node-modules-dir=none sabr_downloader.mjs "https://www.youtube.com/watch?v=LSWtdT4NgCU" ".\downloads\video.mp4" 1080 --cookies ".\cookies.txt"

# With proxy
deno run -A --node-modules-dir=none sabr_downloader.mjs "https://www.youtube.com/watch?v=LSWtdT4NgCU" ".\downloads\video.mp4" 1080 --proxy "http://127.0.0.1:8080"

# Cookies + proxy
deno run -A --node-modules-dir=none sabr_downloader.mjs "https://www.youtube.com/watch?v=LSWtdT4NgCU" ".\downloads\video.mp4" 1080 --cookies ".\cookies.txt" --proxy "socks5://127.0.0.1:1080"
```

## PO Token / bgutil

The script tries to obtain a GVS PO token in this order:

1. **bgutil HTTP provider** — `POST /get_pot` to `BGUTIL_POT_BASE_URL` (default `http://127.0.0.1:4416`).
2. **Built-in BotGuard/WebPoMinter** — fallback via `bgutils-js`.

If bgutil is not running, the download may still work through the fallback, but for SABR/attestation cases a local bgutil provider is usually more reliable.

Environment variable:

```powershell
$env:BGUTIL_POT_BASE_URL="http://127.0.0.1:4416"
deno run -A --node-modules-dir=none sabr_downloader.mjs "https://youtu.be/LSWtdT4NgCU" ".\out.mp4"
```

## Cookies

- Format: **Netscape cookies.txt**.
- The script only uses YouTube/Google domains (`youtube.com`, `google.com`, `googlevideo.com`, `youtu.be`).
- Cookies are useful for age-restricted/problematic videos or when YouTube aggressively limits anonymous requests.

## How it works

1. Extracts `videoId` from URL/ID.
2. Requests player metadata via `Innertube` (YouTube.js) using `VISIONOS, WEB, TV_EMBEDDED, MWEB` clients.
3. Picks the best video+audio formats for the target height.
4. Obtains a PO token (bgutil HTTP or BotGuard fallback).
5. Downloads SABR/UMP streams via `googlevideo`.
6. Muxes video+audio into the final `.mp4` with `ffmpeg`.

## Diagnostics

- `[SABR:META] {...}` — video metadata (title/author/duration/thumbnail/size).
- `[SABR:PO] ...` — PO token retrieval/errors.
- `[SABR:DIAG] ...` — defensive protobuf/SABR context diagnostics; usually non-fatal if the download completes successfully.

## Limitations

- This does not bypass paid/DRM/private access restrictions; valid access, cookies, and/or a suitable network environment may be required.
- For some videos YouTube may not return SABR/formats for a specific client; the script tries multiple clients.
- If `ffmpeg` is missing, stream download may succeed but muxing will fail.
- Quality depends on what YouTube serves in the current session (SABR/client/PO/cookies/proxy).

## Project structure

```text
yt-sabr-cli/
  sabr_downloader.mjs  # main CLI
  deno.json            # convenient deno task
  .gitignore
  README.md
```
