// src/components/player/BufferBar.tsx
//
// Live seek bar for m3u8 / live streams — IPTV guide theme.
//
// VideoPlayer feeds it through the bufferProgress store on every onProgress
// tick. The bar is subscribed with useSyncExternalStore, so progress updates
// re-render ONLY this bar.
//
// Look:
//   • rounded pill track, soft-lime "downloaded" region, solid-lime "played"
//   • round lime handle with a dark ring; grows + gets a halo while touched
//   • while scrubbing: a "−0:42" bubble (distance behind the live edge)
//   • optional labels: LIVE / GO LIVE chip + seconds buffered
//
// Interaction (interactive prop):
//   • tap  → seeks to the touched point
//   • drag → scrubs, seeks once on release (one seek, not dozens)
//   • tapping the far right end snaps to the live edge
//
// Seeking is delegated to VideoPlayer through seekController (it owns the
// <Video> ref). Non-interactive bars (TV) never take touches or focus.

import React, {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  View,
  Text,
  Pressable,
  PanResponder,
  StyleSheet,
  StyleProp,
  ViewStyle,
  LayoutChangeEvent,
} from 'react-native';

export interface BufferStats {
  /** Playhead position as a 0..1 fraction of the seekable window. */
  played: number;
  /** End of the downloaded/buffered range as a 0..1 fraction. */
  buffered: number;
  /** Seconds of media downloaded ahead of the playhead. */
  aheadSec: number;
  /** False until the first progress event arrives (and during ads/reset). */
  visible: boolean;
  /** Length of the seekable (DVR) window in seconds, when the player reports one. */
  windowSec?: number;
  /** True after the viewer has rewound away from the live position. */
  behindLive?: boolean;
}

export const EMPTY_BUFFER_STATS: BufferStats = {
  played: 0,
  buffered: 0,
  aheadSec: 0,
  visible: false,
};

/** Tapping at/after this fraction snaps to the live edge. */
export const LIVE_SNAP = 0.95;

// ─── Tiny pub/sub store ───────────────────────────────────────────────────────

const subs = new Set<(s: BufferStats) => void>();
let latest: BufferStats = EMPTY_BUFFER_STATS;

export const bufferProgress = {
  set(s: BufferStats) {
    latest = s;
    subs.forEach(fn => fn(s));
  },
  get(): BufferStats {
    return latest;
  },
  subscribe(fn: (s: BufferStats) => void): () => void {
    subs.add(fn);
    return () => { subs.delete(fn); };
  },
};

// ─── Seek bridge (VideoPlayer registers, the bar / remote buttons call) ──────

export interface SeekHandlers {
  seekToFraction: (fraction: number) => void;
  seekBy: (deltaSec: number) => void;
  goLive: () => void;
}

let handlers: SeekHandlers | null = null;

export const seekController = {
  register(h: SeekHandlers): () => void {
    handlers = h;
    return () => { if (handlers === h) handlers = null; };
  },
  seekToFraction(f: number) { handlers?.seekToFraction(f); },
  seekBy(s: number)         { handlers?.seekBy(s); },
  goLive()                  { handlers?.goLive(); },
};

/** True while the viewer is rewound from live (for "Go live" buttons). */
export function useBehindLive(): boolean {
  return useSyncExternalStore(
    bufferProgress.subscribe,
    () => !!bufferProgress.get().behindLive,
  );
}

// ─── Theme (from the IPTV guide) ──────────────────────────────────────────────

const THEME = {
  canvas:      '#090C12',
  lime:        '#C4F565',
  textPrimary: '#F5F7FB',
  plate:       'rgba(9,12,18,0.72)',
  plateSolid:  'rgba(9,12,18,0.92)',
  track:       'rgba(245,247,251,0.22)',
  buffered:    'rgba(196,245,101,0.45)',
  halo:        'rgba(196,245,101,0.22)',
  limeLine:    'rgba(196,245,101,0.55)',
} as const;

const TOUCH_H       = 32;  // height of the touch zone when interactive
const HANDLE        = 14;
const HANDLE_ACTIVE = 20;
const HALO          = 40;
const BUBBLE_W      = 60;
const HOLD_MS       = 1500; // keep showing the tapped spot until the player catches up

const clamp01 = (n: number) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);

const behindLabel = (sec: number) => {
  if (sec < 1.5) return 'LIVE';
  const s = Math.round(sec);
  return `−${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

// ─── Component ────────────────────────────────────────────────────────────────

interface Props {
  /** Positioning (+ track thickness via `height`, default 6). */
  style?: StyleProp<ViewStyle>;
  /** Show the LIVE / GO LIVE chip and buffered seconds above the bar. */
  showLabels?: boolean;
  /** Tap / drag to seek. Leave false on TV (no touch, no focus). */
  interactive?: boolean;
  /** Called on every touch — use it to restart the controls auto-hide timer. */
  onInteract?: () => void;
}

export const BufferBar: React.FC<Props> = ({
  style,
  showLabels = false,
  interactive = false,
  onInteract,
}) => {
  const stats = useSyncExternalStore(bufferProgress.subscribe, bufferProgress.get);
  const [width, setWidth]   = useState(0);
  const [scrub, setScrub]   = useState<number | null>(null); // finger down
  const [hold, setHold]     = useState<number | null>(null); // just released

  const touchRef  = useRef<View>(null);
  const geo       = useRef({ left: 0, width: 0 });
  const active    = useRef(false);
  const lastX     = useRef(0);
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onInteractRef = useRef(onInteract);
  onInteractRef.current = onInteract;

  useEffect(() => () => {
    if (holdTimer.current) clearTimeout(holdTimer.current);
  }, []);

  const pan = useMemo(() => {
    const frac = (pageX: number) => {
      const { left, width: w } = geo.current;
      return w > 0 ? clamp01((pageX - left) / w) : 0;
    };
    const remeasure = () => {
      touchRef.current?.measure((_x, _y, w, _h, pageX) => {
        if (w > 0) geo.current = { left: pageX, width: w };
        if (active.current) setScrub(frac(lastX.current));
      });
    };
    const commit = (f: number) => {
      setScrub(null);
      if (f < LIVE_SNAP) {
        setHold(f);
        if (holdTimer.current) clearTimeout(holdTimer.current);
        holdTimer.current = setTimeout(() => setHold(null), HOLD_MS);
      }
      seekController.seekToFraction(f);
    };

    return PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: e => {
        active.current = true;
        lastX.current = e.nativeEvent.pageX;
        if (holdTimer.current) { clearTimeout(holdTimer.current); holdTimer.current = null; }
        setHold(null);
        setScrub(frac(lastX.current));
        onInteractRef.current?.();
        remeasure(); // exact left edge, in case the parent moved
      },
      onPanResponderMove: e => {
        lastX.current = e.nativeEvent.pageX;
        setScrub(frac(lastX.current));
        onInteractRef.current?.();
      },
      onPanResponderRelease: e => {
        active.current = false;
        if (geo.current.width <= 0) { setScrub(null); return; }
        commit(frac(e.nativeEvent.pageX));
        onInteractRef.current?.();
      },
      onPanResponderTerminate: () => {
        active.current = false;
        setScrub(null);
      },
    });
  }, []);

  if (!stats.visible) return null;

  const onLayout = (e: LayoutChangeEvent) => {
    const w = e.nativeEvent.layout.width;
    setWidth(w);
    geo.current.width = w;
    requestAnimationFrame(() => {
      touchRef.current?.measure((_x, _y, mw, _h, pageX) => {
        if (mw > 0) geo.current = { left: pageX, width: mw };
      });
    });
  };

  // ── geometry ──
  const flat      = StyleSheet.flatten(style) as ViewStyle | undefined;
  const base      = Math.max(typeof flat?.height === 'number' ? flat.height : 6, 4);
  const scrubbing = scrub != null;
  const th        = scrubbing ? base + 4 : base;
  const rootH     = interactive ? TOUCH_H : base;
  const hs        = scrubbing ? HANDLE_ACTIVE : HANDLE;
  const half      = hs / 2;

  const shown = scrub ?? hold ?? clamp01(stats.played);
  const x     = width > 0
    ? Math.round(Math.min(Math.max(shown * width, half), Math.max(width - half, half)))
    : 0;
  const bufW  = Math.round(Math.max(clamp01(stats.buffered), shown) * width);

  const aheadSec  = Math.floor(stats.aheadSec);
  const windowSec = stats.windowSec ?? 0;

  return (
    <View
      style={[style, { height: rootH }]}
      onLayout={onLayout}
      pointerEvents="box-none"
    >
      {showLabels && !scrubbing && (
        <View style={styles.labels} pointerEvents="box-none">
          {interactive && stats.behindLive ? (
            <Pressable
              onPress={() => { seekController.goLive(); onInteractRef.current?.(); }}
              hitSlop={8}
              focusable={false}
              style={styles.goLive}
              accessibilityRole="button"
              accessibilityLabel="Jump to live"
            >
              <View style={[styles.liveDot, { backgroundColor: THEME.lime }]} />
              <Text style={[styles.liveText, { color: THEME.lime }]}>GO LIVE</Text>
            </Pressable>
          ) : (
            <View style={styles.liveBadge}>
              <View style={styles.liveDot} />
              <Text style={styles.liveText}>LIVE</Text>
            </View>
          )}
          <View style={styles.aheadBadge}>
            <Text style={styles.aheadText}>{`${aheadSec}s buffered`}</Text>
          </View>
        </View>
      )}

      {scrubbing && windowSec > 0 && width > 0 && (
        <View
          pointerEvents="none"
          style={[
            styles.bubble,
            {
              bottom: rootH - 2,
              left: Math.min(Math.max(x - BUBBLE_W / 2, 0), Math.max(width - BUBBLE_W, 0)),
            },
          ]}
        >
          <Text style={styles.bubbleText}>{behindLabel((1 - shown) * windowSec)}</Text>
        </View>
      )}

      <View
        ref={touchRef}
        style={StyleSheet.absoluteFill}
        pointerEvents={interactive ? 'auto' : 'none'}
        {...(interactive ? pan.panHandlers : {})}
      >
        <View style={[styles.track, { top: (rootH - th) / 2, height: th, borderRadius: th / 2 }]}>
          <View style={[styles.fill, styles.bufferedFill, { width: bufW }]} />
          <View style={[styles.fill, styles.playedFill, { width: x }]} />
        </View>

        {width > 0 && (
          <>
            {scrubbing && (
              <View
                pointerEvents="none"
                style={[styles.halo, { left: x - HALO / 2, top: (rootH - HALO) / 2 }]}
              />
            )}
            <View
              pointerEvents="none"
              style={[
                styles.handle,
                {
                  width: hs,
                  height: hs,
                  borderRadius: half,
                  left: x - half,
                  top: (rootH - hs) / 2,
                },
              ]}
            />
          </>
        )}
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  track: {
    position: 'absolute',
    left: 0,
    right: 0,
    overflow: 'hidden',
    backgroundColor: THEME.track,
  },
  fill:        { position: 'absolute', left: 0, top: 0, bottom: 0 },
  bufferedFill: { backgroundColor: THEME.buffered },
  playedFill:   { backgroundColor: THEME.lime },
  halo: {
    position: 'absolute',
    width: HALO,
    height: HALO,
    borderRadius: HALO / 2,
    backgroundColor: THEME.halo,
  },
  handle: {
    position: 'absolute',
    backgroundColor: THEME.lime,
    borderWidth: 2,
    borderColor: THEME.canvas,
    elevation: 3,
  },
  bubble: {
    position: 'absolute',
    width: BUBBLE_W,
    paddingVertical: 4,
    borderRadius: 8,
    alignItems: 'center',
    backgroundColor: THEME.plateSolid,
    borderWidth: 1,
    borderColor: THEME.limeLine,
  },
  bubbleText: {
    color: THEME.lime,
    fontSize: 12,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
    letterSpacing: 0.3,
  },
  labels: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: '100%',
    marginBottom: 6,
    flexDirection: 'row',
    alignItems: 'center',
  },
  liveBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    backgroundColor: THEME.lime,
  },
  goLive: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: THEME.lime,
    backgroundColor: THEME.plate,
  },
  liveDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    marginRight: 5,
    backgroundColor: THEME.canvas,
  },
  liveText: {
    color: THEME.canvas,
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.8,
  },
  aheadBadge: {
    marginLeft: 'auto',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    backgroundColor: THEME.plate,
  },
  aheadText: {
    color: THEME.textPrimary,
    fontSize: 11,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
});

export default BufferBar;