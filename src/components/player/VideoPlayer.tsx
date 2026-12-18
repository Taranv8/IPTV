// src/components/player/VideoPlayer.tsx
//
// HARD-RESTART ON MID-STREAM 22004 + CHANNEL-SWITCH-ONLY ADS VIA GOOGLE IMA
//
// ─── Ad architecture ──────────────────────────────────────────────────────────
//
// Ads go through react-native-video's built-in Google IMA integration
// (ExoPlayer's IMA extension on Android, the native IMA SDK on iOS) — no
// hand-rolled VAST parsing. We hand it a VAST tag URL and it fetches,
// parses, schedules, and tracks the ad itself.
//
// PROP SHAPE: ads go under the nested `source.ad` field; AdConfig is a
// discriminated union requiring `type: 'csai'` (client-side ad insertion)
// alongside `adTagUrl`:
//     source={{ uri, type, headers, ad: { type: 'csai', adTagUrl } }}
// If you upgrade react-native-video and this stops typechecking, trust the
// compiler error over this comment — the shape has moved around across
// versions historically.
//
// You must also enable IMA natively before any of this does anything:
//   iOS Podfile:            $RNVideoUseGoogleIMA=true
//   Android build.gradle:   useExoplayerIMA = true
//
// ─── When ads are allowed to play (channel-switch only, never mid-stream) ────
//
// There is no periodic mid-roll timer. An ad can ONLY be triggered by a
// genuine channel change, and even then not immediately:
//
//   1. Channel change is always instant and ad-free at the moment of the
//      switch — we never attach an ad tag to a channel's first mount. This
//      is what makes flipping through channels quickly feel completely
//      normal, the way changing channels on cable does.
//
//   2. Once that channel's content has been playing stably for
//      AdService.channelSettleDelayMs (remote-configurable — see
//      remoteConfigService.ts / AdService.ts), we check
//      AdService.shouldPlayOnChannelChange(). Only a viewer who actually
//      stopped and watched something ever becomes eligible for an ad —
//      someone surfing past 5 channels in 3 seconds never does.
//
//   3. If eligible, we attach adTagUrl AND bump streamRestartKey to force a
//      fresh <Video> mount — there is no imperative "request an ad now"
//      API, IMA only requests the tag on mount/prop attach. This costs a
//      brief reconnect, same as the existing hard-restart path already
//      costs for mid-stream 22004 recovery.
//
// `pendingSettleCheckRef` is the guard that keeps this to "channel switch
// only": it's armed exclusively from the channel-change effect, and
// consumed (cleared) the first time content becomes ready afterwards. A
// mid-stream hard-restart (22004 recovery) or source-failover reconnect
// never sets this flag, so neither can ever accidentally trigger a bonus
// ad — only a real channel change can.
//
// Ad lifecycle (start/end/error) is driven entirely by onReceiveAdEvent —
// see handleAdEvent below. The live-TV failover machinery (hard-restart,
// source cycling, stall watchdog, health reporting) is untouched for
// `mode === 'content'`.
//
// ── AD-PREFETCH FIX ─────────────────────────────────────────────────────────
// Previously, the settle-check timer decided "yes, show an ad" and only
// THEN set adTagUrl + bumped streamRestartKey — meaning the fresh <Video>
// mount was the first moment IMA ever touched the VAST tag. The viewer sat
// through a generic "Buffering…" spinner while IMA did a cold VAST fetch +
// parse + media-file selection, with zero warning it was coming, right
// after already waiting for the channel itself to load.
//
// Now AdPrefetchService.prefetch() is kicked off in parallel with the
// settle delay (as soon as the fast eligibility checks — kill switch,
// session cap, cooldown — say an ad is worth considering), so by the time
// the settle timer fires we usually already know whether there's a
// fillable ad. The settle check gates on that result (with a small bounded
// extra wait if the prefetch hasn't landed yet) and skips the ad entirely
// — no remount, no spinner — if it's not confirmed ready in time. This
// can't make IMA's own native ad request literally zero-latency (this
// library only accepts an adTagUrl, there's no way to hand it a
// pre-parsed VAST response), but it does mean we never force a remount +
// spinner cycle for a tag that turns out empty or slow, and the ad
// server/CDN connection is already warm by the time IMA requests it for
// real.
//
// ── LIVE-EDGE CATCH-UP ON AD END ────────────────────────────────────────────
// Live content keeps moving forward for the whole duration of an ad break.
// Previously we only caught up to the live edge reactively, after
// ExoPlayer threw EXO_BEHIND_LIVE_WINDOW (21002). Now handleAdEvent
// proactively calls seekToLiveEdge() the instant the ad break ends, so the
// transition back to content doesn't have to wait for that error to fire
// and be recovered from.
//
// ── ASPECT RATIO ────────────────────────────────────────────────────────────
// `aspectMode` prop: 'fit' | 'fill' | 'stretch' | '16:9' | '4:3'.
// Changing it never remounts <Video> or touches the stream — it only
// changes layout + resizeMode, so there is no reconnect, and failover /
// stall / ad logic is untouched. Ads always play in 'fit' so creatives are
// never cropped or distorted.
// ─────────────────────────────────────────────────────────────────────────────

import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import {
  View,
  StyleSheet,
  ActivityIndicator,
  Text,
  Platform,
  AppState,
  AppStateStatus,
} from 'react-native';
import Video, {
  OnLoadData,
  DRMType,
  ViewType,
  SelectedTrackType,
  SelectedVideoTrackType,
} from 'react-native-video';
import { Channel } from '../../types/channel';
import {
  StreamResolver,
  ResolvedStream,
  DRMConfig,
  ClearKeyDRM,
  getStreamType,
  VLC_USER_AGENT,
  parseClearKeyString,
} from '../../services/stream/StreamResolver';
import { StreamHealthService, HealthMap } from '../../services/stream/StreamHealthService';
import { VideoErrorBoundary } from './VideoErrorBoundary';
import BufferBar, {
  bufferProgress,
  EMPTY_BUFFER_STATS,
  seekController,
  LIVE_SNAP,
} from './BufferBar';
import AdService from '../../services/ads/AdService';
import AdPrefetchService from '../../services/ads/AdPrefetchService';

// ─── Timing constants ─────────────────────────────────────────────────────────

const STALL_TIMEOUT_MS     = 20_000;   // sustained stall → try the next source
const STARTUP_TIMEOUT_MS   = 15_000;   // never reached first frame → next source
const QUALITY_RECOVER_MS   = 90_000;   // lift the quality cap after this long
const RETRY_DELAY_MS       =  2_000;
const INTER_CYCLE_DELAY_MS =  6_000;

// Bounded extra wait for the ad prefetch at settle-check time, in case it
// hasn't landed yet even though it was kicked off in parallel with the
// settle delay. Bounded so a slow/hanging ad server can never make the
// viewer wait indefinitely — worst case we just skip the ad this switch.
const AD_PREFETCH_GRACE_MS = 1500;

// ─── Hard-restart config ──────────────────────────────────────────────────────
const MAX_HARD_RESTARTS = 1;

// ─── ExoPlayer error codes ────────────────────────────────────────────────────

const EXO_BEHIND_LIVE_WINDOW    = 21002;
const EXO_NETWORK_FAILED        = 22001;
const EXO_BAD_HTTP_STATUS       = 22004;
const EXO_MANIFEST_MALFORMED    = 23002;
const EXO_CONTAINER_UNSUPPORTED = 23003;

const SKIP_NOW_CODES = new Set([
  EXO_BAD_HTTP_STATUS,
  EXO_MANIFEST_MALFORMED,
  EXO_CONTAINER_UNSUPPORTED,
  26001, 26002, 26003, 26004, 26006, 26007, 26008,
]);
// ─── Buffer config (tuned for live TV) ───────────────────────────────────────

const BUFFER_CONFIG = {
  minBufferMs: 30000,
  maxBufferMs: 60000,
  bufferForPlaybackMs: 2500,
  bufferForPlaybackAfterRebufferMs: 5000,
  backBufferDurationMs: 0,
  cacheSizeMB: 200,
  live: {
  minOffsetMs: 10000,
  targetOffsetMs: 20000,
  maxOffsetMs: 40000,
},
} as const;

const ACCEPT_HEADER =
  'application/x-mpegURL, application/vnd.apple.mpegurl, audio/mpegurl, application/dash+xml, video/mp4, */*';

// ─── IMA ad-event name buckets ────────────────────────────────────────────────
//
// react-native-video's onReceiveAdEvent event names differ slightly between
// Android and iOS, and real-world reports (TheWidlarzGroup/react-native-video
// issues #4423, #4688) show occasional duplicated/missing events across both
// platforms. Bucketing multiple possible event names — rather than relying on
// one exact name — makes this resilient to that flakiness.

const AD_START_EVENTS = new Set([
  'STARTED',
  'LOADED',
  'CONTENT_PAUSE_REQUESTED', // Android
  'AD_BREAK_STARTED',        // iOS
]);

const AD_END_EVENTS = new Set([
  'ALL_ADS_COMPLETED',
  'COMPLETED',
  'CONTENT_RESUME_REQUESTED', // Android
  'AD_BREAK_ENDED',           // iOS
]);

const AD_ERROR_EVENTS = new Set(['AD_ERROR', 'ERROR']);

// Derived from <Video>'s own prop types rather than hand-typed, so this
// always matches whatever event union your installed react-native-video
// version actually exposes (it varies by version — see the TS errors this
// was written to fix).
// Stable prop objects — inline literals would create a new object identity
// on every render and trigger needless native prop updates.
const AUDIO_TRACK_SYSTEM = { type: SelectedTrackType.SYSTEM } as const;
const TEXT_TRACK_DISABLED = { type: SelectedTrackType.DISABLED } as const;

type AdEventHandler = NonNullable<React.ComponentProps<typeof Video>['onReceiveAdEvent']>;
type AdEvent = Parameters<AdEventHandler>[0];

// Same trick for onProgress — gives { currentTime, playableDuration,
// seekableDuration } (+ currentPlaybackTime on Android, untyped).
type ProgressHandler = NonNullable<React.ComponentProps<typeof Video>['onProgress']>;
type ProgressEvent = Parameters<ProgressHandler>[0];

// Same idea for the `source` prop — lets TS validate the `ad: { type: 'csai', adTagUrl }`
// shape against your actual installed version instead of a guessed shape.
type VideoSourceProp = React.ComponentProps<typeof Video>['source'];

// ─── DRM mapper ───────────────────────────────────────────────────────────────

type DRMProp = {
  type: DRMType;
  clearkeys?: Record<string, string>;
  licenseServer?: string;
  headers?: Record<string, string>;
} | null;

function toDRMTypeProp(config: DRMConfig): DRMProp {
  switch (config.type) {
    case 'clearkey': {
      const ck = config as ClearKeyDRM;
      if (ck.clearkeys && Object.keys(ck.clearkeys).length > 0)
        return { type: DRMType.CLEARKEY, clearkeys: ck.clearkeys };
      if (ck.licenseServer)
        return { type: DRMType.CLEARKEY, licenseServer: ck.licenseServer };
      console.warn('[VideoPlayer] ClearKeyDRM unusable — no clearkeys and no licenseServer');
      return null;
    }
    case 'widevine':
      return { type: DRMType.WIDEVINE, licenseServer: config.licenseServer, headers: config.headers };
    case 'playready':
      return { type: DRMType.PLAYREADY, licenseServer: config.licenseServer, headers: config.headers };
    default:
      console.warn('[VideoPlayer] Unknown DRM type:', (config as any).type);
      return null;
  }
}

// ─── ErrorReporter shim ───────────────────────────────────────────────────────

async function safeReport(msg: string, code: string, extras: Record<string, unknown>) {
  try {
    const mod = require('../../services/error/ErrorReporter');
    const r   = mod?.ErrorReporter ?? mod?.default;
    if (r && typeof r.report === 'function') await r.report(new Error(msg), code, extras);
  } catch {}
}

// ─── Spinner status ───────────────────────────────────────────────────────────

interface SpinnerStatus { visible: boolean; label: string; error: string | null }

const RESOLVING:     SpinnerStatus = { visible: true,  label: 'Resolving stream…',  error: null };
const LOADING:       SpinnerStatus = { visible: true,  label: 'Loading channel…',   error: null };
const BUFFERING:     SpinnerStatus = { visible: true,  label: 'Buffering…',         error: null };
const RECONNECTING:  SpinnerStatus = { visible: true,  label: 'Reconnecting…',      error: null };
const HIDDEN:        SpinnerStatus = { visible: false, label: '',                   error: null };

function errorStatus(label: string, error: string): SpinnerStatus {
  return { visible: true, label, error };
}

function formatCountdown(totalSeconds: number): string {
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

// ─── Playback requests (from the screen chrome — not from the channel API) ──
//
// The home screen owns the settings UI. It sends a request here; this player
// applies what it can without touching failover, stall recovery, or ads.
//
// • serverIndex  — switches to channel.streamUrls[index] (a real source change).
// • qualityTrackIndex — explicit rendition selected from ExoPlayer's manifest
//                       track list. Undefined preserves adaptive selection.
// • audioTrackIndex   — explicit audio track selected from ExoPlayer's track list.
// • muted        — silences the stream.

export interface PlaybackRequest {
  serverIndex?: number;
  /** Explicit track selections. Undefined keeps ExoPlayer's current auto/system behavior. */
  qualityTrackIndex?: number | null;
  audioTrackIndex?: number | null;
  muted?: boolean;
}

type ManifestTrack = { index: number; title?: string; language?: string };

// ─── Aspect ratio ─────────────────────────────────────────────────────────────
//
// • fit     — whole picture visible, black bars where needed (default).
// • fill    — covers the screen, edges cropped, no distortion.
// • stretch — covers the screen, picture distorted to fit.
// • 16:9 / 4:3 — picture is drawn in a centred box of that shape and
//   stretched to it. Fixes channels flagged with the wrong ratio.
//
// Changing this never remounts <Video> or touches the stream.

export type AspectMode = 'fit' | 'fill' | 'stretch' | '16:9' | '4:3';

export const ASPECT_MODES: { mode: AspectMode; label: string }[] = [
  { mode: 'fit',     label: 'Fit' },
  { mode: 'fill',    label: 'Fill' },
  { mode: 'stretch', label: 'Stretch' },
  { mode: '16:9',    label: '16:9' },
  { mode: '4:3',     label: '4:3' },
];

export function aspectLabel(mode: AspectMode): string {
  return ASPECT_MODES.find(a => a.mode === mode)?.label ?? 'Fit';
}

export function nextAspectMode(mode: AspectMode): AspectMode {
  const i = ASPECT_MODES.findIndex(a => a.mode === mode);
  return ASPECT_MODES[(i + 1) % ASPECT_MODES.length].mode;
}

const FORCED_RATIO: Partial<Record<AspectMode, number>> = {
  '16:9': 16 / 9,
  '4:3':  4 / 3,
};

type ResizeModeProp = NonNullable<React.ComponentProps<typeof Video>['resizeMode']>;

function resizeModeFor(mode: AspectMode): ResizeModeProp {
  switch (mode) {
    case 'fill':    return 'cover' as ResizeModeProp;
    case 'stretch':
    case '16:9':
    case '4:3':     return 'stretch' as ResizeModeProp;
    default:        return 'contain' as ResizeModeProp;
  }
}

// ─── Props ────────────────────────────────────────────────────────────────────

interface Props {
  channel: Channel;
  fullscreen?: boolean;
  paused?: boolean;
  onFullscreenDismiss?: () => void;
  /** Settings sent from the screen that owns the player chrome. */
  playback?: PlaybackRequest;
  onAudioTracksChange?: (tracks: ManifestTrack[]) => void;
  onVideoTracksChange?: (tracks: { index: number; bitrate?: number; height?: number; width?: number }[]) => void;
  /** Picture shape. Changing it does not reconnect the stream. */
  aspectMode?: AspectMode;
  /**
   * Built-in downloaded-buffer bar at the bottom of the video (default true).
   * Screens with their own chrome (AdvancedUI) pass false and render
   * <BufferBar/> inside their overlay instead.
   */
  showBufferBar?: boolean;
}

// ─── Inner player ─────────────────────────────────────────────────────────────

const VideoPlayerInner: React.FC<Props> = ({
  channel,
  fullscreen = false,
  paused = false,
  onFullscreenDismiss,
  playback,
  onAudioTracksChange,
  onVideoTracksChange,
  aspectMode = 'fit',
  showBufferBar = true,
}) => {

  const [stream,           setStream]           = useState<ResolvedStream | null>(null);
  const [spinner,          setSpinner]          = useState<SpinnerStatus>(RESOLVING);
  const [containerReady,   setContainerReady]   = useState(false);
  const [streamRestartKey, setStreamRestartKey] = useState(0);
  // 0 = no cap (ExoPlayer's own adaptive switching). >0 = bits/sec ceiling.
  const [maxBitRate, setMaxBitRate] = useState(0);
  // Container size — needed to draw a forced 16:9 / 4:3 box.
  const [box, setBox] = useState({ w: 0, h: 0 });

  // Short "Aspect · 4:3" toast when the mode changes (not on first mount).
  const [aspectToast, setAspectToast] = useState<string | null>(null);
  const firstAspectRef      = useRef(true);
  const aspectToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (firstAspectRef.current) { firstAspectRef.current = false; return; }
    setAspectToast(aspectLabel(aspectMode));
    if (aspectToastTimerRef.current) clearTimeout(aspectToastTimerRef.current);
    aspectToastTimerRef.current = setTimeout(() => setAspectToast(null), 1500);
  }, [aspectMode]);

  useEffect(() => () => {
    if (aspectToastTimerRef.current) clearTimeout(aspectToastTimerRef.current);
  }, []);

  // 'content' = playing a channel normally (all existing failover logic
  // applies). 'ad' = IMA is currently rendering an ad break on top of / in
  // place of the content. Driven entirely by onReceiveAdEvent now.
  const [mode,        setMode]        = useState<'content' | 'ad'>('content');
  const [adRemaining, setAdRemaining] = useState(0); // best-effort countdown; Android AD_PROGRESS only

  // Set right before a fresh <Video> mount when the settle check (below)
  // decides an ad should play. Cleared once IMA signals the ad break ended.
  const [adTagUrl, setAdTagUrl] = useState<string | undefined>(undefined);

  // Manifest tracks are reported to the screen that owns the playback controls.

  const videoRef      = useRef<any>(null);
  const cancelledRef  = useRef(false);
  const stallTimersRef   = useRef<ReturnType<typeof setTimeout>[]>([]);
  const recoverTimerRef  = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cappedRef        = useRef(false);
  const videoTracksRef   = useRef<{ index: number; bitrate?: number; height?: number }[]>([]);
  const rebufferTimesRef = useRef<number[]>([]);
  const pausedRef        = useRef(paused);
  pausedRef.current      = paused;
    const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hasLoadedOnce = useRef(false);

  // Source round-robin (content only)
  const sourceIndexRef  = useRef(0);
  const triedInCycleRef = useRef(0);
  const totalSourcesRef = useRef(0);

  // Hard-restart tracking (content only)
  const hardRestartCountRef = useRef(0);
  const currentEntryRef     = useRef<any>(null);

  // Stream health (content only)
  const healthRef     = useRef<HealthMap>({});
  const sortedUrlsRef = useRef<NonNullable<Channel['streamUrls']>>([]);

  // Armed once, from the channel-change effect only, and consumed the first
  // time content becomes ready afterwards. This is what keeps ads tied
  // strictly to genuine channel switches — a hard-restart or source-cycling
  // reconnect never sets it, so neither can ever trigger a bonus ad.
  const pendingSettleCheckRef = useRef(false);
  const settleTimerRef        = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Bumped on every loadChannel() call; lets a stale in-flight async op
  // recognize it's been superseded and bail out instead of clobbering newer
  // state.
  const loadGenRef      = useRef(0);

  // Largest "buffered ahead" seen since the channel loaded — fallback scale
  // for live streams whose seekable window duration ExoPlayer doesn't report.
  const maxAheadRef     = useRef(0);
// Last onProgress values — the seek bridge needs them to turn a tapped
// fraction into seconds.
const lastProgressRef = useRef({ currentTime: 0, playableDuration: 0, seekableDuration: 0 });
// True after the viewer rewinds from live (drives the "GO LIVE" chip).
const behindLiveRef   = useRef(false);
  // Server index the UI has asked for, and the index this player has already
  // applied. Channel load always starts at source 0; a later request switches
  // source without going through the error/failover path.
  const requestedServerRef = useRef(0);
  requestedServerRef.current = playback?.serverIndex ?? 0;
  const appliedServerRef = useRef(0);
  const applyServerRef = useRef<(index: number) => void>(() => {});

  // Stable refs
  const streamRef     = useRef<ResolvedStream | null>(null);
  const channelRef    = useRef(channel);
  const modeRef       = useRef<'content' | 'ad'>('content');
  const appActiveRef  = useRef(true);
  useEffect(() => { streamRef.current = stream; },   [stream]);
  useEffect(() => { channelRef.current = channel; }, [channel]);
  useEffect(() => { modeRef.current = mode; },       [mode]);

  const reconnectRef       = useRef<(skipNow?: boolean) => Promise<void>>(async () => {});
  const scheduleRetryRef   = useRef<(skipNow?: boolean) => void>(() => {});
  const loadChannelRef     = useRef<() => Promise<void>>(async () => {});

  // ── AppState ──────────────────────────────────────────────────────────────

  const appStateRef = useRef<AppStateStatus>(AppState.currentState);
  const [appActive, setAppActive] = useState(true);

  useEffect(() => {
    const sub = AppState.addEventListener('change', next => {
      const was = appStateRef.current === 'active';
      const now  = next === 'active';
      appStateRef.current = next;
      if (was !== now) setAppActive(now);
    });
    return () => sub.remove();
  }, []);

  useEffect(() => { appActiveRef.current = appActive; }, [appActive]);

  // ── Timer helpers ─────────────────────────────────────────────────────────

   const clearStallTimer = useCallback(() => {
    stallTimersRef.current.forEach(clearTimeout);
    stallTimersRef.current = [];
  }, []);

  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current) { clearTimeout(retryTimerRef.current); retryTimerRef.current = null; }
  }, []);

  const clearAllTimers = useCallback(() => {
    clearStallTimer();
    clearRetryTimer();
  }, [clearStallTimer, clearRetryTimer]);

  const clearSettleTimer = useCallback(() => {
    if (settleTimerRef.current) { clearTimeout(settleTimerRef.current); settleTimerRef.current = null; }
  }, []);

  // ── Live-edge seek ────────────────────────────────────────────────────────

  const seekToLiveEdge = useCallback(() => {
    if (!videoRef.current || cancelledRef.current) return;
    behindLiveRef.current = false;            // ← NEW
    console.log('[VideoPlayer] 🔁 Seeking to live edge');
    try {
      videoRef.current.seek(Number.MAX_SAFE_INTEGER);
    } catch {
      scheduleRetryRef.current();
    }
  }, []);
  // ── Quality cap ───────────────────────────────────────────────────────────
  // ExoPlayer already adapts to bandwidth on its own. This is the fast path
  // for when it's too slow to react: pin to the lowest variant, then let it
  // try higher again after QUALITY_RECOVER_MS. No remount, no reconnect.

   const handleVideoTracks = useCallback((e: any) => {
    const tracks = (e?.videoTracks ?? []) as { index: number; bitrate?: number; height?: number; width?: number }[];
    videoTracksRef.current = tracks; // raw list — used by degradeQuality, unchanged

    // UI list: real video renditions only, no duplicates, best quality first
    const seen = new Set<string>();
    const uiTracks = tracks
      .filter(t => (t.height ?? 0) > 0 || (t.width ?? 0) > 0)
      .filter(t => {
        const k = `${t.width}x${t.height}@${t.bitrate}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      })
      .sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.bitrate ?? 0) - (a.bitrate ?? 0));
    onVideoTracksChange?.(uiTracks);
    console.log(
      `[VideoPlayer] 🎞️ ${tracks.length} video track(s): ` +
      tracks.map(t => `${t.height ?? '?'}p@${Math.round((t.bitrate ?? 0) / 1000)}k`).join(', '),
    );
  }, [onVideoTracksChange]);

  const handleAudioTracks = useCallback((e: any) => {
    const raw = (e?.audioTracks ?? []) as ManifestTrack[];
    const seen = new Set<string>();
    const tracks = raw.filter(t => {
      const k = (t.language || t.title) ? `${t.language ?? ''}|${t.title ?? ''}` : `idx-${t.index}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    onAudioTracksChange?.(tracks);
  }, [onAudioTracksChange]);

  const degradeQuality = useCallback((why: string) => {
    const tracks = videoTracksRef.current.filter(t => (t.bitrate ?? 0) > 0);
    if (cappedRef.current || tracks.length < 2) return; // nothing lower to switch to
    const lowest = Math.min(...tracks.map(t => t.bitrate as number));
    cappedRef.current = true;
    console.log(`[VideoPlayer] 📉 ${why} → capping to lowest quality (${lowest}bps)`);
    setMaxBitRate(lowest);
    if (recoverTimerRef.current) clearTimeout(recoverTimerRef.current);
    recoverTimerRef.current = setTimeout(() => {
      console.log('[VideoPlayer] 📈 Lifting quality cap');
      cappedRef.current = false;
      setMaxBitRate(0);
    }, QUALITY_RECOVER_MS);
  }, []);
  // ── Source advance (content only) ─────────────────────────────────────────

  const advanceSource = useCallback((): { url: string; entry: any } | null => {
    const urls = sortedUrlsRef.current.length
      ? sortedUrlsRef.current
      : (channel.streamUrls ?? []);

    if (urls.length === 0) return null;

    totalSourcesRef.current = urls.length;
    triedInCycleRef.current += 1;

    const idx              = sourceIndexRef.current % urls.length;
    sourceIndexRef.current = (idx + 1) % urls.length;

    const entry = urls[idx];
    const stat  = healthRef.current[entry?.url ?? ''];
    const tag   = stat ? `score=${stat.score} dead=${stat.isDead}` : 'new/unknown';

    console.log(
      `[VideoPlayer] 🔀 Source ${idx + 1}/${urls.length}: ` +
      `"${entry?.source ?? 'unknown'}" [${tag}] — ${entry?.url}`,
    );

    return { url: entry?.url, entry };
  }, [channel.streamUrls]);

  // ── Build ResolvedStream from a StreamUrl entry (content only) ───────────

  const buildStreamDirect = useCallback((entry: any): ResolvedStream => {
    const url = typeof entry === 'string' ? entry : entry?.url ?? '';

    const rawUA    = entry?.userAgent ?? '';
    const stripped = rawUA.startsWith('@') ? rawUA.slice(1) : rawUA;
    const looksReal =
      stripped.length > 0 &&
      (stripped.includes('/') || stripped.toLowerCase().includes('mozilla'));
    const userAgent = looksReal ? stripped : VLC_USER_AGENT;

    const rawHeaders = entry?.httpHeaders;
    const httpHeaders: Record<string, string> | undefined = (() => {
      if (!rawHeaders || Object.keys(rawHeaders).length === 0) return undefined;
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(rawHeaders)) {
        if (k.toLowerCase() === 'user-agent') continue;
        out[k.toLowerCase() === 'cookie' ? 'Cookie' : k] = v as string;
      }
      return Object.keys(out).length > 0 ? out : undefined;
    })();

       const lt = entry?.licenseType;
    const lk = entry?.licenseKey;
    let drm: ResolvedStream['drm'] = null;
    if (lt && lk) {
      if (lt === 'clearkey') drm = parseClearKeyString(lk);
      else if (lt === 'widevine' || lt === 'playready') drm = { type: lt, licenseServer: lk };
    }
    return { url, type: getStreamType(url), userAgent, httpHeaders, drm };
  }, []);

  // ── Hard restart — same source URL, new <Video> instance (content only) ──
  //
  // NOTE: deliberately does not touch pendingSettleCheckRef/adTagUrl. A
  // 22004 recovery is not a channel switch and must never be able to
  // trigger an ad.

  const hardRestartStream = useCallback(() => {
    if (cancelledRef.current) return;

    const entry = currentEntryRef.current;
    if (!entry) {
      scheduleRetryRef.current(true);
      return;
    }

    hardRestartCountRef.current += 1;
    hasLoadedOnce.current = false;
    clearAllTimers();

    const resolved = buildStreamDirect(entry);
    console.log(
      `[VideoPlayer] 🔄 Hard restart #${hardRestartCountRef.current}` +
      ` on same source: ${resolved.url}`,
    );

    setSpinner(RECONNECTING);
    setStream({ ...resolved });
    setStreamRestartKey(k => k + 1);
  }, [buildStreamDirect, clearAllTimers]);

  // ── Full reconnect — advance source (content only) ───────────────────────

  const reconnect = useCallback(async (skipNow = false) => {
    if (cancelledRef.current) return;

    hasLoadedOnce.current   = false;
    hardRestartCountRef.current = 0;
    currentEntryRef.current = null;
    clearAllTimers();

       const urls = sortedUrlsRef.current.length
      ? sortedUrlsRef.current
      : (channelRef.current.streamUrls ?? []);
    totalSourcesRef.current = urls.length;

    if (urls.length === 0) {
      setSpinner(errorStatus('No sources available', 'No stream sources configured for this channel'));
      return;
    }

    // Check BEFORE advancing: if every source already had its turn this
    // cycle, wait, then start a fresh cycle (which really loads a source).
    if (triedInCycleRef.current >= urls.length) {
      const secs = INTER_CYCLE_DELAY_MS / 1_000;
      console.warn(`[VideoPlayer] All ${urls.length} sources failed — waiting ${secs}s`);
      setSpinner(errorStatus(`All sources failed — retrying in ${secs}s…`, ''));
      triedInCycleRef.current = 0;
      retryTimerRef.current   = setTimeout(() => {
        if (!cancelledRef.current) reconnectRef.current();
      }, INTER_CYCLE_DELAY_MS);
      return;
    }

    const next = advanceSource();
    if (!next) {
      setSpinner(errorStatus('No sources available', 'No stream sources configured for this channel'));
      return;
    }

    setSpinner({
      ...LOADING,
      label: `Trying source… (${Math.min(triedInCycleRef.current, totalSourcesRef.current)}/${totalSourcesRef.current})`,
    });

    currentEntryRef.current = next.entry ?? next.url;
    const resolved = buildStreamDirect(next.entry ?? next.url);
      console.log(`[VideoPlayer] ⚡ Direct → ${resolved.type}: ${resolved.url}`);
    setAdTagUrl(undefined);               // a recovery reconnect must never carry an ad
    setStream({ ...resolved });
    setStreamRestartKey(k => k + 1);      // force a fresh <Video> even for the same URL
  }, [advanceSource, buildStreamDirect, clearAllTimers]);

  useEffect(() => { reconnectRef.current = reconnect; }, [reconnect]);

  const scheduleRetry = useCallback((skipNow = false) => {
    if (cancelledRef.current) return;
    clearRetryTimer();
    retryTimerRef.current = setTimeout(() => {
      if (!cancelledRef.current) reconnectRef.current(skipNow);
    }, skipNow ? 0 : RETRY_DELAY_MS);
  }, [clearRetryTimer]);

  useEffect(() => { scheduleRetryRef.current = scheduleRetry; }, [scheduleRetry]);

  // ── Content load — extracted so it can run both on channel change AND ────
  // ── right after streamRestartKey bumps for the settle-triggered ad ───────
  //
  // FIX: health fetch no longer gates the first resolve() attempt. Health
  // is only used to pick the BEST first source; the first resolve now
  // starts immediately against the channel's own source order, and health
  // is applied in the background as soon as it lands (affecting fallback
  // ordering only, never blocking the attempt already in flight).

  const loadChannel = useCallback(async () => {
    const myGen = ++loadGenRef.current;
    const ch = channelRef.current;

    clearAllTimers();
    hasLoadedOnce.current        = false;
    hardRestartCountRef.current  = 0;
    currentEntryRef.current      = null;
    sourceIndexRef.current       = 0;
    triedInCycleRef.current      = 0;
    healthRef.current            = {};
    maxAheadRef.current          = 0;

    sortedUrlsRef.current   = ch.streamUrls ?? [];
    totalSourcesRef.current = sortedUrlsRef.current.length;

    setMode('content');
    setStream(null);
    setSpinner(RESOLVING);
    setStreamRestartKey(0);
    bufferProgress.set(EMPTY_BUFFER_STATS);

    console.log(`[VideoPlayer] ── "${ch.name}" | ${totalSourcesRef.current} source(s)`);

    // Kick off health in parallel — do NOT await it before resolving.
    // Previously this was `await`ed here, meaning the first stream resolve
    // couldn't even start until this network round-trip finished. Now the
    // first attempt uses the channel's own source order immediately, and
    // health (when it lands) only reorders sources for later fallback
    // attempts.
    const healthPromise = StreamHealthService.fetchHealth(ch.id);
    healthPromise.then(health => {
      if (cancelledRef.current || loadGenRef.current !== myGen) return;
      healthRef.current       = health;
      const sorted            = StreamHealthService.sort(ch.streamUrls ?? [], health);
      sortedUrlsRef.current   = sorted;
      totalSourcesRef.current = sorted.length;

      const deadCount = sorted.filter(e => health[e.url]?.isDead).length;
      if (deadCount > 0) {
        console.log(
          `[VideoPlayer] 💀 ${deadCount}/${sorted.length} sources marked dead — sorted to back`,
        );
      }
    }).catch(e => {
      console.warn('[VideoPlayer] Health fetch failed (non-blocking):', e?.message ?? e);
    });

    if (cancelledRef.current || loadGenRef.current !== myGen) return;

    const firstEntry = sortedUrlsRef.current[0] ?? ch.streamUrl;

    let resolved: ResolvedStream | null = null;
    try {
      resolved = await StreamResolver.resolve(firstEntry);
      sourceIndexRef.current  = 1;
      triedInCycleRef.current = 1;
    } catch (e: any) {
      console.error('[VideoPlayer] Initial resolve error:', e?.message ?? e);
    }

    if (cancelledRef.current || loadGenRef.current !== myGen) return;

    if (resolved) {
      console.log(`[VideoPlayer] ✅ Initial → ${resolved.type}: ${resolved.url}`);
      currentEntryRef.current = firstEntry;
      setStream(resolved);
      setSpinner(LOADING);
    } else {
      reconnectRef.current(true);
    }
  }, [clearAllTimers]);

  useEffect(() => { loadChannelRef.current = loadChannel; }, [loadChannel]);

  // ── Manual server change (UI request — not an error failover) ────────────
  //
  // Uses the same resolver as the initial load so DRM and headers stay
  // intact. Does not arm a new ad, and does not walk the stall/retry path.
  // Bumps loadGen so an in-flight channel resolve cannot overwrite the pick.

  const applyServer = useCallback((index: number) => {
    const urls = channelRef.current.streamUrls ?? [];
    if (urls.length === 0 || cancelledRef.current) return;

    const safe = Math.max(0, Math.min(index, urls.length - 1));
    const entry = urls[safe];
    const myGen = ++loadGenRef.current;

    clearSettleTimer();
    setAdTagUrl(undefined);
    hasLoadedOnce.current = false;
    hardRestartCountRef.current = 0;
    triedInCycleRef.current = 0;
    currentEntryRef.current = entry;

    const sorted = sortedUrlsRef.current.length ? sortedUrlsRef.current : urls;
    const sortedIdx = sorted.findIndex(e => e?.url === entry.url);
    const cursor = sortedIdx >= 0 ? sortedIdx : safe;
    sourceIndexRef.current = (cursor + 1) % Math.max(sorted.length, 1);

    clearAllTimers();
    setSpinner(LOADING);

    console.log(`[VideoPlayer] 🖧 Server request → ${safe + 1}/${urls.length}: ${entry.url}`);

    StreamResolver.resolve(entry).then(resolved => {
      if (cancelledRef.current || loadGenRef.current !== myGen) return;
      setStream({ ...resolved });
      setStreamRestartKey(k => k + 1);
    }).catch((e: any) => {
      if (cancelledRef.current || loadGenRef.current !== myGen) return;
      console.error('[VideoPlayer] Server switch resolve error:', e?.message ?? e);
      reconnectRef.current(true);
    });
  }, [clearAllTimers, clearSettleTimer]);

  useEffect(() => { applyServerRef.current = applyServer; }, [applyServer]);

  // ── Post-switch ad check (the only place an ad can ever be triggered) ────
  //
  // Fires once, AdService.channelSettleDelayMs after content from a genuine
  // channel change first becomes ready (see the pendingSettleCheckRef gate
  // in handleReadyForDisplay). If the viewer is still watching this channel
  // at that point — not mid-flip to another one — and AdService says an ad
  // is due, we attach the tag and force a fresh mount to insert it.
  //
  // FIX: an ad is only ever attached once AdPrefetchService confirms the
  // tag actually has fill. The prefetch is kicked off immediately (in
  // parallel with the settle delay itself) so it's usually already
  // resolved by the time we need an answer; if it hasn't landed yet we
  // wait a small bounded extra window (AD_PREFETCH_GRACE_MS) rather than
  // blocking indefinitely. If the prefetch never confirms fill in time, we
  // skip the ad for this channel switch entirely — no remount, no spinner,
  // no interruption on uncertainty.
  const scheduleSettleAdCheck = useCallback(() => {
    clearSettleTimer();
    // Start warming this now — runs alongside the settle delay below, so
    // by the time the timer fires we usually already know the answer.
    if (AdService.shouldPlayOnChannelChange()) {
      AdPrefetchService.prefetch();
    }

    const delay = AdService.channelSettleDelayMs;
    settleTimerRef.current = setTimeout(async () => {
      if (cancelledRef.current || modeRef.current !== 'content') return;
      if (!appActiveRef.current) return;
      if (!hasLoadedOnce.current) return; // still buffering/failing over — don't pile an ad on top

      if (!AdService.shouldPlayOnChannelChange()) return;

      // Bounded extra wait in case the prefetch is still in flight — bounded
      // so a slow/hanging ad server can never make the viewer wait
      // indefinitely; worst case we just skip the ad this switch.
      const result = await Promise.race([
        AdPrefetchService.prefetch(),
        new Promise<null>(resolve => setTimeout(() => resolve(null), AD_PREFETCH_GRACE_MS)),
      ]);

      // Re-check after the async wait — the viewer may have moved on to a
      // different channel, or an ad may already be mid-flight, while we
      // were waiting on the prefetch.
      if (cancelledRef.current || modeRef.current !== 'content') return;

      if (!result || !result.hasFill) {
        console.log('[VideoPlayer] 🅰️ Skipping ad — no confirmed fill in time');
        return;
      }

      console.log('[VideoPlayer] 🅰️ Settled on channel + ad prefetched — inserting ad');
      setAdTagUrl(AdService.vastTagUrl);
      setStreamRestartKey(k => k + 1); // forces IMA to issue a fresh ad request
    }, delay);
  }, [clearSettleTimer]);

  // ── IMA ad events ──────────────────────────────────────────────────────────

  const handleAdEvent = useCallback<AdEventHandler>((event: AdEvent) => {
    if (cancelledRef.current) return;
    const type = event?.event;
    if (!type) return;

    if (type === 'AD_PROGRESS') {
      // Android-only: gives us a real countdown while one's available.
      // `data` is typed as a bare `object`, so read through an `any` cast.
      const data        = event.data as { currentTime?: number; duration?: number } | undefined;
      const currentTime = data?.currentTime;
      const duration    = data?.duration;
      if (typeof duration === 'number' && duration > 0) {
        setAdRemaining(Math.max(0, Math.ceil(duration - (currentTime ?? 0))));
      }
      return;
    }

    if (AD_START_EVENTS.has(type)) {
      if (modeRef.current !== 'ad') {
        console.log('[VideoPlayer] 🅰️ Ad break started:', type);
        setMode('ad');
        setSpinner(HIDDEN); // IMA renders its own ad UI/controls
        bufferProgress.set(EMPTY_BUFFER_STATS); // hide the buffer bar during ads
      }
      return;
    }

      // Ad failed before it ever started (no fill / timeout / bad creative):
    // drop the tag so nothing later re-requests it, and count it for cooldown.
    if (AD_ERROR_EVENTS.has(type) && modeRef.current !== 'ad') {
      console.warn('[VideoPlayer] ❌ Ad error before start — dropping ad tag:', type);
      AdService.markAdShown();
      setAdTagUrl(undefined);
      return;
    }

    if (AD_END_EVENTS.has(type) || AD_ERROR_EVENTS.has(type)) {
      if (modeRef.current !== 'ad') return; // already resumed — ignore duplicate events
      console.log('[VideoPlayer]', AD_ERROR_EVENTS.has(type) ? '❌ Ad error:' : '✅ Ad break ended:', type);
      AdService.markAdShown();
      setAdTagUrl(undefined);
      setAdRemaining(0);
      setMode('content');

      // FIX: live content kept moving forward for the whole duration of the
      // ad break. Proactively snap to the live edge the instant the ad
      // ends, instead of waiting for ExoPlayer to throw
      // EXO_BEHIND_LIVE_WINDOW (21002) and recovering reactively — this is
      // what keeps the transition back to content from feeling like a
      // second load.
      requestAnimationFrame(() => seekToLiveEdge());

      // Deliberately NOT re-arming the settle check here — ads are one-shot
      // per channel switch. The next opportunity only comes from the next
      // genuine channel change.
      return;
    }
  }, [seekToLiveEdge]);

  // ── Stall watchdog (content only — IMA manages its own ad timeouts) ──────

  // A sustained stall gets one recovery action: move to another source.
  // Recreating the same player on a timer can replay the same short segment
  // and create a visible restart loop on live streams.
  const startStallWatchdog = useCallback(() => {
    if (!hasLoadedOnce.current) return;
    if (stallTimersRef.current.length > 0) return; // already escalating

    stallTimersRef.current.push(setTimeout(() => {
      if (cancelledRef.current || modeRef.current === 'ad') return;
      const stalledUrl = streamRef.current?.url ?? '';
      console.warn(`[VideoPlayer] ⚠️ Stall ${STALL_TIMEOUT_MS / 1_000}s — switching source`);
      if (stalledUrl) {
        StreamHealthService.report(channelRef.current.id, stalledUrl, 'stall', STALL_TIMEOUT_MS);
      }
      reconnectRef.current(false);
    }, STALL_TIMEOUT_MS));
  }, []);
  // ── Initial load / channel change ─────────────────────────────────────────

  useEffect(() => {
    if (!channel?.streamUrl && !channel?.streamUrls?.length) return;

    cancelledRef.current = true;
    clearAllTimers();
    clearSettleTimer();

    cancelledRef.current = false;
    setContainerReady(false);

    // Channel changes are always instant and ad-free — no ad tag is ever
    // attached to a fresh channel's first mount. Whether an ad plays is
    // decided later, only once the viewer has settled (see
    // scheduleSettleAdCheck, armed below via pendingSettleCheckRef once
    // content is actually ready).
    setAdTagUrl(undefined);
    pendingSettleCheckRef.current = true;
        cappedRef.current = false;
    setMaxBitRate(0);
    videoTracksRef.current = [];
    rebufferTimesRef.current = [];
    if (recoverTimerRef.current) { clearTimeout(recoverTimerRef.current); recoverTimerRef.current = null; }

    appliedServerRef.current = 0;

    loadChannelRef.current();

    return () => {
      cancelledRef.current  = true;
      hasLoadedOnce.current = false;
            if (recoverTimerRef.current) clearTimeout(recoverTimerRef.current);
      clearAllTimers();
      clearSettleTimer();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channel.id]);

  // Apply a server pick that is not the source the channel load already
  // started. Same index is a no-op, so opening a channel never double-loads.
  useEffect(() => {
    const idx = requestedServerRef.current;
    if (appliedServerRef.current === idx) return;
    appliedServerRef.current = idx;
    applyServerRef.current(idx);
  }, [playback?.serverIndex]);
  // A source that never produces a first frame (no error, no video) must
  // not hang forever — move on to the next one.
  useEffect(() => {
    if (!stream) return;
    const t = setTimeout(() => {
      if (cancelledRef.current || hasLoadedOnce.current) return;
      if (modeRef.current === 'ad' || pausedRef.current || !appActiveRef.current) return;
      console.warn(`[VideoPlayer] ⏱️ No first frame after ${STARTUP_TIMEOUT_MS / 1_000}s — switching source`);
      StreamHealthService.report(channelRef.current.id, stream.url, 'stall', STARTUP_TIMEOUT_MS);
      reconnectRef.current(false);
    }, STARTUP_TIMEOUT_MS);
    return () => clearTimeout(t);
  }, [stream, streamRestartKey]);
  // ── ExoPlayer callbacks ───────────────────────────────────────────────────

  const handleLoadStart = useCallback(() => {
    clearStallTimer();
  }, [clearStallTimer]);

  const handleLoad = useCallback((_: OnLoadData) => {
    if (cancelledRef.current) return;
    console.log(`[VideoPlayer] 📋 Metadata loaded "${channelRef.current.name}"`);
  }, []);

  const handleReadyForDisplay = useCallback(() => {
    if (cancelledRef.current || modeRef.current === 'ad') return;
    clearAllTimers();
    hasLoadedOnce.current = true;

    triedInCycleRef.current     = 0;
    setSpinner(HIDDEN);

    const url = streamRef.current?.url ?? '';
    const ch  = channelRef.current;
    console.log(`[VideoPlayer] ▶️ Playing "${ch.name}"`);

    if (url) StreamHealthService.report(ch.id, url, 'success');

    // Only a genuine channel change arms the settle check — hard-restart
    // and source-cycling reconnects also land here but never set
    // pendingSettleCheckRef, so they're a no-op for ads.
    if (pendingSettleCheckRef.current) {
      pendingSettleCheckRef.current = false;
      console.log(`[VideoPlayer] 🅰️ Arming settle check (${AdService.channelSettleDelayMs}ms)`);
      scheduleSettleAdCheck();
    }
  }, [clearAllTimers, scheduleSettleAdCheck]);

  const handleBuffer = useCallback(({ isBuffering }: { isBuffering: boolean }) => {
    if (cancelledRef.current || modeRef.current === 'ad') return; // IMA manages ad buffering itself
    if (!isBuffering) {
      clearStallTimer();
      setSpinner(HIDDEN);
      return;
    }
    setSpinner(BUFFERING);

    // Two rebuffers within 30s → don't wait for a long stall, drop quality now.
    if (hasLoadedOnce.current) {
      const now = Date.now();
      rebufferTimesRef.current = [...rebufferTimesRef.current.filter(t => now - t < 30_000), now];
      if (rebufferTimesRef.current.length >= 2) degradeQuality('repeated rebuffering');
    }
    startStallWatchdog();
  }, [clearStallTimer, startStallWatchdog, degradeQuality]);

  // ── Buffer/download progress → BufferBar store ────────────────────────────
  //
  // onProgress fires ~2×/sec. On Android (ExoPlayer):
  //   currentTime       = playhead position (s)
  //   playableDuration  = end of the downloaded/buffered range (s)
  //   seekableDuration  = total seekable window — for live HLS this is the
  //                       sliding DVR window length, so fractions stay 0..1
  //                       and the green "downloaded" region tracks new
  //                       segments as they arrive.
  // Everything is published to the module-level store — no setState here, so
  // the player never re-renders for progress ticks.

  const handleProgress = useCallback<ProgressHandler>((e: ProgressEvent) => {
    if (cancelledRef.current || modeRef.current === 'ad') return;

    const { currentTime, playableDuration, seekableDuration } = e;
    lastProgressRef.current = { currentTime, playableDuration, seekableDuration };
    const aheadSec = Math.max(0, playableDuration - currentTime);

    let played = 0;
    let buffered = 0;

    if (Number.isFinite(seekableDuration) && seekableDuration > 0) {
      played = Math.min(1, Math.max(0, currentTime / seekableDuration));
      buffered = Math.min(1, Math.max(0, playableDuration / seekableDuration));
    } else {
      // Live stream whose window duration ExoPlayer doesn't report — no real
      // fractions exist, so normalize the downloaded-ahead amount against the
      // largest buffer seen since load. The dot sits just left of the live
      // edge and the green region grows leftward as more data arrives.
      maxAheadRef.current = Math.max(maxAheadRef.current, aheadSec);
      const rel = maxAheadRef.current > 0 ? aheadSec / maxAheadRef.current : 0;
      played = Math.max(0, 1 - rel);
      buffered = 1;
    }

  bufferProgress.set({
  played,
  buffered,
  aheadSec,
  visible: true,
  windowSec:
    Number.isFinite(seekableDuration) && seekableDuration > 0 ? seekableDuration : undefined,
  behindLive: behindLiveRef.current,
});
  }, []);
  // ── Seek bridge: BufferBar (tap/drag) and TV remote buttons call into this ──
useEffect(() => {
  const seekToSeconds = (target: number) => {
    const v = videoRef.current;
    if (!v || cancelledRef.current || modeRef.current === 'ad') return;
    if (target < lastProgressRef.current.currentTime - 3) behindLiveRef.current = true;
    try { v.seek(Math.max(0, target)); }
    catch (e) { console.warn('[VideoPlayer] seek failed', e); }
  };

  return seekController.register({
    seekToFraction: (f) => {
      if (modeRef.current === 'ad') return;
      const frac = Math.min(1, Math.max(0, f));
      if (frac >= LIVE_SNAP) { seekToLiveEdge(); return; }

      const { playableDuration, seekableDuration } = lastProgressRef.current;
      const windowed = Number.isFinite(seekableDuration) && seekableDuration > 0;
      const target = windowed
        ? Math.min(frac * seekableDuration, seekableDuration - 2)
        // No window reported: the bar is "distance from live", same maths as handleProgress.
        : playableDuration - (1 - frac) * maxAheadRef.current;
      seekToSeconds(target);
    },
    seekBy: (delta) => {
      const { currentTime, seekableDuration } = lastProgressRef.current;
      const max = Number.isFinite(seekableDuration) && seekableDuration > 0
        ? seekableDuration - 2
        : Infinity;
      seekToSeconds(Math.min(max, Math.max(0, currentTime + delta)));
    },
    goLive: () => seekToLiveEdge(),
  });
}, [seekToLiveEdge]);
useEffect(() => { behindLiveRef.current = false; }, [stream?.url, streamRestartKey]);

  // Live channels don't have a natural end. If this fires while playing
  // content it likely means the underlying stream terminated — let the
  // normal reconnect path handle it. Ad-break completion is handled
  // entirely through onReceiveAdEvent now, not onEnd.
  const handleEnd = useCallback(() => {
    if (cancelledRef.current || modeRef.current === 'ad') return;
    console.warn('[VideoPlayer] ⚠️ Unexpected onEnd for live content — reconnecting');
    reconnectRef.current(true);
  }, []);

  // ── handleError ────────────────────────────────────────────────────────────

  const handleError = useCallback((err: any) => {
    if (cancelledRef.current) return;

    const code   = err?.error?.errorCode   as number | undefined;
    const msg    = err?.error?.errorString as string | undefined;
    const domain = err?.error?.domain      as string | undefined;

    clearAllTimers();

    // IMA manages its own ad error recovery (fires AD_ERROR via
    // onReceiveAdEvent, which handleAdEvent already handles) — don't let our
    // live-stream failover machinery (hard restart / source cycling) run
    // while an ad is on screen.
    if (modeRef.current === 'ad') {
      console.warn(`[VideoPlayer] Player error during ad break | code=${code ?? 'n/a'} | ${msg ?? 'n/a'} — deferring to IMA`);
      return;
    }

    const ch  = channelRef.current;
    const stm = streamRef.current;

    console.error(`[VideoPlayer] ❌ ExoPlayer | code=${code ?? 'n/a'} | ${msg ?? 'n/a'}`);

    // ── Special case: seek to live edge ───────────────────────────────────
    if (code === EXO_BEHIND_LIVE_WINDOW) {
      setSpinner({ ...LOADING, label: 'Catching up to live…' });
      seekToLiveEdge();
      return;
    }

    // ── Mid-stream 22004 → attempt hard restart first ─────────────────────
    if (
      (code === EXO_BAD_HTTP_STATUS || code === EXO_NETWORK_FAILED) &&
      hasLoadedOnce.current &&
      hardRestartCountRef.current < MAX_HARD_RESTARTS
    ) {
      console.warn(
        `[VideoPlayer] ⚡ Mid-stream 22004 — attempting hard restart ` +
        `(${hardRestartCountRef.current + 1}/${MAX_HARD_RESTARTS})`,
      );
      if (stm?.url) StreamHealthService.report(ch.id, stm.url, 'error');
      hardRestartStream();
      return;
    }

    // ── Normal error handling ─────────────────────────────────────────────
    setSpinner(errorStatus('Playback error', `[${code ?? '?'}] ${msg ?? 'Playback error'}`));

    if (stm?.url) {
      StreamHealthService.report(ch.id, stm.url, 'error');
    }

    const skipNow = code !== undefined && SKIP_NOW_CODES.has(code);
    if (skipNow) console.warn(`[VideoPlayer] Fatal error ${code} — skipping source now`);

    safeReport('Playback error', 'PLAYBACK_ERROR', {
      channelId:             ch.id,
      channelName:           ch.name,
      streamUrl:             stm?.url ?? ch.streamUrl,
      streamType:            stm?.type,
      hasDRM:                !!stm?.drm,
      drmType:               stm?.drm?.type,
      exoCode:               code,
      exoMsg:                msg,
      exoDomain:             domain,
      hardRestartAttempts:   hardRestartCountRef.current,
    });

    scheduleRetryRef.current(skipNow);
  }, [clearAllTimers, seekToLiveEdge, hardRestartStream]);

  // ── Source / DRM props ────────────────────────────────────────────────────

  const sourceHeaders = useMemo<Record<string, string>>(() => {
    if (!stream) return {};
    return {
      'User-Agent': (stream.userAgent && !stream.userAgent.startsWith('@'))
        ? stream.userAgent
        : VLC_USER_AGENT,
      'Accept':     ACCEPT_HEADER,
      'Connection': 'keep-alive',
      ...Object.fromEntries(
        Object.entries(stream.httpHeaders ?? {})
          .filter(([k]) => k.toLowerCase() !== 'user-agent'),
      ),
    };
  }, [stream]);

  // `type: 'csai'` is a required discriminant on this version's AdConfig
  // union (Client-Side Ad Insertion) — omitting it is what threw the
  // "Property 'type' is missing" TS error.
  const videoSource = useMemo<VideoSourceProp>(() => {
    if (!stream) return undefined;
    // bufferConfig + minLoadRetryCount live on the source object — the
    // top-level props are deprecated in react-native-video v6.
    const base = {
      uri: stream.url,
      ...(stream.type ? { type: stream.type } : {}),
      headers: sourceHeaders,
      bufferConfig: BUFFER_CONFIG,
      minLoadRetryCount: 3,
    };
    return adTagUrl ? { ...base, ad: { type: 'csai' as const, adTagUrl } } : base;
  }, [stream, sourceHeaders, adTagUrl]);

  const drmProp = useMemo<DRMProp>(() => {
  if (!stream?.drm) return null;
  if (stream.drm.type === 'clearkey' && stream.type !== 'mpd') {
    console.warn('[VideoPlayer] ClearKey needs DASH — skipping DRM prop');
    return null;
  }
  if (stream.drm.type === 'clearkey' && !stream.drm.licenseServer) {
    console.warn('[VideoPlayer] ClearKey without licenseServer — unsupported');
    return null;
  }
  try { return toDRMTypeProp(stream.drm); } catch (e) {
    console.warn('[VideoPlayer] Failed to build DRM prop:', e);
    return null;
  }
}, [stream?.drm, stream?.type]);

  useEffect(() => {
    if (!stream) return;
    console.log(
      `[VideoPlayer] 📺 → mode=${mode} type=${stream.type ?? 'native-auto'} drm=${drmProp?.type ?? 'none'} url=${stream.url} ad=${adTagUrl ? 'yes' : 'no'}`,
    );
    if (videoSource && 'ad' in (videoSource as any)) {
      console.log('[VideoPlayer] 🎬 <Video> source carries ad config:', JSON.stringify((videoSource as any).ad));
    } else if (adTagUrl) {
      // adTagUrl state is set but didn't make it into videoSource — a real
      // wiring bug, distinct from the AdService cooldown/eligibility logic.
      console.warn('[VideoPlayer] ⚠️ adTagUrl is set but videoSource has no `ad` field — check the videoSource memo');
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stream?.url, streamRestartKey]);

  // ── Aspect ratio layout ───────────────────────────────────────────────────

  // Ads always play in Fit so creatives are never cropped or distorted.
  const effectiveAspect: AspectMode = mode === 'ad' ? 'fit' : aspectMode;

  const videoBoxStyle = useMemo(() => {
    const ratio = FORCED_RATIO[effectiveAspect];
    if (!ratio || box.w === 0 || box.h === 0) return styles.video;
    // Largest box of that ratio that fits the container, centred by the wrapper.
    let w = box.w;
    let h = box.w / ratio;
    if (h > box.h) { h = box.h; w = box.h * ratio; }
    return { width: Math.round(w), height: Math.round(h) };
  }, [effectiveAspect, box.w, box.h]);
  
   const selectedVideoTrackProp = useMemo(() => {
    const i = playback?.qualityTrackIndex;
    if (i == null) return undefined; // Auto = same as before
    const t = videoTracksRef.current.find(x => x.index === i);
    return t?.height
      ? { type: SelectedVideoTrackType.RESOLUTION, value: t.height }
      : { type: SelectedVideoTrackType.INDEX, value: i };
  }, [playback?.qualityTrackIndex]);
  // ── Render ────────────────────────────────────────────────────────────────

  return (
    <View
      style={styles.container}
      onLayout={(e) => {
        const { width, height } = e.nativeEvent.layout;
        if (width > 0 && height > 0) {
          if (!containerReady) setContainerReady(true);
          setBox(b => (b.w === width && b.h === height ? b : { w: width, h: height }));
        }
      }}
    >
      {stream && containerReady && videoSource && (
        <View style={[styles.videoWrapper, { pointerEvents: 'none' }]}>
        <Video
  key={`${stream.url}-${streamRestartKey}`}
  ref={videoRef}
  source={videoSource}
  onReceiveAdEvent={handleAdEvent}
  style={videoBoxStyle}
  resizeMode={resizeModeFor(effectiveAspect)}
    maxBitRate={maxBitRate}
  onVideoTracks={handleVideoTracks}
  onAudioTracks={handleAudioTracks}
  paused={!appActive || paused}
  muted={!!playback?.muted}
 selectedAudioTrack={playback?.audioTrackIndex == null
   ? AUDIO_TRACK_SYSTEM
   : { type: SelectedTrackType.INDEX, value: playback.audioTrackIndex }}
  selectedVideoTrack={selectedVideoTrackProp}
selectedTextTrack={TEXT_TRACK_DISABLED}
  repeat={false}
  playInBackground={false}
  playWhenInactive={false}
  ignoreSilentSwitch="ignore"
  automaticallyWaitsToMinimizeStalling={true}
  progressUpdateInterval={1000}
  onLoadStart={handleLoadStart}
  onLoad={handleLoad}
  onReadyForDisplay={handleReadyForDisplay}
  onError={handleError}
  onBuffer={handleBuffer}
  onProgress={handleProgress}
  onEnd={handleEnd}
  focusable={false}
  viewType={ViewType.TEXTURE}
  {...(drmProp ? { drm: drmProp } : {})}
  {...(Platform.isTV ? { isTVSelectable: false } : {})}
/>
        </View>
      )}

      {/* Downloaded-buffer bar (live HLS). Hidden during ads; screens with
          their own chrome pass showBufferBar={false} and mount <BufferBar/>
          inside their overlay instead. */}
      {showBufferBar && mode !== 'ad' && (
        <BufferBar style={styles.bufferBar} showLabels />
      )}

      {mode === 'ad' && !spinner.visible && (
        <View style={styles.adBadge} pointerEvents="none">
          <Text style={styles.adBadgeText}>
            {adRemaining > 0 ? `Ad · ${formatCountdown(adRemaining)}` : 'Ad'}
          </Text>
        </View>
      )}

      {aspectToast && !spinner.visible && (
        <View style={styles.aspectToast} pointerEvents="none">
          <View style={styles.aspectToastPill}>
            <Text style={styles.aspectToastText}>{`Aspect · ${aspectToast}`}</Text>
          </View>
        </View>
      )}

      {spinner.visible && (
        <View style={styles.overlay}>
          <ActivityIndicator size="large" color="#3b82f6" />
          <Text style={styles.overlayLabel}>{spinner.label}</Text>
          <Text style={styles.overlayChannel}>{mode === 'ad' ? 'Advertisement' : channel.name}</Text>

          {stream?.drm && (
            <View style={styles.drmBadge}>
              <Text style={styles.drmBadgeText}>
                🔐 {stream.drm.type.toUpperCase()}
                {stream.drm.type === 'clearkey' && (stream.drm as ClearKeyDRM).licenseServer
                  ? ' (URL KEY)' : stream.drm.type === 'clearkey' ? ' (INLINE)' : ''}
              </Text>
            </View>
          )}

          {spinner.error ? (
            <Text style={styles.overlayError} numberOfLines={3}>
              ⚠️ {spinner.error}
            </Text>
          ) : null}
        </View>
      )}
    </View>
  );
};

// ─── Public export ────────────────────────────────────────────────────────────

const VideoPlayer: React.FC<Props> = ({
  channel,
  fullscreen,
  paused,
  onFullscreenDismiss,
  playback,
  onAudioTracksChange,
  onVideoTracksChange,
  aspectMode,
  showBufferBar,
}) => {
  const [boundaryKey, setBoundaryKey] = useState(0);
  return (
    <VideoErrorBoundary
      key={boundaryKey}
      channelName={channel.name}
      onRetry={() => setBoundaryKey(k => k + 1)}
    >
      <VideoPlayerInner
        channel={channel}
        fullscreen={fullscreen}
        paused={paused}
        onFullscreenDismiss={onFullscreenDismiss}
               playback={playback}
        onAudioTracksChange={onAudioTracksChange}
        onVideoTracksChange={onVideoTracksChange}
        aspectMode={aspectMode}
        showBufferBar={showBufferBar}
      />
    </VideoErrorBoundary>
  );
};

// ─── Styles ───────────────────────────────────────────────────────────────────

const styles = StyleSheet.create({
  container:    { flex: 1, backgroundColor: '#000' },
  // Centres the forced 16:9 / 4:3 box; overflow hidden is needed for 'fill'.
  videoWrapper: { flex: 1, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  // alignSelf stretch keeps full width now that the wrapper centres children.
  video:        { flex: 1, alignSelf: 'stretch' },
  overlay: {
    ...StyleSheet.absoluteFillObject,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: 'rgba(0,0,0,0.85)',
  },
  overlayLabel:   { color: '#fff',    marginTop: 14, fontSize: 16, fontWeight: '600' },
  overlayChannel: { color: '#9ca3af', marginTop: 6,  fontSize: 13 },
  overlayError:   { color: '#f87171', marginTop: 8,  fontSize: 11, textAlign: 'center', paddingHorizontal: 24 },
  drmBadge: {
    marginTop: 10,
    backgroundColor: 'rgba(59,130,246,0.25)',
    borderWidth: 1,
    borderColor: '#3b82f6',
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  drmBadgeText: { color: '#93c5fd', fontSize: 11, fontWeight: '600', letterSpacing: 0.5 },
  adBadge: {
    position: 'absolute',
    top: 16,
    right: 16,
    backgroundColor: 'rgba(0,0,0,0.7)',
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  adBadgeText: { color: '#fff', fontSize: 12, fontWeight: '600', letterSpacing: 0.5 },
  aspectToast: {
    position: 'absolute',
    top: 16,
    left: 0,
    right: 0,
    alignItems: 'center',
  },
  aspectToastPill: {
    backgroundColor: 'rgba(0,0,0,0.75)',
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 6,
  },
  aspectToastText: { color: '#fff', fontSize: 13, fontWeight: '600', letterSpacing: 0.4 },
  // Built-in downloaded-buffer bar — thin line pinned to the bottom edge.
  bufferBar: {
    position: 'absolute',
    left: 14,
    right: 14,
    bottom: 8,
    height: 5,
  },
});

export default VideoPlayer;
