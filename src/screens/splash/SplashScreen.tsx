//  src/screens/splash/SplashScreen.tsx
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Animated, Easing, Image, Platform, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RootStackParamList } from '../../types/navigation';
import { checkForOTAUpdate } from '../../services/OTAUpdateService';
import { useChannelContext } from '../../context/ChannelContext';

type SplashScreenNavigationProp = NativeStackNavigationProp<RootStackParamList, 'Splash'>;
interface Props {
  navigation: SplashScreenNavigationProp;
  /** Hold the splash in place until the app security bootstrap has completed. */
  startupReady?: boolean;
}

// ─── Copy (as in Figma) ──────────────────────────────────────────────────────
const TITLE   = 'IPTV';
const TAGLINE = 'Live TV. Live sport.';
const FOOTER  = 'LOGO PLACEHOLDER';

const MIN_SPLASH_MS = 3800;
const MAX_WAIT_MS   = 15000; // safety cap so a dead API can't strand the user here

const IS_TV = Platform.isTV === true;

// Gradients, glow and shadows are pre-rendered: no extra libraries, no runtime blur.
const IMG = {
  bg:       IS_TV ? require('../../assets/splash/bg_tv.png')   : require('../../assets/splash/bg_phone.png'),
  logo:     IS_TV ? require('../../assets/splash/logo_tv.png') : require('../../assets/splash/logo_phone.png'),
  glow:     require('../../assets/splash/glow.png'),
  progress: require('../../assets/splash/progress.png'),
};

const SplashScreen: React.FC<Props> = ({ navigation, startupReady = true }) => {
  const { width, height } = useWindowDimensions();
  const { isLoading: channelsLoading } = useChannelContext();

  // ─── Layout ────────────────────────────────────────────────────────────────
  // All numbers below are from the 390×844 phone frame.
  // The 1920×1080 TV frame is the same artwork at 1.8×.
  const scale = IS_TV ? (width / 1920) * 1.8 : Math.min(width / 390, height / 844);
  const s = (v: number) => v * scale;
  const cx = width / 2;
  const cy = height * (IS_TV ? 442.8 / 1080 : 331.4 / 844); // logo centre

  const centred = (size: number) => ({
    position: 'absolute' as const,
    left: cx - s(size) / 2,
    top: cy - s(size) / 2,
    width: s(size),
    height: s(size),
  });
  const orbit = (size: number, alpha: number) => [
    centred(size),
    {
      borderRadius: s(size) / 2,
      borderWidth: IS_TV ? s(1 / 1.8) : s(1),
      borderColor: `rgba(196,245,101,${alpha})`,
    },
  ];
  const line = (top: number, size: number, lineHeight: number) => [
    styles.line,
    { top: cy + s(top), fontSize: s(size), lineHeight: s(lineHeight) },
  ];

  // ─── Animation (native driver only) ────────────────────────────────────────
  const intro = useRef(new Animated.Value(0)).current;
  const slide = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    const fade = Animated.timing(intro, {
      toValue: 1, duration: 500, easing: Easing.out(Easing.cubic), useNativeDriver: true,
    });
    const step = (toValue: number) => Animated.timing(slide, {
      toValue, duration: 900, easing: Easing.inOut(Easing.quad), useNativeDriver: true,
    });
    const loader = Animated.loop(Animated.sequence([step(1), step(0)]));
    fade.start();
    loader.start();
    return () => { fade.stop(); loader.stop(); };
  }, [intro, slide]);

  // ─── Navigation gate ───────────────────────────────────────────────────────
  const [minElapsed, setMinElapsed] = useState(false);
  const [otaChecked, setOtaChecked] = useState(false);
  const updateRef    = useRef(false);
  const navigatedRef = useRef(false);

  const goNext = useCallback(() => {
    if (navigatedRef.current) return;
    navigatedRef.current = true;
    navigation.reset({ index: 0, routes: [{ name: updateRef.current ? 'OTAUpdate' : 'Selection' }] });
  }, [navigation]);

  useEffect(() => {
    if (!startupReady) return;

    let cancelled = false;
    const minTimer = setTimeout(() => setMinElapsed(true), MIN_SPLASH_MS);
    const maxTimer = setTimeout(() => {
      console.warn('[Splash] Max wait exceeded — navigating anyway');
      goNext();
    }, MAX_WAIT_MS);

    checkForOTAUpdate()
      .then(result => { if (!cancelled) updateRef.current = !!result?.updateAvailable; })
      .catch(err => console.warn('[Splash] OTA check failed', err))
      .finally(() => { if (!cancelled) setOtaChecked(true); });

    return () => {
      cancelled = true;
      clearTimeout(minTimer);
      clearTimeout(maxTimer);
    };
  }, [goNext, startupReady]);

  useEffect(() => {
    if (startupReady && minElapsed && otaChecked && !channelsLoading) goNext();
  }, [startupReady, minElapsed, otaChecked, channelsLoading, goNext]);

  // ─── Render ────────────────────────────────────────────────────────────────
  const travel = slide.interpolate({ inputRange: [0, 1], outputRange: [0, s(96 - 44)] });

  return (
    <View style={styles.root}>
      <Image source={IMG.bg} style={[styles.fill, { width, height }]} resizeMode="stretch" fadeDuration={0} />
      <Image source={IMG.glow} style={centred(430)} fadeDuration={0} />
      <View style={orbit(340, 0.045)} />
      <View style={orbit(240, 0.1)} />

      <Animated.View style={[styles.fill, { width, height, opacity: intro }]}>
        {/* 72px tile + 40px shadow padding on each side */}
        <Image source={IMG.logo} style={centred(152)} fadeDuration={0} />

        <Text allowFontScaling={false}
          style={[line(60, 44, 53), styles.title, { letterSpacing: s(44 * 0.06) }]}>
          {TITLE}
        </Text>
        <Text allowFontScaling={false} style={[line(118, 16, 19), styles.tagline]}>
          {TAGLINE}
        </Text>

        <View style={[styles.track, {
          left: cx - s(48), top: cy + s(182), width: s(96), height: s(3), borderRadius: s(2),
        }]}>
          {/* 44×3 bar + 12px glow padding */}
          <Animated.Image source={IMG.progress} fadeDuration={0} style={{
            position: 'absolute', left: s(-12), top: s(-12), width: s(68), height: s(27),
            transform: [{ translateX: travel }],
          }} />
        </View>

        <Text allowFontScaling={false}
          style={[styles.line, styles.footer, {
            bottom: s(60), fontSize: s(10), lineHeight: s(12), letterSpacing: s(10 * 0.12),
          }]}>
          {FOOTER}
        </Text>
      </Animated.View>
    </View>
  );
};

const styles = StyleSheet.create({
  root:    { flex: 1, backgroundColor: '#080B12', overflow: 'hidden' },
  fill:    { position: 'absolute', left: 0, top: 0 },
  line:    { position: 'absolute', left: 0, right: 0, textAlign: 'center', includeFontPadding: false },
  title:   { fontFamily: 'Inter-Bold',    color: '#F5F7FB' },
  tagline: { fontFamily: 'Inter-Regular', color: '#95A2B7' },
  footer:  { fontFamily: 'Inter-Medium',  color: '#9FAEBB' },
  track:   { position: 'absolute', backgroundColor: '#25372B' },
});

export default SplashScreen;
