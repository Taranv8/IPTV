// src/components/player/BufferBar.tsx
//
// Live "downloaded buffer" indicator for m3u8 / live streams.
//
// VideoPlayer feeds it through the tiny bufferProgress store on every
// onProgress tick (~2 Hz). The bar is a pure view subscribed via
// useSyncExternalStore, so progress updates re-render ONLY this bar.
//
// Layers (bottom → top), using the app theme:
//   • scrim      — deep navy edge so the bar stays readable on bright video
//   • track      — faint off-white, the full seekable window
//   • buffered   — soft lime, downloaded data
//   • played     — solid lime, content already watched
//   • knob       — lime dot with navy ring and soft glow (playhead)
//   • labels     — optional "LIVE" chip and seconds buffered (showLabels)
//
// Movement is animated with the native driver, so it glides between the 2 Hz
// updates without extra work on the JS thread.
//
// Non-interactive by design: live IPTV channels are not seekable in this app.
// pointerEvents="none" so it never steals touches or TV remote focus.

import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  View,
  Text,
  Animated,
  Easing,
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
  textSecondary: '#95A2B7',
  scrim:         'rgba(9,12,18,0.60)',
  track:         'rgba(245,247,251,0.18)',
  buffered:      'rgba(196,245,101,0.38)',
  glow:          'rgba(196,245,101,0.24)',
} as const;

const KNOB = 14;
const GLOW = 22;
const TICK_MS = 500; // matches the onProgress cadence

const clamp01 = (n: number) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);

// ─── Component ────────────────────────────────────────────────────────────────

interface Props {
  /** Positioning only — the bar's thickness comes from this style's height. */
  style?: StyleProp<ViewStyle>;
  /** Show the LIVE chip and buffered seconds above the bar. */
  showLabels?: boolean;
}

export const BufferBar: React.FC<Props> = ({ style, showLabels = false }) => {
  const stats = useSyncExternalStore(bufferProgress.subscribe, bufferProgress.get);
  const [width, setWidth] = useState(0);

  const playedAnim   = useRef(new Animated.Value(0)).current;
  const bufferedAnim = useRef(new Animated.Value(0)).current;
  const primed       = useRef(false);

  const played   = clamp01(stats.played);
  const buffered = Math.max(clamp01(stats.buffered), played);

  useEffect(() => {
    if (!stats.visible) { primed.current = false; return; }

    // First value after a channel change or ad: jump, don't sweep from zero.
    if (!primed.current) {
      primed.current = true;
      playedAnim.setValue(played);
      bufferedAnim.setValue(buffered);
      return;
    }

    const glide = (value: Animated.Value, toValue: number) =>
      Animated.timing(value, {
        toValue,
        duration: TICK_MS,
        easing: Easing.linear,
        useNativeDriver: true,
      });

    const anim = Animated.parallel([
      glide(playedAnim, played),
      glide(bufferedAnim, buffered),
    ]);
    anim.start();
    return () => anim.stop();
  }, [stats.visible, played, buffered, playedAnim, bufferedAnim]);

  if (!stats.visible) return null;

  const onLayout = (e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width);

  // Fills are full width and slid in from the left, so their ends stay round.
  const slide = (value: Animated.Value) =>
    value.interpolate({ inputRange: [0, 1], outputRange: [-width, 0] });

  const knobX = playedAnim.interpolate({ inputRange: [0, 1], outputRange: [0, width] });
  const aheadSec = Math.floor(stats.aheadSec);

  return (
    <View style={[styles.root, style]} onLayout={onLayout} pointerEvents="none">
      {showLabels && (
        <View style={styles.labels}>
          <View style={styles.liveChip}>
            <View style={styles.liveDot} />
            <Text style={styles.liveText}>LIVE</Text>
          </View>
          {aheadSec > 0 && (
            <View style={styles.aheadChip}>
              <Text style={styles.aheadText}>{`${aheadSec}s buffered`}</Text>
            </View>
          )}
        </View>
      )}

      <View style={styles.scrim} />

      <View style={styles.track}>
        {width > 0 && (
          <>
            <Animated.View
              style={[
                styles.fill,
                styles.buffered,
                { transform: [{ translateX: slide(bufferedAnim) }] },
              ]}
            />
            <Animated.View
              style={[
                styles.fill,
                styles.played,
                { transform: [{ translateX: slide(playedAnim) }] },
              ]}
            />
          </>
        )}
      </View>

      {width > 0 && (
        <Animated.View style={[styles.glow, { transform: [{ translateX: knobX }] }]}>
          <View style={styles.knob} />
        </Animated.View>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  root: {
    // Height is supplied by the parent's `style`.
    justifyContent: 'center',
  },
  scrim: {
    position: 'absolute',
    top: -2,
    bottom: -2,
    left: -2,
    right: -2,
    borderRadius: 999,
    backgroundColor: THEME.scrim,
  },
  track: {
    ...StyleSheet.absoluteFillObject,
    borderRadius: 999,
    overflow: 'hidden',
    backgroundColor: THEME.track,
  },
  fill: {
    ...StyleSheet.absoluteFillObject,
    borderRadius: 999,
  },
  buffered: { backgroundColor: THEME.buffered },
  played:   { backgroundColor: THEME.lime },
  glow: {
    position: 'absolute',
    left: 0,
    top: '50%',
    width: GLOW,
    height: GLOW,
    marginTop: -GLOW / 2,
    marginLeft: -GLOW / 2,
    borderRadius: GLOW / 2,
    backgroundColor: THEME.glow,
    alignItems: 'center',
    justifyContent: 'center',
  },
  knob: {
    width: KNOB,
    height: KNOB,
    borderRadius: KNOB / 2,
    borderWidth: 2,
    borderColor: THEME.canvas,
    backgroundColor: THEME.lime,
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
  liveChip: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
    backgroundColor: THEME.scrim,
  },
  liveDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    marginRight: 6,
    backgroundColor: THEME.lime,
  },
  liveText: {
    color: THEME.textPrimary,
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.8,
  },
  aheadChip: {
    marginLeft: 'auto',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
    backgroundColor: THEME.scrim,
  },
  aheadText: {
    color: THEME.textSecondary,
    fontSize: 11,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
});

export default BufferBar;