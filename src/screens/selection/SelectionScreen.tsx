//  src/screens/selection/SelectionScreen.tsx
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Animated,
  Easing,
  Image,
  ImageSourcePropType,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Icon from 'react-native-vector-icons/MaterialCommunityIcons';
import { RootStackParamList } from '../../types/navigation';
import { useSettings } from '../../context/SettingsContext';

type SelectionScreenNavigationProp = NativeStackNavigationProp<RootStackParamList, 'Selection'>;
interface Props { navigation: SelectionScreenNavigationProp; }
type CardId = 'live' | 'sports';

const IS_TV = Platform.isTV === true;

// 0 = wait for the user to choose (as in the Figma design).
// Set to e.g. 5 to go to Live TV automatically after 5 seconds.
const AUTO_ADVANCE_SECONDS = 0;

// Optional photo behind each card (the Figma cards have an image slot).
// Example: live: require('../../assets/selection/live.jpg')
const CARD_IMAGES: Record<CardId, ImageSourcePropType | null> = { live: null, sports: null };

const OVERLAY = require('../../assets/selection/card_overlay.png');
const BG      = IS_TV ? require('../../assets/selection/bg_tv.png') : require('../../assets/selection/bg_phone.png');

const C = {
  root: '#090C12', cardBase: '#0E1721',
  lime: '#C4F565', white: '#F5F7FB', sub: '#95A2B7', desc: '#C5CEDC', tag: '#C2D2C4',
  plate: '#1F2C32', plateBorder: 'rgba(120,149,141,0.3)',
  btnOff: '#16232B', arrowOn: '#0B1310',
  borderOn: 'rgba(196,245,101,0.85)', borderOff: 'rgba(75,92,112,0.65)',
};

// Every number is taken from the Figma frames (phone 390×800 body, TV 1920×1080).
const L = IS_TV ? {
  w: 1920, h: 1080,
  logo:  { x: 96,  y: 70,  fs: 32, lh: 39 },
  title: { x: 320, y: 232, fs: 64, lh: 77 },
  sub:   { x: 320, y: 322, fs: 26, lh: 31 },
  card:  { w: 620, h: 362, y: 428, xs: [320, 980], bw: 2, r: 28 },
  cTitle:{ x: 38,  y: 146, fs: 48, lh: 58 },
  cDesc: { x: 38,  y: 216, fs: 24, lh: 29 },
  plate: { x: 34,  y: 34,  size: 60, r: 16, icon: 32 },
  btn:   { x: 514, y: 36,  size: 64, r: 28, icon: 26 },
  tag:   { x: 38,  y: 306, fs: 17, lh: 21, ls: 1.1 },
  hint:  { y: 924, fs: 22, lh: 27 },
  copy: {
    title: 'What are you watching today?',
    sub:   'Choose your experience',
    hint:  'Use your remote to choose  ·  Press OK to continue',
  },
} : {
  w: 390, h: 800,
  logo:  { x: 24, y: 26,  fs: 20, lh: 24 },
  title: { x: 24, y: 94,  fs: 34, lh: 41 },
  sub:   { x: 24, y: 190, fs: 14, lh: 17 },
  card:  { w: 342, h: 184, y: 248, xs: [24, 24], bw: 1, r: 20, y2: 456 },
  cTitle:{ x: 20, y: 78,  fs: 26, lh: 31 },
  cDesc: { x: 20, y: 116, fs: 13, lh: 16 },
  plate: { x: 18, y: 18,  size: 42, r: 12, icon: 24 },
  btn:   { x: 280, y: 18, size: 44, r: 19, icon: 20 },
  tag:   { x: 20, y: 155, fs: 10, lh: 12, ls: 0.5 },
  hint:  { y: 718, fs: 12, lh: 15 },
  copy: {
    title: 'What are you\nwatching today?',
    sub:   'Two ways to tune in. Your choice.',
    hint:  'Choose a destination to get started',
  },
};

// ─── Card ─────────────────────────────────────────────────────────────────────
interface CardProps {
  s: number; left: number; top: number;
  focused: boolean; preferred?: boolean;
  title: string; desc: string; tag: string; icon: string;
  image: ImageSourcePropType | null;
  onPress: () => void; onFocus: () => void;
}

const Card = React.memo(({ s, left, top, focused, preferred, title, desc, tag, icon, image, onPress, onFocus }: CardProps) => {
  const k = (v: number) => v * s;
  const txt = (x: number, y: number, fs: number, lh: number) => ({
    position: 'absolute' as const, left: k(x), top: k(y), fontSize: k(fs), lineHeight: k(lh),
  });
  return (
    <Pressable
      focusable
      hasTVPreferredFocus={preferred}
      onPress={onPress}
      onFocus={onFocus}
      accessibilityRole="button"
      accessibilityLabel={`${title}. ${desc}`}
      style={({ pressed }) => [
        styles.card,
        {
          left: k(left), top: k(top), width: k(L.card.w), height: k(L.card.h),
          borderRadius: k(L.card.r), borderWidth: k(L.card.bw),
          borderColor: focused ? C.borderOn : C.borderOff,
        },
        focused && IS_TV && styles.cardFocusedTV,
        pressed && styles.cardPressed,
      ]}
    >
      {image && <Image source={image} style={StyleSheet.absoluteFill} resizeMode="cover" fadeDuration={0} />}
      <Image source={OVERLAY} style={StyleSheet.absoluteFill} resizeMode="stretch" fadeDuration={0} />

      <View style={[styles.plate, {
        left: k(L.plate.x), top: k(L.plate.y), width: k(L.plate.size), height: k(L.plate.size),
        borderRadius: k(L.plate.r),
      }]}>
        <Icon name={icon} size={k(L.plate.icon)} color={focused ? C.lime : C.white} />
      </View>

      <View style={[styles.arrowBtn, {
        left: k(L.btn.x), top: k(L.btn.y), width: k(L.btn.size), height: k(L.btn.size),
        borderRadius: k(L.btn.r), backgroundColor: focused ? C.lime : C.btnOff,
      }]}>
        <Icon name="arrow-right" size={k(L.btn.icon)} color={focused ? C.arrowOn : C.white} />
      </View>

      <Text allowFontScaling={false}
        style={[txt(L.cTitle.x, L.cTitle.y, L.cTitle.fs, L.cTitle.lh), styles.cardTitle,
          { letterSpacing: -0.02 * k(L.cTitle.fs) }]}>
        {title}
      </Text>
      <Text allowFontScaling={false}
        style={[txt(L.cDesc.x, L.cDesc.y, L.cDesc.fs, L.cDesc.lh), styles.cardDesc]}>
        {desc}
      </Text>
      <Text allowFontScaling={false}
        style={[txt(L.tag.x, L.tag.y, L.tag.fs, L.tag.lh), styles.cardTag, { letterSpacing: k(L.tag.ls) }]}>
        {tag}
      </Text>
    </Pressable>
  );
});

// ─── Screen ───────────────────────────────────────────────────────────────────
const SelectionScreen: React.FC<Props> = ({ navigation }) => {
  const { setUIMode } = useSettings();
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();

  // Which card is highlighted. The remote moves it; touch leaves Live TV highlighted.
  const [focused, setFocused] = useState<CardId>('live');
  const [notice, setNotice]   = useState(false);

  const fade        = useRef(new Animated.Value(0)).current;
  const busyRef     = useRef(false);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const a = Animated.timing(fade, {
      toValue: 1, duration: 250, easing: Easing.out(Easing.cubic), useNativeDriver: true,
    });
    a.start();
    return () => {
      a.stop();
      if (noticeTimer.current) clearTimeout(noticeTimer.current);
    };
  }, [fade]);

  // "Live TV" = the existing Advanced UI; the route and mode names are unchanged.
  const openLiveTv = useCallback(async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    try {
      await setUIMode('advanced');
    } catch (e) {
      console.warn('[Selection] setUIMode failed', e);
    }
    navigation.replace('AdvancedUI');
  }, [navigation, setUIMode]);

  // "Sports" = the existing Simple UI, still not shipped.
  const openSports = useCallback(() => {
    setNotice(true);
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(false), 2500);
  }, []);

  useEffect(() => {
    if (AUTO_ADVANCE_SECONDS <= 0) return;
    const t = setTimeout(openLiveTv, AUTO_ADVANCE_SECONDS * 1000);
    return () => clearTimeout(t);
  }, [openLiveTv]);

  const focusLive   = useCallback(() => setFocused('live'), []);
  const focusSports = useCallback(() => setFocused('sports'), []);

  // Scale the Figma frame to the screen and centre it.
  const availH = IS_TV ? height : height - insets.top - insets.bottom;
  const s  = Math.min(width / L.w, availH / L.h);
  const ox = (width - L.w * s) / 2;
  const oy = IS_TV ? (height - L.h * s) / 2 : insets.top;
  const k  = (v: number) => v * s;

  const hintText = notice ? 'Sports is coming soon' : L.copy.hint;
  const hintStyle = {
    left: 0, right: 0, textAlign: 'center' as const,
    fontSize: k(L.hint.fs), lineHeight: k(L.hint.lh),
  };

  return (
    <View style={styles.root}>
      <Image source={BG} style={{ position: 'absolute', left: 0, top: 0, width, height }}
        resizeMode="stretch" fadeDuration={0} />

      <Animated.View style={[StyleSheet.absoluteFill, { opacity: fade }]}>
        <View style={{ position: 'absolute', left: ox, top: oy, width: k(L.w), height: k(L.h) }}>
          <Text allowFontScaling={false}
            style={[styles.logo, { left: k(L.logo.x), top: k(L.logo.y), fontSize: k(L.logo.fs), lineHeight: k(L.logo.lh) }]}>
            IPTV
          </Text>

          <Text allowFontScaling={false}
            style={[styles.title, {
              left: k(L.title.x), top: k(L.title.y), fontSize: k(L.title.fs), lineHeight: k(L.title.lh),
              letterSpacing: -0.03 * k(L.title.fs),
            }]}>
            {L.copy.title}
          </Text>
          <Text allowFontScaling={false}
            style={[styles.sub, { left: k(L.sub.x), top: k(L.sub.y), fontSize: k(L.sub.fs), lineHeight: k(L.sub.lh) }]}>
            {L.copy.sub}
          </Text>

          <Card
            s={s} left={L.card.xs[0]} top={L.card.y}
            focused={focused === 'live'} preferred
            title="Live TV" desc="Your channels, all in one place."
            tag={'LIVE CHANNELS  /  EASY BROWSING'} icon="television"
            image={CARD_IMAGES.live}
            onPress={openLiveTv} onFocus={focusLive}
          />
          <Card
            s={s} left={L.card.xs[1]} top={IS_TV ? L.card.y : (L.card as any).y2}
            focused={focused === 'sports'}
            title="Sports" desc="Big moments. Every match."
            tag={'EVENT HIGHLIGHTS  /  LIVE SCORES'} icon="trophy-outline"
            image={CARD_IMAGES.sports}
            onPress={openSports} onFocus={focusSports}
          />

          {IS_TV && (
            <View style={[styles.okRow, { top: k(853), height: k(42) }]} pointerEvents="none">
              <View style={[styles.okKey, { width: k(64), height: k(42), borderRadius: k(10), borderWidth: Math.max(1, k(1)) }]}>
                <Text allowFontScaling={false} style={[styles.okText, { fontSize: k(20), lineHeight: k(24) }]}>OK</Text>
              </View>
              <Text allowFontScaling={false}
                style={[styles.okLabel, { marginLeft: k(14), fontSize: k(22), lineHeight: k(27) }]}>
                to select
              </Text>
            </View>
          )}

          {IS_TV && (
            <Text allowFontScaling={false} style={[styles.hint, hintStyle, { top: k(L.hint.y) }]}>
              {hintText}
            </Text>
          )}
        </View>

        {!IS_TV && (
          <Text allowFontScaling={false}
            style={[styles.hint, hintStyle, { bottom: insets.bottom + k(800 - L.hint.y - L.hint.lh) }]}>
            {hintText}
          </Text>
        )}
      </Animated.View>
    </View>
  );
};

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: C.root, overflow: 'hidden' },

  logo:  { position: 'absolute', fontFamily: 'Inter-Bold', color: C.lime, includeFontPadding: false },
  title: { position: 'absolute', fontFamily: 'Inter-Bold', color: C.white, includeFontPadding: false },
  sub:   { position: 'absolute', fontFamily: 'Inter-Regular', color: C.sub, includeFontPadding: false },

  card: { position: 'absolute', backgroundColor: C.cardBase, overflow: 'hidden' },
  cardFocusedTV: { transform: [{ scale: 1.03 }] },
  cardPressed:   { opacity: 0.9 },

  plate: {
    position: 'absolute', backgroundColor: C.plate,
    borderWidth: 1, borderColor: C.plateBorder,
    alignItems: 'center', justifyContent: 'center',
  },
  arrowBtn: { position: 'absolute', alignItems: 'center', justifyContent: 'center' },

  cardTitle: { fontFamily: 'Inter-SemiBold', color: C.white, includeFontPadding: false },
  cardDesc:  { fontFamily: 'Inter-Regular',  color: C.desc,  includeFontPadding: false },
  cardTag:   { fontFamily: 'Inter-Medium',   color: C.tag,   includeFontPadding: false },

  hint: { position: 'absolute', fontFamily: 'Inter-Regular', color: C.sub, includeFontPadding: false },

  okRow:   { position: 'absolute', left: 0, right: 0, flexDirection: 'row', alignItems: 'center', justifyContent: 'center' },
  okKey:   { backgroundColor: '#202B38', borderColor: '#526074', alignItems: 'center', justifyContent: 'center' },
  okText:  { fontFamily: 'Inter-SemiBold', color: C.white, includeFontPadding: false },
  okLabel: { fontFamily: 'Inter-Medium', color: '#AEBBCC', includeFontPadding: false },
});

export default SelectionScreen;