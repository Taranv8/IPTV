// src/components/player/BufferBar.tsx
//
// Live "downloaded buffer" indicator for m3u8 / live streams.
//
// VideoPlayer feeds it through the tiny bufferProgress store on every
// onProgress tick (~2 Hz). The bar is a pure view subscribed via
// useSyncExternalStore, so progress updates re-render ONLY this bar.
//
// Segmented design, using the app theme, left → right:
//   • played   — solid lime
//   • handle   — round lime dot marking the playhead, with a clear gap on
//                both sides
//   • buffered — soft lime, downloaded but not yet played
//   • track    — faint off-white, the rest of the window
//   • labels   — optional LIVE badge and seconds buffered (showLabels)
//
// No tweening: the bar steps once per progress tick, snapped to whole pixels.
//
// Non-interactive by design: live IPTV channels are not seekable in this app.
// pointerEvents="none" so it never steals touches or TV remote focus.

import React, { useState, useSyncExternalStore } from 'react';
import {
  View,
  Text,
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
}

export const EMPTY_BUFFER_STATS: BufferStats = {
  played: 0,
  buffered: 0,
  aheadSec: 0,
  visible: false,
};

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

// ─── Theme (from the IPTV guide) ──────────────────────────────────────────────

const THEME = {
  canvas:        '#090C12',
  lime:          '#C4F565',
  textPrimary:   '#F5F7FB',
  plate:         'rgba(9,12,18,0.72)',
  track:         'rgba(245,247,251,0.22)',
  buffered:      'rgba(196,245,101,0.45)',
} as const;

const HANDLE_W = 14;
const HANDLE_H = 14;
const GAP = 2; // clear space either side of the handle

const clamp01 = (n: number) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);

// ─── Component ────────────────────────────────────────────────────────────────

interface Props {
  /** Positioning only — the bar's thickness comes from this style's height. */
  style?: StyleProp<ViewStyle>;
  /** Show the LIVE badge and buffered seconds above the bar. */
  showLabels?: boolean;
}

export const BufferBar: React.FC<Props> = ({ style, showLabels = false }) => {
  const stats = useSyncExternalStore(bufferProgress.subscribe, bufferProgress.get);
  const [width, setWidth] = useState(0);

  if (!stats.visible) return null;

  const onLayout = (e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width);

  const played   = clamp01(stats.played);
  const buffered = Math.max(clamp01(stats.buffered), played);

  // Whole pixels keep the edges sharp. The handle always stays inside the bar.
  const half    = HANDLE_W / 2;
  const x       = Math.round(Math.min(Math.max(played * width, half), Math.max(width - half, half)));
  const leftW   = Math.max(0, x - half - GAP);
  const rightX  = x + half + GAP;
  const rightW  = Math.max(0, width - rightX);
  const loadedW = Math.min(rightW, Math.max(0, Math.round(buffered * width) - rightX));

  const aheadSec = Math.floor(stats.aheadSec);

  return (
    <View style={[styles.root, style]} onLayout={onLayout} pointerEvents="none">
      {showLabels && (
        <View style={styles.labels}>
          <View style={styles.liveBadge}>
            <View style={styles.liveDot} />
            <Text style={styles.liveText}>LIVE</Text>
          </View>
          <View style={styles.aheadBadge}>
            <Text style={styles.aheadText}>{`${aheadSec}s buffered`}</Text>
          </View>
        </View>
      )}

      {width > 0 && (
        <>
          <View style={[styles.segment, styles.played, { left: 0, width: leftW }]} />
          <View style={[styles.segment, styles.track, { left: rightX, width: rightW }]}>
            <View style={[styles.buffered, { width: loadedW }]} />
          </View>
          <View style={[styles.handle, { left: x - half }]} />
        </>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  root: {
    // Height is supplied by the parent's `style`; children are absolute.
    justifyContent: 'center',
  },
  segment: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    borderRadius: 2,
    overflow: 'hidden',
  },
  played:   { backgroundColor: THEME.lime },
  track:    { backgroundColor: THEME.track },
  buffered: { height: '100%', backgroundColor: THEME.buffered },
  handle: {
    position: 'absolute',
    top: '50%',
    width: HANDLE_W,
    height: HANDLE_H,
    marginTop: -HANDLE_H / 2,
    borderRadius: HANDLE_W / 2,
    backgroundColor: THEME.lime,
    borderWidth: 2,
    borderColor: THEME.canvas,
    shadowColor: THEME.canvas,
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.6,
    shadowRadius: 3,
    elevation: 3,
  },
  labels: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: '100%',
    marginBottom: 12,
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