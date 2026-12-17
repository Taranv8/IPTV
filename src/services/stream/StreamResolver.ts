// src/services/stream/StreamResolver.ts
//
// FIXES APPLIED:
//
// 1. parseClearKeyString now detects URL-based licenseKeys
//    (e.g. "https://keys.lrl45.workers.dev/key/1106") and returns a
//    ClearKeyDRM with licenseServer instead of trying to hex-parse them.
//    Previously this returned null → DRM was silently dropped → ExoPlayer
//    tried to play encrypted content without keys → crash or black screen.
//
// 2. ClearKeyDRM interface extended with optional licenseServer field so
//    both inline (clearkeys map) and URL-based (licenseServer) variants
//    are represented in the same type.
//
// 3. All async paths wrapped in try/catch so a bad source never throws
//    an unhandled rejection to the caller.
// ─────────────────────────────────────────────────────────────────────────────

import axios from 'axios';
import { APP_CONFIG } from '../../constants/config';
import { StreamUrl } from '../../types/channel';

// ─── The one User-Agent ranapk.online accepts ────────────────────────────────
export const VLC_USER_AGENT = 'VLC/3.0.18 LibVLC/3.0.18';
// Read lazily — APP_CONFIG is mutated in place by Remote Config after startup.
function clearKeyServerUrl(): string {
  return `${String(APP_CONFIG.API_BASE_URL).replace(/\/+$/, '')}/clearkey`;
}
export const DEFAULT_STREAM_HEADERS = {
  'User-Agent':      VLC_USER_AGENT,
  'Accept':          'application/x-mpegURL, application/vnd.apple.mpegurl, audio/mpegurl, application/dash+xml, video/mp4, */*',
  'Accept-Language': 'en-US,en;q=0.9',
  'Connection':      'keep-alive',
};


// ─── Types ────────────────────────────────────────────────────────────────────

export type StreamType = 'm3u8' | 'mpd' | 'mp4' | 'ts' | 'flv' | 'mkv' | 'rtmp' | 'rtsp';

/**
 * ClearKey DRM — supports two variants:
 *   a) Inline:  clearkeys map  { [kid_b64url]: key_b64url }
 *   b) Remote:  licenseServer URL (ExoPlayer fetches the key from the endpoint)
 *
 * Exactly one of clearkeys / licenseServer will be present.
 */
export interface ClearKeyDRM {
  type: 'clearkey';
  /** Inline kid → key map (base64url-encoded). Present for hex "kid:key" strings. */
  clearkeys?: Record<string, string>;
  /** Remote key server URL. Present when licenseKey is an https:// URL. */
  licenseServer?: string;
}

export interface WidevineDRM {
  type: 'widevine';
  licenseServer: string;
  headers?: Record<string, string>;
}

export interface PlayReadyDRM {
  type: 'playready';
  licenseServer: string;
  headers?: Record<string, string>;
}

export type DRMConfig = ClearKeyDRM | WidevineDRM | PlayReadyDRM;

export interface ResolvedStream {
  url:          string;
  /** Leave unset when the URL does not reveal a format; native playback can infer it. */
  type?:        StreamType;
  userAgent:    string;
  /** Extra HTTP headers to pass to ExoPlayer (e.g. cookie, authorization). */
  httpHeaders?: Record<string, string>;
  /** DRM config — null/undefined means unencrypted stream. */
  drm?:         DRMConfig | null;
}

// ─── ClearKey key parser ──────────────────────────────────────────────────────



/**
 * Parses a ClearKey licenseKey string into a DRMConfig.
 *
 * Handles TWO formats:
 *   a) Hex pair:  "6f7b...aa:6578...db"   → inline clearkeys map
 *   b) URL:       "https://keys.example.com/key/123" → licenseServer
 *
 * Returns null when the string is missing, malformed, or contains null literals.
 */
export function parseClearKeyString(licenseKey: string | null | undefined): ClearKeyDRM | null {
  if (!licenseKey) return null;

  const trimmed = licenseKey.trim();

  // Reject literal "null:null" or any half-null
  if (
    trimmed === 'null:null' ||
    trimmed.startsWith('null:') ||
    trimmed.endsWith(':null')
  ) {
    console.warn('[StreamResolver] licenseKey contains null literals — ignoring DRM:', trimmed);
    return null;
  }

  // ── FIX: URL-based license server ─────────────────────────────────────────
  // Keys like "https://keys.lrl45.workers.dev/key/1106" must be passed to
  // ExoPlayer as a licenseServer URL, NOT hex-parsed (they contain ":" in
  // the protocol prefix which would break the hex splitter).
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    console.log('[StreamResolver] ClearKey licenseServer URL:', trimmed);
    return { type: 'clearkey', licenseServer: trimmed };
  }

    // "kid:key" or "kid1:key1,kid2:key2"
  const pairs = trimmed.split(',').map(p => p.trim()).filter(Boolean);
  const valid = pairs.length > 0 && pairs.every(p => {
    const [kid, key, ...rest] = p.split(':');
    return rest.length === 0 &&
      /^[0-9a-fA-F]{32}$/.test(kid ?? '') &&
      /^[0-9a-fA-F]{32}$/.test(key ?? '');
  });
  if (!valid) {
    console.warn('[StreamResolver] Malformed ClearKey licenseKey:', licenseKey);
    return null;
  }
  return {
    type: 'clearkey',
    licenseServer: `${clearKeyServerUrl()}?keys=${encodeURIComponent(pairs.join(','))}`,
  };
}

// ─── URL helpers ──────────────────────────────────────────────────────────────

export function detectStreamType(url: string): StreamType | null {
  if (!url) return null;
  if (url.startsWith('rtmp://') || url.startsWith('rtmps://')) return 'rtmp';
  if (url.startsWith('rtsp://'))                                 return 'rtsp';
  const lower = url.toLowerCase().split('?')[0].split('#')[0];
  if (lower.endsWith('.m3u8') || lower.endsWith('.m3u')) return 'm3u8';
  if (lower.endsWith('.mpd'))  return 'mpd';
  if (lower.endsWith('.mp4'))  return 'mp4';
  if (lower.endsWith('.ts'))   return 'ts';
  if (lower.endsWith('.flv'))  return 'flv';
  if (lower.endsWith('.mkv'))  return 'mkv';
  return null;
}

function typeFromContentType(ct: unknown): StreamType | null {
  if (typeof ct !== 'string' || !ct) return null;
  const s = ct.toLowerCase();
  if (s.includes('mpegurl') || s.includes('m3u8'))     return 'm3u8';
  if (s.includes('dash+xml') || s.includes('/mpd'))    return 'mpd';
  if (s.includes('/mp4') || s.includes('mpeg4'))       return 'mp4';
  if (s.includes('mp2t')  || s.includes('mpeg2'))      return 'ts';
  if (s.includes('flv'))                                return 'flv';
  if (s.includes('matroska') || s.includes('mkv'))     return 'mkv';
  return null;
}

/**
 * Returns true for PHP/opaque wrapper URLs that must NOT be pre-fetched.
 */
function isOpaqueWrapper(url: string): boolean {
  const lower = url.toLowerCase();
  return (
    lower.includes('.php')      ||
    lower.includes('/get/')     ||
    lower.includes('/stream/')  ||
    lower.includes('/live/')    ||
    lower.includes('/play/')
  );
}

function isHlsMediaPlaylist(body: string): boolean {
  return (
    body.includes('#EXT-X-TARGETDURATION') ||
    body.includes('#EXT-X-MEDIA-SEQUENCE') ||
    body.includes('#EXT-X-ENDLIST')
  );
}

export function getStreamType(url: string): StreamType | undefined {
  // Opaque live-TV endpoints commonly serve HLS despite having no extension.
  // For ordinary unknown URLs, leave the type unset so native inference can
  // handle progressive media instead of forcing an HLS manifest parser.
  return detectStreamType(url) ?? (isOpaqueWrapper(url) ? 'm3u8' : undefined);
}

// ─── StreamResolver ───────────────────────────────────────────────────────────

export class StreamResolver {

  /**
   * Resolves a StreamUrl (or a plain URL string) to a ResolvedStream.
   * Never throws — always returns a usable (possibly fallback) ResolvedStream.
   */
  static async resolve(streamUrlOrString: StreamUrl | string): Promise<ResolvedStream> {
    try {
      return await StreamResolver._resolveInternal(streamUrlOrString);
    } catch (e: any) {
      // Last-resort safety net so VideoPlayer never gets an unhandled rejection.
      const url = typeof streamUrlOrString === 'string'
        ? streamUrlOrString
        : (streamUrlOrString as StreamUrl).url ?? '';
      console.error('[StreamResolver] Unexpected error — falling back to raw URL:', e?.message ?? e);
      return { url, type: getStreamType(url), userAgent: VLC_USER_AGENT };
    }
  }

  private static async _resolveInternal(
    streamUrlOrString: StreamUrl | string,
  ): Promise<ResolvedStream> {

    const streamEntry: StreamUrl =
      typeof streamUrlOrString === 'string'
        ? { url: streamUrlOrString }
        : streamUrlOrString;

    const url = streamEntry.url ?? '';

    if (!url) {
      console.warn('[StreamResolver] Empty URL — returning empty stream');
      return { url: '', userAgent: VLC_USER_AGENT };
    }

    // ── Effective User-Agent ──────────────────────────────────────────────────
    const rawUA   = streamEntry.userAgent ?? '';
    const stripped = rawUA.startsWith('@') ? rawUA.slice(1) : rawUA;
    const looksLikeRealUA =
      stripped.length > 0 &&
      (stripped.includes('/') || stripped.toLowerCase().includes('mozilla'));
    const userAgent = looksLikeRealUA ? stripped : VLC_USER_AGENT;

    // ── Normalise HTTP headers ────────────────────────────────────────────────
    const httpHeaders: Record<string, string> | undefined = (() => {
      const raw = streamEntry.httpHeaders;
      if (!raw || Object.keys(raw).length === 0) return undefined;

      const normalised: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw)) {
        if (k.toLowerCase() === 'user-agent') continue; // handled separately
        const normKey = k.toLowerCase() === 'cookie' ? 'Cookie' : k;
        normalised[normKey] = v;
      }
      return Object.keys(normalised).length > 0 ? normalised : undefined;
    })();

    // ── Parse DRM config ──────────────────────────────────────────────────────
    let drm: DRMConfig | null = null;

    if (streamEntry.licenseType) {
      const lk = streamEntry.licenseKey;

      switch (streamEntry.licenseType) {
        case 'clearkey': {
          if (lk && lk !== 'null:null' && !lk.startsWith('null:') && !lk.endsWith(':null')) {
            const parsed = parseClearKeyString(lk);
            if (parsed) {
              drm = parsed;
              console.log(
                '[StreamResolver] ClearKey DRM:',
                parsed.licenseServer
                  ? `licenseServer=${parsed.licenseServer}`
                  : `inline keys (${Object.keys(parsed.clearkeys ?? {}).length} kid/key pairs)`,
              );
            } else {
              console.warn('[StreamResolver] ClearKey parse returned null — playing without DRM:', url);
            }
          } else {
            console.warn('[StreamResolver] ClearKey licenseKey is null/missing — playing without DRM:', url);
          }
          break;
        }

        case 'widevine':
        case 'playready':
          if (lk) {
drm = { type: streamEntry.licenseType, licenseServer: lk };
            console.log(`[StreamResolver] ${streamEntry.licenseType.toUpperCase()} DRM: licenseServer=${lk}`);
          } else {
            console.warn('[StreamResolver] DRM stream missing licenseKey (license server URL):', url);
          }
          break;

        default:
          console.warn('[StreamResolver] Unknown licenseType:', streamEntry.licenseType, '— playing without DRM');
      }
    }

    const knownType = detectStreamType(url);

    // ── 1. Direct protocols ───────────────────────────────────────────────────
    if (knownType === 'rtmp' || knownType === 'rtsp') {
      console.log(`[StreamResolver] Direct ${knownType}:`, url);
      return { url, type: knownType, userAgent, httpHeaders, drm };
    }

    // ── 2. Non-playlist direct file streams ───────────────────────────────────
    if (knownType && knownType !== 'm3u8' && knownType !== 'mpd') {
      console.log(`[StreamResolver] Direct ${knownType}:`, url);
      return { url, type: knownType, userAgent, httpHeaders, drm };
    }

    // ── 3. PHP wrapper / opaque URL ──────────────────────────────────────────
    if (isOpaqueWrapper(url)) {
      // Opaque paths often hide the actual format. A HEAD request can identify
      // MP4/DASH/HLS responses without downloading a live playlist or segment.
      // If the host rejects HEAD or omits Content-Type, retain the common IPTV
      // HLS fallback used by these wrapper endpoints.
      try {
        const probed = await StreamResolver._head(url, userAgent, httpHeaders);
        if (probed?.type) {
          console.log(`[StreamResolver] Opaque URL detected as ${probed.type}:`, probed.url);
          return { ...probed, userAgent, httpHeaders, drm };
        }
      } catch (e: any) {
        console.log('[StreamResolver] Opaque URL HEAD probe unavailable:', e?.response?.status ?? e?.message);
      }
      console.log('[StreamResolver] Opaque URL — using HLS fallback:', url);
      return { url, type: 'm3u8', userAgent, httpHeaders, drm };
    }

    // ── 4. Known m3u8 / mpd ───────────────────────────────────────────────────
    if (knownType === 'm3u8' || knownType === 'mpd') {
      const cookieValue = httpHeaders?.['Cookie'] ?? '';
      const hasSignedToken =
        url.includes('__hdnea__') ||
        url.includes('__token__') ||
        url.includes('hdntl=')    ||
        url.includes('hmac=')     ||
        cookieValue.includes('__hdnea__') ||
        cookieValue.includes('hdntl=')    ||
        cookieValue.includes('hmac=');

      if (hasSignedToken) {
        console.log(`[StreamResolver] Signed-token ${knownType} — skipping HEAD:`, url);
        return { url, type: knownType, userAgent, httpHeaders, drm };
      }

          console.log(`[StreamResolver] Known ${knownType} — passing directly:`, url);
      return { url, type: knownType, userAgent, httpHeaders, drm };
    }

    // ── 5. Unknown non-PHP URL: single GET ────────────────────────────────────
    console.log('[StreamResolver] Unknown URL — single GET:', url);
    try {
      const result = await StreamResolver._get(url, userAgent, httpHeaders);
      if (result) {
        console.log(`[StreamResolver] ✅ GET → ${result.type}:`, result.url);
        return { ...result, userAgent, httpHeaders, drm };
      }
    } catch (e: any) {
      console.log('[StreamResolver] GET failed (non-fatal):', e?.response?.status ?? e?.message);
    }

    // ── 6. Fallback ───────────────────────────────────────────────────────────
    console.warn('[StreamResolver] ⚠️ Falling back to original URL:', url);
    // Do not label an unrecognized endpoint as HLS. ExoPlayer can infer
    // progressive media from the URL; forcing HLS here turns valid MP4/TS
    // responses into misleading malformed-manifest errors.
    return { url, type: detectStreamType(url) ?? undefined, userAgent, httpHeaders, drm };
  }

  // ─── HEAD (redirect detection only) ──────────────────────────────────────

  private static async _head(
    url: string,
    userAgent: string,
    httpHeaders?: Record<string, string>,
  ): Promise<ResolvedStream | null> {
    const res = await axios.head(url, {
      maxRedirects: 10,
      timeout: 4_000,
      headers: { ...DEFAULT_STREAM_HEADERS, 'User-Agent': userAgent, ...httpHeaders },
      validateStatus: s => s < 500,
    });

   const finalUrl: string =
  (res.request as any)?.responseURL ||
  res.headers?.['x-final-url']      ||
  res.headers?.location             || '';

    const resolvedUrl = (finalUrl && finalUrl !== url) ? finalUrl : url;
    const ctType      = typeFromContentType(res.headers?.['content-type']);

    if (ctType)                         return { url: resolvedUrl, type: ctType, userAgent };
    if (finalUrl && finalUrl !== url) {
      const ext = detectStreamType(finalUrl);
      if (ext)                          return { url: finalUrl,    type: ext,    userAgent };
    }
    return null;
  }

  // ─── GET (type detection + playlist parsing for non-PHP URLs only) ────────

  private static async _get(
    url: string,
    userAgent: string,
    httpHeaders?: Record<string, string>,
  ): Promise<ResolvedStream | null> {
    const res = await axios.get(url, {
      maxRedirects: 10,
      timeout: 12_000,
      headers: { ...DEFAULT_STREAM_HEADERS, 'User-Agent': userAgent, ...httpHeaders },
      responseType: 'text',
      maxContentLength: 1024 * 200,
      validateStatus: s => s >= 200 && s < 300,
    });

    const body: string = typeof res.data === 'string' ? res.data.trim() : '';
    const finalUrl: string =
  (res.request as any)?.responseURL ||
  res.headers?.['x-final-url']      || '';

    console.log('[StreamResolver] GET', res.status, finalUrl || url);
    console.log('[StreamResolver] GET body[:200]:', body.substring(0, 200));

    const ctType = typeFromContentType(res.headers?.['content-type']);

    if (finalUrl && finalUrl !== url) {
      const ext = detectStreamType(finalUrl) ?? ctType;
      if (ext) return { url: finalUrl, type: ext, userAgent };
    }

    if (body.startsWith('http') && !body.includes('\n') && !body.includes('<')) {
      const type = detectStreamType(body) ?? ctType ?? 'm3u8';
      return { url: body, type, userAgent };
    }

    if (isHlsMediaPlaylist(body)) {
      console.log('[StreamResolver] HLS media playlist — returning playlist URL');
      return { url, type: 'm3u8', userAgent };
    }

  if (body.includes('#EXT-X-STREAM-INF')) {
  // Hand the master playlist to ExoPlayer so it can do adaptive bitrate.
  return { url: finalUrl || url, type: 'm3u8', userAgent };
}

    if (body.includes('<MPD') || body.includes('urn:mpeg:dash')) {
      const extracted = StreamResolver._parseMpd(body, finalUrl || url);
      if (extracted) return { ...extracted, userAgent };
    }

    if (body.startsWith('#EXTM3U') && !isHlsMediaPlaylist(body)) {
      const extracted = StreamResolver._parsePlainM3u(body, finalUrl || url);
      if (extracted) return { ...extracted, userAgent };
    }

    if (ctType) return { url: finalUrl || url, type: ctType, userAgent };

    return null;
  }

  // ─── Playlist parsers ─────────────────────────────────────────────────────

  private static _parseMasterPlaylist(
    body: string, baseUrl: string,
  ): Omit<ResolvedStream, 'userAgent'> | null {
    const lines    = body.split('\n').map(l => l.trim());
    const variants: { bw: number; url: string }[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
      const bwM = lines[i].match(/BANDWIDTH=(\d+)/i);
      const bw  = bwM ? parseInt(bwM[1], 10) : 0;
      const nxt = lines.slice(i + 1).find(l => l && !l.startsWith('#'));
      if (!nxt || nxt.startsWith('?')) continue;
      try {
        const varUrl = nxt.startsWith('http') ? nxt : new URL(nxt, baseUrl).toString();
        variants.push({ bw, url: varUrl });
      } catch {}
    }
    if (variants.length === 0) return null;
    variants.sort((a, b) => b.bw - a.bw);
    console.log(`[StreamResolver] Master: ${variants[0].bw}bps from ${variants.length} variants`);
    return { url: variants[0].url, type: 'm3u8' };
  }

  private static _parseMpd(
    body: string, baseUrl: string,
  ): Omit<ResolvedStream, 'userAgent'> | null {
    const m = body.match(/<BaseURL[^>]*>([^<]+)<\/BaseURL>/);
    if (m) {
      const raw = m[1].trim();
      try {
        return { url: raw.startsWith('http') ? raw : new URL(raw, baseUrl).toString(), type: 'mpd' };
      } catch {}
    }
    return { url: baseUrl, type: 'mpd' };
  }

  private static _parsePlainM3u(
    body: string, baseUrl: string,
  ): Omit<ResolvedStream, 'userAgent'> | null {
    for (const line of body.split('\n').map(l => l.trim()).filter(Boolean)) {
      if (line.startsWith('#') || line.startsWith('?')) continue;
      if (line.startsWith('http://') || line.startsWith('https://') ||
          line.startsWith('rtmp://')  || line.startsWith('rtsp://')) {
        return { url: line, type: detectStreamType(line) ?? 'm3u8' };
      }
      try {
        const resolved = new URL(line, baseUrl).toString();
        return { url: resolved, type: detectStreamType(resolved) ?? 'm3u8' };
      } catch {}
    }
    return null;
  }
}
