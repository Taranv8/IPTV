// src/screens/advanced/AdvancedUIScreen.tsx
//
// Live TV home rebuilt to the Figma design (Google TV 1920x1080 + Android
// phone 390x844 portrait).
//
// ── WHAT CHANGED ─────────────────────────────────────────────────────────────
// • TV home      → new header (brand · Live TV · Sports · search · clock),
//                  Region (country) + Genre sidebars, featured card, 4-col grid,
//                  remote-guide footer.
// • Phone home   → new header (title · country dropdown · search), genre chips
//                  (All / News / Movies / More), featured card, 2-col grid,
//                  bottom nav (Live TV / Sports).
// • Language list is replaced with a Country list.
// • "Choose" is removed everywhere. "Sports" → SimpleUI screen (see SPORTS_ROUTE).
//
// ── WHAT IS UNTOUCHED ────────────────────────────────────────────────────────
// Everything after a channel is pressed: the single persistent <VideoPlayer>,
// fullscreen / immersive logic, center play-pause, exit button, TV overlay
// chrome, the phone "Now Playing" page and its "Up Next" list (it keeps the
// previous card look via <RecCard>), back handling, auto-hide timers.
//
// ── PERFORMANCE NOTES ────────────────────────────────────────────────────────
// • No gradients / blur / big shadows / per-card Animated. Focus = a 3px ring
//   View that is only mounted on the ONE focused card.
// • Cards are React.memo with a stable onPress (handleChannelSelect).
// • TV "featured" card follows focus through a tiny debounced store, so only
//   that card re-renders while D-pad scrolling — not the screen or the grid.
// • TV sizes come from one scale factor (width / 1920) in a memoised stylesheet.
// • FlatLists use row-based getItemLayout, removeClippedSubviews, small windows.
// ─────────────────────────────────────────────────────────────────────────────

import React, {
  useState,
  useRef,
  useCallback,
  useMemo,
  useEffect,
} from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Pressable,
  FlatList,
  Image,
  ScrollView,
  Platform,
  StatusBar,
  Animated,
  BackHandler,
  findNodeHandle,
} from 'react-native';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RootStackParamList } from '../../types/navigation';
import { useChannelContext } from '../../context/ChannelContext';
import { APP_CONFIG } from '../../constants/config';
import VideoPlayer from '../../components/player/VideoPlayer';
import Icon from 'react-native-vector-icons/MaterialCommunityIcons';
import { useOrientation } from '../../hooks/useOrientation';
import { Channel } from '../../types/channel';
import { lockToLandscape, lockToPortrait } from '../../utils/OrientationHelper';
import { enterImmersive, exitImmersive } from '../../utils/ImmersiveHelper';

// ─── TV event shim ────────────────────────────────────────────────────────────
type TVEventHandlerHook = (cb: (evt: { eventType: string }) => void) => void;
const _useTVEventHandler: TVEventHandlerHook | null = (() => {
  try { return require('react-native').useTVEventHandler ?? null; } catch { return null; }
})();
const _noopHook: TVEventHandlerHook = (_cb) => { useEffect(() => {}, []); };
const useSafeTVEvents = _useTVEventHandler ?? _noopHook;
// ─────────────────────────────────────────────────────────────────────────────

type AdvancedUIScreenNavigationProp = NativeStackNavigationProp<
  RootStackParamList,
  'AdvancedUI'
>;

interface Props {
  navigation: AdvancedUIScreenNavigationProp;
}

// ─── Constants ────────────────────────────────────────────────────────────────
const isTV = Platform.isTV;

// ⚠ Change this if your SimpleUIScreen is registered under another route name.
const SPORTS_ROUTE = 'SimpleUI';

const NOW_PLAYING_REC_COLS = isTV ? 4 : 3;
const VIDEO_ASPECT_RATIO = 16 / 9;

// Figma colour tokens
const C = {
  lime: '#C4F565',
  text: '#F5F7FB',
  muted: '#95A2B7',
  limeBg: '#253A29',
};

// ─── Filter data ──────────────────────────────────────────────────────────────
// Country replaces the old Language list. `short` is what the narrow TV rail
// and the phone dropdown show.
const COUNTRIES = [
  { code: 'All', short: 'All', label: 'All countries' },
  { code: 'UK',  short: 'UK',  label: 'United Kingdom' },
  { code: 'US',  short: 'US',  label: 'United States' },
  { code: 'IN',  short: 'IN',  label: 'India' },
  { code: 'CA',  short: 'CA',  label: 'Canada' },
  { code: 'AU',  short: 'AU',  label: 'Australia' },
];

const GENRES = [
  'All','Entertainment','Movies','Infotainment','Sports','News','Kids',
  'Lifestyle','Music','Devotional','Business News','Comedy',
];

const GENRE_ICONS: Record<string, string> = {
  All: 'view-grid-outline',
  Entertainment: 'drama-masks',
  Movies: 'movie-open-outline',
  Infotainment: 'information-outline',
  Sports: 'soccer',
  News: 'newspaper-variant-outline',
  Kids: 'teddy-bear',
  Lifestyle: 'heart-outline',
  Music: 'music-note',
  Devotional: 'meditation',
  'Business News': 'chart-line',
  Comedy: 'emoticon-happy-outline',
};

// Channel → country. Uses `country` / `countryCode` if your Channel has one,
// otherwise assumes India (your existing Hindi/Tamil/... playlist).
const getCountry = (ch: Channel): string => {
  const raw = String(
    (ch as any).country ?? (ch as any).countryCode ?? 'IN',
  ).toUpperCase();
  return raw === 'GB' ? 'UK' : raw;
};
const getGenre = (ch: Channel): string => ch.excelGenre || ch.group || '';
const chNum = (ch: Channel): string =>
  ch.number != null ? String(ch.number).padStart(2, '0') : '';

const keyExtractor = (item: Channel, index: number) =>
  String(item.id ?? `ch-${index}`);

// ─── Tiny helpers ─────────────────────────────────────────────────────────────
const useFocus = () => {
  const [focused, setFocused] = useState(false);
  const onFocus = useCallback(() => setFocused(true), []);
  const onBlur = useCallback(() => setFocused(false), []);
  return { focused, onFocus, onBlur };
};

const fmtTime = () => {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};
// Own component so the 20s tick re-renders one <Text>, not the screen.
const Clock = React.memo(({ style }: { style: any }) => {
  const [t, setT] = useState(fmtTime());
  useEffect(() => {
    const i = setInterval(() => setT(fmtTime()), 20000);
    return () => clearInterval(i);
  }, []);
  return <Text style={style}>{t}</Text>;
});

// Focus → featured card bridge (TV). Debounced so fast D-pad scrolling only
// re-renders the featured card once the user settles.
const focusStore = {
  subs: new Set<(c: Channel) => void>(),
  timer: null as ReturnType<typeof setTimeout> | null,
  set(c: Channel) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.subs.forEach(f => f(c)), 90);
  },
};

// ═════════════════════════════════════════════════════════════════════════════
//  TV HOME  (Figma 1920×1080, scaled by width/1920)
// ═════════════════════════════════════════════════════════════════════════════
const makeTv = (S: number) => {
  const p = (n: number) => Math.round(n * S);
  const st = StyleSheet.create({
    root: { flex: 1, backgroundColor: '#0E1620' },

    // header
    header: {
      height: p(144),
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: p(96),
    },
    hairline: {
      position: 'absolute',
      left: p(96),
      right: p(96),
      bottom: p(12),
      height: 1,
      backgroundColor: '#283548',
    },
    brand: { fontSize: p(32), lineHeight: p(39), fontWeight: '700', color: C.lime },
    nav: { flexDirection: 'row', alignItems: 'center', marginLeft: p(72), gap: p(24) },
    navItem: {
      height: p(64),
      paddingHorizontal: p(22),
      borderRadius: p(18),
      borderWidth: 2,
      borderColor: 'transparent',
      justifyContent: 'center',
    },
    navItemActive: { backgroundColor: '#243225' },
    navText: { fontSize: p(26), lineHeight: p(31), fontWeight: '600', color: C.muted },
    navTextActive: { color: C.text },
    navUnderline: {
      position: 'absolute',
      top: p(66),
      left: p(24),
      width: p(91),
      height: p(4),
      borderRadius: 2,
      backgroundColor: C.lime,
    },
    spacer: { flex: 1 },
    searchBtn: {
      width: p(64),
      height: p(64),
      borderRadius: p(32),
      backgroundColor: '#1A2635',
      borderWidth: 1,
      borderColor: 'rgba(67,82,103,0.6)',
      alignItems: 'center',
      justifyContent: 'center',
    },
    focusBorder: { borderColor: C.lime, borderWidth: 2 },
    clock: {
      marginLeft: p(70),
      marginRight: p(27),
      fontSize: p(26),
      lineHeight: p(31),
      fontWeight: '500',
      color: C.muted,
    },

    // body
    body: { flex: 1, flexDirection: 'row', paddingHorizontal: p(96), paddingTop: p(22) },
    leftCol: { width: p(506) },
    pageTitle: {
      fontSize: p(48),
      lineHeight: p(58),
      fontWeight: '700',
      letterSpacing: -1.44 * S,
      color: C.text,
    },
    pageSub: {
      marginTop: p(12),
      fontSize: p(18),
      lineHeight: p(22),
      fontWeight: '500',
      letterSpacing: 1.44 * S,
      color: C.muted,
    },
    selectors: { flex: 1, flexDirection: 'row', marginTop: p(12), marginBottom: p(60) },
    regionCol: { width: p(88) },
    genreCol: { flex: 1, marginLeft: p(24) },
    colLabel: {
      fontSize: p(16),
      lineHeight: p(19),
      fontWeight: '500',
      color: C.muted,
      marginBottom: p(17),
    },
    row: {
      height: p(60),
      borderRadius: p(12),
      borderWidth: 2,
      borderColor: 'transparent',
      marginBottom: p(16),
      flexDirection: 'row',
      alignItems: 'center',
    },
    rowCenter: { justifyContent: 'center' },
    rowSelected: { backgroundColor: C.limeBg },
    rowFocused: { borderColor: C.lime },
    regionCode: { fontSize: p(20), lineHeight: p(24), fontWeight: '600', color: C.muted },
    regionCodeSel: { color: C.lime },
    rowName: {
      flex: 1,
      marginLeft: p(16),
      fontSize: p(23),
      lineHeight: p(28),
      fontWeight: '500',
      color: C.muted,
    },
    rowNameSel: { color: C.lime, fontWeight: '600' },
    rowCount: {
      marginRight: p(26),
      fontSize: p(18),
      lineHeight: p(22),
      fontWeight: '500',
      color: '#8EA1B8',
    },
    rowCountSel: { color: C.lime },
    divider: {
      width: 1,
      height: p(734),
      marginLeft: p(24),
      backgroundColor: '#28384B',
      alignSelf: 'flex-start',
    },

    // right column
    rightCol: { flex: 1, marginLeft: p(23) },
    featured: {
      height: p(278),
      borderRadius: p(24),
      borderWidth: 1,
      borderColor: 'rgba(89,115,140,0.55)',
      backgroundColor: '#0F1D2D',
      overflow: 'hidden',
      paddingLeft: p(32),
    },
    featLabel: {
      marginTop: p(27),
      fontSize: p(20),
      lineHeight: p(24),
      fontWeight: '700',
      color: C.lime,
    },
    featTitle: {
      marginTop: p(25),
      maxWidth: p(720),
      fontSize: p(52),
      lineHeight: p(63),
      fontWeight: '700',
      letterSpacing: -1.04 * S,
      color: C.text,
    },
    featSub: {
      marginTop: p(6),
      maxWidth: p(720),
      fontSize: p(24),
      lineHeight: p(29),
      fontWeight: '400',
      color: '#CAD6E5',
    },
    hdBadge: {
      position: 'absolute',
      top: p(25),
      right: p(36),
      width: p(88),
      height: p(34),
      borderRadius: p(8),
      backgroundColor: '#152534',
      borderWidth: 1,
      borderColor: 'rgba(106,127,149,0.5)',
      alignItems: 'center',
      justifyContent: 'center',
    },
    hdText: { fontSize: p(18), lineHeight: p(22), fontWeight: '600', color: '#E5EDF7' },
    watchBtn: {
      position: 'absolute',
      top: p(94),
      right: p(36),
      width: p(304),
      height: p(72),
      borderRadius: p(14),
      backgroundColor: C.lime,
      borderWidth: 3,
      borderColor: C.lime,
      flexDirection: 'row',
      alignItems: 'center',
      paddingLeft: p(25),
    },
    watchBtnFocused: { borderColor: '#FFFFFF' },
    watchText: {
      marginLeft: p(18),
      fontSize: p(23),
      lineHeight: p(28),
      fontWeight: '600',
      color: '#090C12',
    },
    browseRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginTop: p(40),
      marginBottom: p(24),
    },
    browseTitle: { fontSize: p(30), lineHeight: p(36), fontWeight: '600', color: C.text },
    browseCount: { fontSize: p(22), lineHeight: p(27), fontWeight: '400', color: C.muted },

    // grid card
    cell: { marginBottom: p(26) },
    card: {
      width: p(274),
      height: p(164),
      borderRadius: p(18),
      backgroundColor: '#152537',
      borderWidth: 1,
      borderColor: 'rgba(92,112,137,0.45)',
      overflow: 'hidden',
    },
    cardActive: { borderColor: 'rgba(196,245,101,0.6)' },
    // Only mounted on the single focused card — no shadow / elevation.
    cardRing: {
      ...StyleSheet.absoluteFillObject,
      borderRadius: p(18),
      borderWidth: 3,
      borderColor: C.lime,
    },
    cardNum: {
      position: 'absolute',
      left: p(22),
      top: p(20),
      fontSize: p(20),
      lineHeight: p(24),
      fontWeight: '700',
      letterSpacing: 1.6 * S,
      color: C.lime,
    },
    cardQ: {
      position: 'absolute',
      left: p(193),
      top: p(17),
      width: p(60),
      height: p(32),
      borderRadius: p(8),
      backgroundColor: '#101E2C',
      alignItems: 'center',
      justifyContent: 'center',
    },
    cardQText: { fontSize: p(18), lineHeight: p(22), fontWeight: '500', color: '#D9E4F1' },
    cardName: {
      position: 'absolute',
      left: p(22),
      right: p(22),
      top: p(64),
      fontSize: p(28),
      lineHeight: p(34),
      fontWeight: '600',
      letterSpacing: -0.56 * S,
      color: C.text,
    },
    cardLogo: {
      position: 'absolute',
      right: p(18),
      bottom: p(14),
      width: p(110),
      height: p(48),
    },

    guide: {
      height: p(140),
      borderTopWidth: 1,
      borderTopColor: '#2C3A4C',
      paddingTop: p(31),
    },
    guideText: { fontSize: p(20), lineHeight: p(24), fontWeight: '400', color: '#AABBD0' },
  });
  return { p, st };
};
type TvM = ReturnType<typeof makeTv>;

const TVNavItem = React.memo(
  ({ label, active, onPress, m }: { label: string; active: boolean; onPress: () => void; m: TvM }) => {
    const { focused, onFocus, onBlur } = useFocus();
    return (
      <View>
        <Pressable
          focusable
          onPress={onPress}
          onFocus={onFocus}
          onBlur={onBlur}
          style={[m.st.navItem, active && m.st.navItemActive, focused && m.st.rowFocused]}
          accessibilityRole="button"
          accessibilityLabel={label}
        >
          <Text style={[m.st.navText, active && m.st.navTextActive]}>{label}</Text>
        </Pressable>
        {active && <View style={m.st.navUnderline} />}
      </View>
    );
  },
);

const TVSearch = React.memo(({ m }: { m: TvM }) => {
  const { focused, onFocus, onBlur } = useFocus();
  return (
    <Pressable
      focusable
      onFocus={onFocus}
      onBlur={onBlur}
      onPress={() => { /* TODO: wire to your search screen (demo button) */ }}
      style={[m.st.searchBtn, focused && m.st.focusBorder]}
      accessibilityRole="button"
      accessibilityLabel="Search"
    >
      <Icon name="magnify" size={m.p(30)} color={C.text} />
    </Pressable>
  );
});

const TVRegionRow = React.memo(
  ({ code, short, selected, onSelect, m }: {
    code: string; short: string; selected: boolean; onSelect: (c: string) => void; m: TvM;
  }) => {
    const { focused, onFocus, onBlur } = useFocus();
    const press = useCallback(() => onSelect(code), [onSelect, code]);
    return (
      <Pressable
        focusable
        onPress={press}
        onFocus={onFocus}
        onBlur={onBlur}
        style={[m.st.row, m.st.rowCenter, selected && m.st.rowSelected, focused && m.st.rowFocused]}
        accessibilityRole="button"
        accessibilityState={{ selected }}
      >
        <Text style={[m.st.regionCode, selected && m.st.regionCodeSel]}>{short}</Text>
      </Pressable>
    );
  },
);

const TVGenreRow = React.memo(
  ({ genre, count, selected, onSelect, m }: {
    genre: string; count: number; selected: boolean; onSelect: (g: string) => void; m: TvM;
  }) => {
    const { focused, onFocus, onBlur } = useFocus();
    const press = useCallback(() => onSelect(genre), [onSelect, genre]);
    return (
      <Pressable
        focusable
        hasTVPreferredFocus={selected}
        onPress={press}
        onFocus={onFocus}
        onBlur={onBlur}
        style={[m.st.row, selected && m.st.rowSelected, focused && m.st.rowFocused]}
        accessibilityRole="button"
        accessibilityState={{ selected }}
      >
        <View style={{ marginLeft: m.p(16) }}>
          <Icon
            name={GENRE_ICONS[genre] ?? 'television-classic'}
            size={m.p(26)}
            color={selected ? C.lime : '#A7B7CA'}
          />
        </View>
        <Text style={[m.st.rowName, selected && m.st.rowNameSel]} numberOfLines={1}>
          {genre === 'All' ? 'All channels' : genre}
        </Text>
        <Text style={[m.st.rowCount, selected && m.st.rowCountSel]}>{count}</Text>
      </Pressable>
    );
  },
);

const TVCard = React.memo(
  ({ channel, onPress, m }: { channel: Channel; onPress: (c: Channel) => void; m: TvM }) => {
    const { focused, onFocus, onBlur } = useFocus();
    const handleFocus = useCallback(() => {
      onFocus();
      focusStore.set(channel);
    }, [onFocus, channel]);
    const press = useCallback(() => onPress(channel), [onPress, channel]);
    return (
      <Pressable
        focusable
        onPress={press}
        onFocus={handleFocus}
        onBlur={onBlur}
        style={m.st.card}
        accessibilityRole="button"
        accessibilityLabel={`Channel ${channel.number}: ${channel.name}`}
      >
        {!!channel.logo && (
          <Image
            source={{ uri: channel.logo }}
            style={m.st.cardLogo}
            resizeMode="contain"
            fadeDuration={0}
          />
        )}
        <Text style={m.st.cardNum}>{chNum(channel)}</Text>
        {channel.isHD && (
          <View style={m.st.cardQ}>
            <Text style={m.st.cardQText}>HD</Text>
          </View>
        )}
        <Text style={m.st.cardName} numberOfLines={1}>{channel.name}</Text>
        {focused && <View pointerEvents="none" style={m.st.cardRing} />}
      </Pressable>
    );
  },
);

const TVFeatured = React.memo(
  ({ fallback, onWatch, m }: { fallback: Channel | undefined; onWatch: (c: Channel) => void; m: TvM }) => {
    const [focusedCh, setFocusedCh] = useState<Channel | null>(null);
    const btn = useFocus();
    useEffect(() => {
      focusStore.subs.add(setFocusedCh);
      return () => { focusStore.subs.delete(setFocusedCh); };
    }, []);
    // List changed (filter) → forget the stale focused channel.
    useEffect(() => { setFocusedCh(null); }, [fallback?.id]);

    const ch = focusedCh ?? fallback;
    const watch = useCallback(() => { if (ch) onWatch(ch); }, [ch, onWatch]);
    if (!ch) return null;

    return (
      <View style={m.st.featured}>
        <Text style={m.st.featLabel}>{`ON NOW  /  CHANNEL ${chNum(ch)}`}</Text>
        <Text style={m.st.featTitle} numberOfLines={1}>{ch.name}</Text>
        <Text style={m.st.featSub} numberOfLines={1}>
          {`${getGenre(ch) || 'Live'} · 24-hour coverage`}
        </Text>

        {ch.isHD && (
          <View style={m.st.hdBadge}>
            <Text style={m.st.hdText}>HD</Text>
          </View>
        )}

        <Pressable
          focusable
          onPress={watch}
          onFocus={btn.onFocus}
          onBlur={btn.onBlur}
          style={[m.st.watchBtn, btn.focused && m.st.watchBtnFocused]}
          accessibilityRole="button"
          accessibilityLabel="Watch channel"
        >
          <Icon name="play" size={m.p(32)} color="#090C12" />
          <Text style={m.st.watchText}>Watch channel</Text>
        </Pressable>
      </View>
    );
  },
);

interface TVHomeProps {
  m: TvM;
  channels: Channel[];
  selectedCountry: string;
  selectedGenre: string;
  genreCounts: Record<string, number>;
  onCountry: (c: string) => void;
  onGenre: (g: string) => void;
  onSelect: (c: Channel) => void;
  onSports: () => void;
}

const TVHome: React.FC<TVHomeProps> = React.memo(
  ({ m, channels, selectedCountry, selectedGenre, genreCounts, onCountry, onGenre, onSelect, onSports }) => {
    const { p, st } = m;
    const COLS = 4;
    const rowH = p(164) + p(26);

    const renderItem = useCallback(
      ({ item }: { item: Channel }) => (
        <View style={st.cell}>
          <TVCard channel={item} onPress={onSelect} m={m} />
        </View>
      ),
      [m, st, onSelect],
    );
    const getItemLayout = useCallback(
      (_: any, index: number) => ({ length: rowH, offset: rowH * index, index }), // index = row
      [rowH],
    );

    return (
      <View style={st.root}>
        {/* Header */}
        <View style={st.header}>
          <Text style={st.brand}>{APP_CONFIG.APP_NAME}</Text>
          <View style={st.nav}>
            <TVNavItem label="Live TV" active onPress={() => {}} m={m} />
            <TVNavItem label="Sports" active={false} onPress={onSports} m={m} />
          </View>
          <View style={st.spacer} />
          <TVSearch m={m} />
          <Clock style={st.clock} />
          <View style={st.hairline} />
        </View>

        <View style={st.body}>
          {/* Left: title + Region + Genre */}
          <View style={st.leftCol}>
            <Text style={st.pageTitle}>Live TV</Text>
            <Text style={st.pageSub}>{`${channels.length} CHANNELS`}</Text>

            <View style={st.selectors}>
              <View style={st.regionCol}>
                <Text style={st.colLabel}>REGION</Text>
                <ScrollView showsVerticalScrollIndicator={false}>
                  {COUNTRIES.map(c => (
                    <TVRegionRow
                      key={c.code}
                      code={c.code}
                      short={c.short}
                      selected={selectedCountry === c.code}
                      onSelect={onCountry}
                      m={m}
                    />
                  ))}
                </ScrollView>
              </View>

              <View style={st.genreCol}>
                <Text style={st.colLabel}>GENRE</Text>
                <ScrollView showsVerticalScrollIndicator={false}>
                  {GENRES.map(g => (
                    <TVGenreRow
                      key={g}
                      genre={g}
                      count={genreCounts[g] ?? 0}
                      selected={selectedGenre === g}
                      onSelect={onGenre}
                      m={m}
                    />
                  ))}
                </ScrollView>
              </View>
            </View>
          </View>

          <View style={st.divider} />

          {/* Right: featured + grid + remote guide */}
          <View style={st.rightCol}>
            <TVFeatured fallback={channels[0]} onWatch={onSelect} m={m} />

            <View style={st.browseRow}>
              <Text style={st.browseTitle}>Browse channels</Text>
              <Text style={st.browseCount}>{`${channels.length} channels`}</Text>
            </View>

            <FlatList
              style={{ flex: 1 }}
              data={channels}
              renderItem={renderItem}
              keyExtractor={keyExtractor}
              numColumns={COLS}
              columnWrapperStyle={{ gap: p(26) }}
              showsVerticalScrollIndicator={false}
              getItemLayout={getItemLayout}
              initialNumToRender={COLS * 3}
              maxToRenderPerBatch={COLS * 2}
              windowSize={9}
              updateCellsBatchingPeriod={50}
              removeClippedSubviews
              ListEmptyComponent={
                <View style={styles.emptyState}>
                  <Icon name="television-off" size={46} color="#1e293b" />
                  <Text style={styles.emptyTitle}>No channels found</Text>
                  <Text style={styles.emptySubtitle}>Try changing Region or Genre</Text>
                </View>
              }
            />

            <View style={st.guide}>
              <Text style={st.guideText}>
                {'OK  Watch channel       ↑ ↓ ← →  Browse       Back  Exit'}
              </Text>
            </View>
          </View>
        </View>
      </View>
    );
  },
);

// ═════════════════════════════════════════════════════════════════════════════
//  PHONE HOME  (Figma 390×844 portrait, dp 1:1)
// ═════════════════════════════════════════════════════════════════════════════
const PH_HEADER_H = 18 + 172 + 24 + 22 + 18; // list header height, for getItemLayout
const PH_CARD_GAP_Y = 12;
const PH_CARD_GAP_X = 16;
const PH_PRIMARY_GENRES = ['All', 'News', 'Movies'];
const PH_MORE_GENRES = GENRES.filter(g => !PH_PRIMARY_GENRES.includes(g));

const PhoneCard = React.memo(
  ({ channel, isActive, w, h, onPress }: {
    channel: Channel; isActive: boolean; w: number; h: number; onPress: (c: Channel) => void;
  }) => {
    const press = useCallback(() => onPress(channel), [onPress, channel]);
    return (
      <Pressable
        onPress={press}
        style={({ pressed }) => [
          ph.card,
          { width: w, height: h },
          isActive && ph.cardActive,
          pressed && { opacity: 0.85 },
        ]}
        accessibilityRole="button"
        accessibilityLabel={`Channel ${channel.number}: ${channel.name}`}
        accessibilityState={{ selected: isActive }}
      >
      {!!channel.logo && (
  <Image
    source={{ uri: channel.logo }}
    style={ph.cardLogo}
    resizeMode="contain"
    fadeDuration={0}
  />
)}

{channel.isHD && (
  <View style={ph.cardBadge}>
    <Text style={ph.cardBadgeText}>HD</Text>
  </View>
)}

<Text style={ph.cardName} numberOfLines={1}>
  {channel.name}
</Text>
      </Pressable>
    );
  },
);

interface PhoneHomeProps {
  statusH: number;
  width: number;
  channels: Channel[];
  playingId?: string | number;
  selectedCountry: string;
  selectedGenre: string;
  onCountry: (c: string) => void;
  onGenre: (g: string) => void;
  onSelect: (c: Channel) => void;
  onSports: () => void;
}

const PhoneHome: React.FC<PhoneHomeProps> = React.memo(
  ({ statusH, width, channels, playingId, selectedCountry, selectedGenre, onCountry, onGenre, onSelect, onSports }) => {
    const [countryOpen, setCountryOpen] = useState(false);
    const [moreOpen, setMoreOpen] = useState(false);

    const cardW = Math.floor((width - 48 - PH_CARD_GAP_X) / 2);
    const cardH = Math.round((cardW * 98) / 163);
    const country = COUNTRIES.find(c => c.code === selectedCountry) ?? COUNTRIES[0];
    const moreActive = PH_MORE_GENRES.includes(selectedGenre);
    const featured = channels[0];

    const renderItem = useCallback(
      ({ item }: { item: Channel }) => (
        <View style={{ marginBottom: PH_CARD_GAP_Y }}>
          <PhoneCard
            channel={item}
            isActive={playingId === item.id}
            w={cardW}
            h={cardH}
            onPress={onSelect}
          />
        </View>
      ),
      [cardW, cardH, playingId, onSelect],
    );
    const getItemLayout = useCallback(
      (_: any, index: number) => {
        const len = cardH + PH_CARD_GAP_Y;
        return { length: len, offset: PH_HEADER_H + len * index, index }; // index = row
      },
      [cardH],
    );

    const watchFeatured = useCallback(() => { if (featured) onSelect(featured); }, [featured, onSelect]);

    const header = (
      <View style={{ paddingTop: 18 }}>
        {featured && (
          <Pressable
            onPress={watchFeatured}
            style={ph.featured}
            accessibilityRole="button"
            accessibilityLabel={`Watch ${featured.name}`}
          >
            <Text style={ph.featLabel}>{`ON NOW  /  CHANNEL ${chNum(featured)}`}</Text>
            <Text style={ph.featTitle} numberOfLines={1}>{featured.name}</Text>
            <Text style={ph.featSub} numberOfLines={1}>
              {`${getGenre(featured) || 'Live'} · 24-hour coverage`}
            </Text>
            <View style={ph.featPlay}>
              <Icon name="play" size={24} color="#090C12" />
            </View>
          </Pressable>
        )}
        <View style={ph.listTitleRow}>
          <Text style={ph.listTitle}>{selectedGenre === 'All' ? 'All channels' : selectedGenre}</Text>
          <Text style={ph.listCount}>{`${channels.length} channels`}</Text>
        </View>
      </View>
    );

    return (
      <View style={ph.root}>
        {/* Header: title · country · search */}
        <View style={[ph.header, { paddingTop: statusH + 18 }]}>
          <Text style={ph.title}>Live TV</Text>
          <Pressable
            style={ph.countryBtn}
            onPress={() => setCountryOpen(o => !o)}
            accessibilityRole="button"
            accessibilityLabel="Choose country"
          >
            <Text style={ph.countryText}>{country.label}</Text>
            <Icon name="chevron-down" size={18} color={C.lime} />
          </Pressable>
          <Pressable
            style={ph.searchBtn}
            onPress={() => { /* TODO: wire to your search screen (demo button) */ }}
            accessibilityRole="button"
            accessibilityLabel="Search"
          >
            <Icon name="magnify" size={24} color={C.text} />
          </Pressable>
        </View>

        {/* Genre chips */}
        <View style={ph.chipsRow}>
          {PH_PRIMARY_GENRES.map(g => (
            <Pressable
              key={g}
              onPress={() => onGenre(g)}
              style={[ph.chip, selectedGenre === g && ph.chipActive]}
              accessibilityRole="button"
              accessibilityState={{ selected: selectedGenre === g }}
            >
              <Text style={[ph.chipText, selectedGenre === g && ph.chipTextActive]}>{g}</Text>
            </Pressable>
          ))}
          <Pressable
            onPress={() => setMoreOpen(o => !o)}
            style={[ph.chip, moreActive && ph.chipActive]}
            accessibilityRole="button"
          >
            <Text style={[ph.chipText, moreActive && ph.chipTextActive]} numberOfLines={1}>
              {moreActive ? selectedGenre : 'More'}
            </Text>
            <Icon
              name={moreOpen ? 'chevron-up' : 'chevron-down'}
              size={16}
              color={moreActive ? '#090C12' : C.muted}
            />
          </Pressable>
        </View>
        {moreOpen && (
          <View style={ph.morePanel}>
            {PH_MORE_GENRES.map(g => (
              <Pressable
                key={g}
                onPress={() => { onGenre(g); setMoreOpen(false); }}
                style={[ph.chip, ph.chipSmall, selectedGenre === g && ph.chipActive]}
              >
                <Text style={[ph.chipText, selectedGenre === g && ph.chipTextActive]}>{g}</Text>
              </Pressable>
            ))}
          </View>
        )}

        <FlatList
          style={{ flex: 1 }}
          data={channels}
          renderItem={renderItem}
          keyExtractor={keyExtractor}
          numColumns={2}
          columnWrapperStyle={{ gap: PH_CARD_GAP_X, paddingHorizontal: 24 }}
          ListHeaderComponent={header}
          contentContainerStyle={{ paddingBottom: 12 }}
          showsVerticalScrollIndicator={false}
          getItemLayout={getItemLayout}
          initialNumToRender={10}
          maxToRenderPerBatch={8}
          windowSize={7}
          removeClippedSubviews
          ListEmptyComponent={
            <View style={styles.emptyState}>
              <Icon name="television-off" size={46} color="#1e293b" />
              <Text style={styles.emptyTitle}>No channels found</Text>
              <Text style={styles.emptySubtitle}>Try changing Country or Genre</Text>
            </View>
          }
        />

        {/* Bottom nav: Live TV · Sports */}
        <View style={ph.nav}>
          <Pressable style={ph.navItem} accessibilityRole="button" accessibilityState={{ selected: true }}>
            <View style={[ph.navPill, ph.navPillActive]}>
              <Icon name="television" size={22} color={C.lime} />
            </View>
            <Text style={[ph.navLabel, { color: C.lime }]}>Live TV</Text>
            <View style={ph.navUnderline} />
          </Pressable>
          <Pressable style={ph.navItem} onPress={onSports} accessibilityRole="button">
            <View style={ph.navPill}>
              <Icon name="trophy-outline" size={22} color={C.muted} />
            </View>
            <Text style={ph.navLabel}>Sports</Text>
          </Pressable>
        </View>

        {/* Country dropdown (plain absolute view — no Modal) */}
        {countryOpen && (
          <>
            <Pressable style={ph.backdrop} onPress={() => setCountryOpen(false)} />
            <View style={[ph.menu, { top: statusH + 18 + 44 + 4 }]}>
              {COUNTRIES.map(c => {
                const sel = c.code === selectedCountry;
                return (
                  <Pressable
                    key={c.code}
                    style={ph.menuRow}
                    onPress={() => { onCountry(c.code); setCountryOpen(false); }}
                  >
                    <Text style={[ph.menuText, sel && { color: C.lime, fontWeight: '700' }]}>{c.label}</Text>
                    <Text style={ph.menuCode}>{c.short}</Text>
                  </Pressable>
                );
              })}
            </View>
          </>
        )}
      </View>
    );
  },
);

const ph = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#0D131C' },

  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 24,
    paddingBottom: 28,
  },
  title: {
    flex: 1,
    fontSize: 30,
    lineHeight: 36,
    fontWeight: '700',
    letterSpacing: -0.9,
    color: C.text,
  },
  countryBtn: {
    height: 36,
    borderRadius: 12,
    backgroundColor: '#182230',
    paddingLeft: 12,
    paddingRight: 8,
    flexDirection: 'row',
    alignItems: 'center',
    marginRight: 10,
  },
  countryText: { fontSize: 12, lineHeight: 15, fontWeight: '500', color: C.text, marginRight: 4 },
  searchBtn: {
    width: 44,
    height: 44,
    borderRadius: 14,
    backgroundColor: '#1B2533',
    borderWidth: 1,
    borderColor: 'rgba(52,65,83,0.6)',
    alignItems: 'center',
    justifyContent: 'center',
  },

  chipsRow: { flexDirection: 'row', paddingHorizontal: 24, gap: 10 },
  chip: {
    height: 40,
    borderRadius: 12,
    paddingHorizontal: 17,
    backgroundColor: '#182230',
    borderWidth: 1,
    borderColor: 'rgba(61,75,96,0.5)',
    alignItems: 'center',
    justifyContent: 'center',
    flexDirection: 'row',
    gap: 2,
  },
  chipSmall: { height: 34, paddingHorizontal: 13 },
  chipActive: { backgroundColor: C.lime, borderColor: C.lime },
  chipText: { fontSize: 12, lineHeight: 15, fontWeight: '500', color: C.muted },
  chipTextActive: { color: '#090C12', fontWeight: '600' },
  morePanel: { flexDirection: 'row', flexWrap: 'wrap', paddingHorizontal: 24, paddingTop: 10, gap: 8 },

  featured: {
    marginHorizontal: 24,
    height: 172,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: 'rgba(83,103,125,0.5)',
    backgroundColor: '#0F1D2D',
    overflow: 'hidden',
    paddingLeft: 18,
    paddingRight: 100,
    marginBottom: 24,
  },
  featLabel: { marginTop: 18, fontSize: 10, lineHeight: 12, fontWeight: '700', color: C.lime },
  featTitle: {
    marginTop: 15,
    fontSize: 24,
    lineHeight: 29,
    fontWeight: '600',
    letterSpacing: -0.48,
    color: C.text,
  },
  featSub: { marginTop: 9, fontSize: 12, lineHeight: 15, fontWeight: '400', color: '#C8D2DF' },
  featPlay: {
    position: 'absolute',
    top: 58,
    right: 44,
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: C.lime,
    alignItems: 'center',
    justifyContent: 'center',
  },

  listTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 24,
    marginBottom: 18,
    height: 22,
  },
  listTitle: { fontSize: 18, lineHeight: 22, fontWeight: '600', color: C.text },
  listCount: { fontSize: 12, lineHeight: 15, fontWeight: '400', color: C.muted },

  card: {
    borderRadius: 14,
    backgroundColor: '#152537',
    borderWidth: 1,
    borderColor: 'rgba(75,93,112,0.4)',
    overflow: 'hidden',
  },
  cardActive: { borderWidth: 1.5, borderColor: 'rgba(139,185,86,0.65)' },
  cardNum: {
    position: 'absolute',
    left: 12,
    top: 12,
    fontSize: 11,
    lineHeight: 13,
    fontWeight: '700',
    color: C.lime,
  },
  cardBadge: {
    position: 'absolute',
    right: 12,
    top: 10,
    width: 28,
    height: 18,
    borderRadius: 5,
    backgroundColor: '#101C25',
    alignItems: 'center',
    justifyContent: 'center',
  },
  cardBadgeText: { fontSize: 9, lineHeight: 11, fontWeight: '500', color: '#D5DEEA' },
 cardName: {
  position: 'absolute',
  left: 6,
  right: 6,
  bottom: 8,
  fontSize: 12,
  lineHeight: 15,
  fontWeight: '600',
  letterSpacing: -0.1,
  color: C.text,
  textAlign: 'center',
},
cardLogo: {
  position: 'absolute',
  top: 8,
  left: 8,
  right: 8,
  bottom: 30,
  width: undefined,
  height: undefined,
},
  nav: {
    height: 76,
    flexDirection: 'row',
    backgroundColor: '#101925',
    borderTopWidth: 1,
    borderTopColor: '#2C394B',
  },
  navItem: { flex: 1, alignItems: 'center', paddingTop: 6 },
  navPill: { width: 68, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },
  navPillActive: { backgroundColor: '#2D3B2A' },
  navLabel: { marginTop: 2, fontSize: 11, lineHeight: 13, fontWeight: '500', color: C.muted },
  navUnderline: {
    position: 'absolute',
    bottom: 8,
    width: 24,
    height: 3,
    borderRadius: 2,
    backgroundColor: C.lime,
  },

  backdrop: { ...StyleSheet.absoluteFillObject, zIndex: 19 },
  menu: {
    position: 'absolute',
    right: 24,
    width: 210,
    backgroundColor: '#182230',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: 'rgba(61,75,96,0.7)',
    paddingVertical: 6,
    zIndex: 20,
    elevation: 20,
  },
  menuRow: {
    height: 40,
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  menuText: { fontSize: 13, fontWeight: '500', color: C.text },
  menuCode: { fontSize: 11, fontWeight: '600', color: C.muted },
});

// ─────────────────────────────────────────────────────────────────────────────
// RecCard — the ORIGINAL card, kept as-is only for the phone "Now Playing →
// Up Next" list so that page does not change. (Not used by the new home.)
// ─────────────────────────────────────────────────────────────────────────────
interface CardProps {
  channel: Channel;
  isActive: boolean;
  cardWidth: number;
  onPress: (channel: Channel) => void;
}

const RecCard: React.FC<CardProps> = React.memo(
  ({ channel, isActive, cardWidth, onPress }) => {
    const [isFocused, setIsFocused] = useState(false);
    const [isPressed, setIsPressed] = useState(false);
    const scaleAnim = useRef(new Animated.Value(1)).current;

    const handlePressIn = useCallback(() => {
      setIsPressed(true);
      Animated.spring(scaleAnim, { toValue: 0.93, useNativeDriver: true, speed: 30, bounciness: 4 }).start();
    }, [scaleAnim]);

    const handlePressOut = useCallback(() => {
      setIsPressed(false);
      Animated.spring(scaleAnim, { toValue: 1, useNativeDriver: true, speed: 20, bounciness: 6 }).start();
    }, [scaleAnim]);

    const handleFocus = useCallback(() => setIsFocused(true), []);
    const handleBlur = useCallback(() => setIsFocused(false), []);
    const handlePress = useCallback(() => onPress(channel), [onPress, channel]);

    const cardH = Math.round(cardWidth * 0.72);
    const hasLogo = !!channel.logo;

    return (
      <Animated.View style={{ transform: [{ scale: scaleAnim }] }}>
        <Pressable
          focusable
          style={[
            cardStyles.card,
            { width: cardWidth, height: cardH },
            isActive   && cardStyles.cardActive,
            isFocused  && !isActive && cardStyles.cardFocused,
            isFocused  && isActive  && cardStyles.cardFocusedActive,
            isPressed  && cardStyles.cardPressed,
          ]}
          onPress={handlePress}
          onPressIn={handlePressIn}
          onPressOut={handlePressOut}
          onFocus={handleFocus}
          onBlur={handleBlur}
          accessible
          accessibilityLabel={`Channel ${channel.number}: ${channel.name}`}
          accessibilityRole="button"
          accessibilityState={{ selected: isActive }}
        >
          {(isActive || isFocused) && (
            <View
              style={[
                cardStyles.glowRing,
                isActive  && cardStyles.glowRingActive,
                isFocused && !isActive && cardStyles.glowRingFocused,
              ]}
            />
          )}

          <View style={[cardStyles.logoBox, { height: cardH - 40 }]}>
            {hasLogo ? (
              <Image source={{ uri: channel.logo }} style={cardStyles.logo} resizeMode="contain" />
            ) : (
              <View style={cardStyles.logoFallback}>
                <Icon name="television-play" size={28} color={isActive ? '#60a5fa' : '#1e3a5f'} />
                <Text style={[cardStyles.logoInitials, isActive && cardStyles.logoInitialsActive]}>
                  {channel.name.slice(0, 3).toUpperCase()}
                </Text>
              </View>
            )}

            {channel.isHD && (
              <View style={[cardStyles.hdBadge, isActive && cardStyles.hdBadgeActive]}>
                <Text style={cardStyles.hdText}>HD</Text>
              </View>
            )}

            {channel.isFavorite && (
              <View style={cardStyles.starBadge}>
                <Icon name="star" size={10} color={isActive ? '#fbbf24' : '#78350f'} />
              </View>
            )}
          </View>

          <View style={[cardStyles.nameStrip, isActive && cardStyles.nameStripActive]}>
            <Text style={[cardStyles.channelName, isActive && cardStyles.channelNameActive]} numberOfLines={1}>
              {channel.name}
            </Text>
          </View>
        </Pressable>
      </Animated.View>
    );
  },
);

const cardStyles = StyleSheet.create({
  card: {
    borderRadius: 16,
    backgroundColor: 'rgba(10,15,30,0.85)',
    borderWidth: 1.5,
    borderColor: 'rgba(30,41,59,0.9)',
    overflow: 'hidden',
    position: 'relative',
  },
  cardActive: {
    borderColor: '#3b82f6',
    borderWidth: 2,
    backgroundColor: 'rgba(29,78,216,0.15)',
    shadowColor: '#3b82f6',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.55,
    shadowRadius: 12,
    elevation: 9,
  },
  cardFocused: {
    borderColor: '#818cf8',
    borderWidth: 2,
    backgroundColor: 'rgba(99,102,241,0.12)',
    shadowColor: '#818cf8',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.45,
    shadowRadius: 10,
    elevation: 8,
  },
  cardFocusedActive: {
    borderColor: '#60a5fa',
    borderWidth: 2.5,
    backgroundColor: 'rgba(29,78,216,0.25)',
    shadowColor: '#60a5fa',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.6,
    shadowRadius: 14,
    elevation: 11,
  },
  cardPressed: { borderColor: '#93c5fd', backgroundColor: 'rgba(59,130,246,0.22)' },
  glowRing: {
    ...StyleSheet.absoluteFillObject,
    borderRadius: 16,
    borderWidth: 2,
    borderColor: 'transparent',
  },
  glowRingActive:  { borderColor: 'rgba(59,130,246,0.35)' },
  glowRingFocused: { borderColor: 'rgba(129,140,248,0.30)', borderWidth: 2 },

  logoBox: {
    width: '100%',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(3,7,18,0.7)',
    position: 'relative',
  },
  logo: { width: '80%', height: '75%' },
  logoFallback: { alignItems: 'center', justifyContent: 'center', gap: 5 },
  logoInitials: { fontSize: 10, fontWeight: '800', color: '#1e3a5f', letterSpacing: 1 },
  logoInitialsActive: { color: '#60a5fa' },

  hdBadge: {
    position: 'absolute',
    top: 6,
    right: 7,
    backgroundColor: 'rgba(30,64,175,0.5)',
    borderRadius: 4,
    paddingHorizontal: 5,
    paddingVertical: 2,
    borderWidth: 1,
    borderColor: '#1e3a8a',
  },
  hdBadgeActive: { backgroundColor: '#1d4ed8', borderColor: '#3b82f6' },
  hdText: { color: '#93c5fd', fontSize: 8, fontWeight: '900', letterSpacing: 0.5 },

  starBadge: { position: 'absolute', bottom: 6, right: 7 },

  nameStrip: {
    height: 38,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 10,
    backgroundColor: 'rgba(5,10,25,0.95)',
    borderTopWidth: 1,
    borderTopColor: 'rgba(30,41,59,0.8)',
  },
  nameStripActive: {
    backgroundColor: 'rgba(15,30,70,0.95)',
    borderTopColor: 'rgba(59,130,246,0.4)',
  },
  channelName: { fontSize: 12, fontWeight: '700', color: '#94a3b8', letterSpacing: 0.1, textAlign: 'center' },
  channelNameActive: { color: '#e2e8f0' },
});

// ─────────────────────────────────────────────────────────────────────────────
// SectionHeader (unchanged — used by the Now Playing "Up Next" block)
// ─────────────────────────────────────────────────────────────────────────────
const SectionHeader: React.FC<{
  icon: string;
  iconColor: string;
  title: string;
  count?: number;
  badge?: string;
}> = ({ icon, iconColor, title, count, badge }) => (
  <View style={sectionHeaderStyles.row}>
    <View style={[sectionHeaderStyles.iconWrap, { borderColor: iconColor + '55' }]}>
      <Icon name={icon} size={13} color={iconColor} />
    </View>
    <Text style={sectionHeaderStyles.title}>{title}</Text>
    {count !== undefined && (
      <View style={sectionHeaderStyles.countBadge}>
        <Text style={sectionHeaderStyles.countText}>{count}</Text>
      </View>
    )}
    {badge && (
      <View style={[sectionHeaderStyles.textBadge, { borderColor: iconColor + '66' }]}>
        <Text style={[sectionHeaderStyles.textBadgeText, { color: iconColor }]}>{badge}</Text>
      </View>
    )}
    <View style={sectionHeaderStyles.line} />
  </View>
);

const sectionHeaderStyles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 14, paddingVertical: 10, gap: 8 },
  iconWrap: {
    width: 24,
    height: 24,
    borderRadius: 6,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(3,7,18,0.8)',
  },
  title: { fontSize: 11, fontWeight: '800', color: '#475569', letterSpacing: 1.1, textTransform: 'uppercase' },
  countBadge: {
    backgroundColor: 'rgba(30,41,59,0.9)',
    borderRadius: 8,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderWidth: 1,
    borderColor: '#1e293b',
  },
  countText: { fontSize: 10, color: '#64748b', fontWeight: '700' },
  textBadge: {
    borderRadius: 8,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderWidth: 1,
    backgroundColor: 'rgba(3,7,18,0.7)',
  },
  textBadgeText: { fontSize: 9, fontWeight: '800', letterSpacing: 0.8 },
  line: { flex: 1, height: 1, backgroundColor: '#0f172a' },
});

// ─────────────────────────────────────────────────────────────────────────────
// AdvancedUIScreen — main
// ─────────────────────────────────────────────────────────────────────────────
const AdvancedUIScreen: React.FC<Props> = ({ navigation }) => {
  const { filteredChannels, setCurrentChannel } = useChannelContext();
  const { isLandscape, width, height } = useOrientation();

  const STATUS_BAR_HEIGHT = isTV
    ? 0
    : Platform.select({
        android: StatusBar.currentHeight ?? 0,
        ios: 20,
        default: 0,
      }) || 0;

  // ── Filters (Country replaces Language) ───────────────────────────────────
  const [selectedCountry, setSelectedCountry] = useState('All');
  const [selectedGenre,   setSelectedGenre]   = useState('All');

  const countryChannels = useMemo(
    () =>
      selectedCountry === 'All'
        ? filteredChannels
        : filteredChannels.filter(ch => getCountry(ch) === selectedCountry),
    [filteredChannels, selectedCountry],
  );

  const genreCounts = useMemo(() => {
    const m: Record<string, number> = { All: countryChannels.length };
    for (const ch of countryChannels) {
      const g = getGenre(ch);
      if (g) m[g] = (m[g] ?? 0) + 1;
    }
    return m;
  }, [countryChannels]);

  const displayChannels = useMemo(
    () =>
      selectedGenre === 'All'
        ? countryChannels
        : countryChannels.filter(ch => getGenre(ch) === selectedGenre),
    [countryChannels, selectedGenre],
  );

  const tvM = useMemo(
    () => (isTV ? makeTv(Math.max(width, height) / 1920) : null),
    [width, height],
  );

  const goSports = useCallback(() => {
    navigation.navigate(SPORTS_ROUTE as any);
  }, [navigation]);

  // ══════════════════════════════════════════════════════════════════════════
  // ▼▼▼  EVERYTHING BELOW (until the grid/home blocks) IS THE ORIGINAL
  //      PLAYER / NOW PLAYING / FULLSCREEN LOGIC — UNCHANGED  ▼▼▼
  // ══════════════════════════════════════════════════════════════════════════

  // ── Playing state ─────────────────────────────────────────────────────────
  const [playingChannel, setPlayingChannel] = useState<Channel | null>(null);
  const [isNowPlayingPage, setIsNowPlayingPage] = useState(false);
  const [manualFullscreen, setManualFullscreen] = useState(false);

  const [chromeSettled, setChromeSettled] = useState(true);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const armSettleDelay = useCallback((ms: number) => {
    setChromeSettled(false);
    if (settleTimer.current) clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(() => setChromeSettled(true), ms);
  }, []);

  useEffect(() => () => {
    if (settleTimer.current) clearTimeout(settleTimer.current);
  }, []);

  const [isPaused, setIsPaused] = useState(false);
  const togglePause = useCallback(() => setIsPaused(p => !p), []);

  const exitBtnRef = useRef<any>(null);
  const playPauseRef = useRef<any>(null);
  const [exitBtnTag, setExitBtnTag] = useState<number | null>(null);

  const fullscreenActive = !isTV && !!playingChannel && (manualFullscreen || isLandscape);

  const enterFullscreen = useCallback(() => {
    setChromeSettled(false);
    lockToLandscape();
    setManualFullscreen(true);
  }, []);

  const exitFullscreen = useCallback(() => {
    armSettleDelay(250);
    setManualFullscreen(false);
    exitImmersive();
    lockToPortrait();
  }, [armSettleDelay]);

  useEffect(() => { setIsPaused(false); }, [playingChannel?.id]);

  useEffect(() => {
    if (fullscreenActive) {
      enterImmersive();
    } else {
      exitImmersive();
    }
  }, [fullscreenActive]);

  useEffect(() => () => exitImmersive(), []);

  useEffect(() => {
    if (fullscreenActive && isLandscape) {
      const t = setTimeout(() => setChromeSettled(true), 80);
      return () => clearTimeout(t);
    }
    if (!fullscreenActive) {
      setChromeSettled(true);
    }
  }, [fullscreenActive, isLandscape]);

  useEffect(() => {
    if (exitBtnRef.current) {
      setExitBtnTag(findNodeHandle(exitBtnRef.current));
    }
  }, [fullscreenActive, isTV]);

  // ── Channel selection (stable reference — passed straight to cards) ───────
  const handleChannelSelect = useCallback((channel: Channel) => {
    setCurrentChannel(channel);
    setPlayingChannel(channel);
    if (!isTV) setIsNowPlayingPage(true);
  }, [setCurrentChannel]);

  const handleBack = useCallback(() => {
    if (fullscreenActive) {
      exitFullscreen();
      return;
    }
    if (isTV && playingChannel) {
      setPlayingChannel(null);
      return;
    }
    setIsNowPlayingPage(false);
  }, [fullscreenActive, exitFullscreen, playingChannel]);

  useEffect(() => {
    const tvPlaying = isTV && !!playingChannel;
    if (!isNowPlayingPage && !fullscreenActive && !tvPlaying) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      handleBack();
      return true;
    });
    return () => sub.remove();
  }, [isNowPlayingPage, fullscreenActive, playingChannel, handleBack]);

  const [showControls, setShowControls] = useState(true);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const resetControlsHideTimer = useCallback(() => {
    setShowControls(true);
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => setShowControls(false), 4500);
  }, []);

  useEffect(() => {
    if ((fullscreenActive || isTV) && playingChannel) resetControlsHideTimer();
    return () => { if (hideTimer.current) clearTimeout(hideTimer.current); };
  }, [fullscreenActive, isTV, playingChannel, resetControlsHideTimer]);

  useSafeTVEvents(resetControlsHideTimer);

  // ── Dimensions (Now Playing page) ─────────────────────────────────────────
  const GRID_PADDING = 12;
  const CARD_GAP     = 10;

  const recCols       = NOW_PLAYING_REC_COLS;
  const recCardWidth  = Math.floor(
    (width - GRID_PADDING * 2 - CARD_GAP * (recCols - 1)) / recCols,
  );

  const videoNowPlayingH = Math.min(
    Math.round(width / VIDEO_ASPECT_RATIO),
    Math.round(height * 0.5),
  );

  const baseKey = playingChannel
    ? `${playingChannel.id}-${playingChannel.streamUrl}`
    : 'none';

  const recommendedChannels = useMemo(() => {
    if (!playingChannel) return displayChannels.slice(0, 6);
    return displayChannels
      .filter(ch => ch.id !== playingChannel.id)
      .slice(0, 6);
  }, [displayChannels, playingChannel]);

  const renderRecCard = useCallback(
    ({ item }: { item: Channel }) => (
      <View style={{ marginBottom: CARD_GAP }}>
        <RecCard
          channel={item}
          isActive={playingChannel?.id === item.id}
          cardWidth={recCardWidth}
          onPress={handleChannelSelect}
        />
      </View>
    ),
    [recCardWidth, playingChannel, handleChannelSelect],
  );

  const getRecItemLayout = useCallback(
    (_: any, index: number) => {
      const rowH = Math.round(recCardWidth * 0.72) + CARD_GAP;
      const row  = Math.floor(index / recCols);
      return { length: rowH, offset: rowH * row, index };
    },
    [recCardWidth, recCols],
  );

  const isPortraitPhone = !isTV && !isLandscape;

  const showPlayer = !!playingChannel && (isTV || isNowPlayingPage || fullscreenActive);

  const playerContainerStyle = useMemo(() => {
    if (isTV || fullscreenActive) {
      return StyleSheet.absoluteFillObject as any;
    }
    return {
      width: '100%',
      height: videoNowPlayingH,
      backgroundColor: '#000',
      position: 'relative' as const,
      marginTop: STATUS_BAR_HEIGHT,
    };
  }, [isTV, fullscreenActive, videoNowPlayingH, STATUS_BAR_HEIGHT]);

  const showCenterPlayPause =
    isNowPlayingPage || fullscreenActive || isTV
      ? (fullscreenActive || isTV ? showControls : true)
      : false;

  // ════════════════════════════════════════════════════════════════════════
  // Single render tree
  // ════════════════════════════════════════════════════════════════════════
  return (
    <View style={styles.root}>
      <StatusBar
        barStyle="light-content"
        backgroundColor="transparent"
        translucent
        hidden={fullscreenActive}
      />

      {/* ── THE single persistent player (UNCHANGED) ─────────────────────── */}
      {showPlayer && (
        <View
          style={playerContainerStyle}
          pointerEvents="box-none"
          renderToHardwareTextureAndroid
        >
          <VideoPlayer
            key={baseKey}
            channel={playingChannel as Channel}
            fullscreen={fullscreenActive}
            paused={isPaused}
            onFullscreenDismiss={exitFullscreen}
          />

          {(fullscreenActive || isTV) && (
            <Pressable
              style={[StyleSheet.absoluteFill, { zIndex: showControls ? 1 : 10 }]}
              onPress={resetControlsHideTimer}
            />
          )}

          {showCenterPlayPause && (
            <Pressable
              ref={playPauseRef}
              style={npStyles.centerPlayBtn}
              onPress={togglePause}
              hasTVPreferredFocus={isTV}
              nextFocusUp={exitBtnTag ?? undefined}
              accessibilityLabel={isPaused ? 'Play' : 'Pause'}
              accessibilityRole="button"
              hitSlop={10}
            >
              <Icon name={isPaused ? 'play' : 'pause'} size={32} color="#fff" />
            </Pressable>
          )}

          {isNowPlayingPage && !fullscreenActive && !isTV && (
            <Pressable
              style={npStyles.fsToggleBtn}
              onPress={enterFullscreen}
              hitSlop={10}
              accessibilityLabel="Enter fullscreen"
              accessibilityRole="button"
            >
              <Icon name="fullscreen" size={20} color="#fff" />
            </Pressable>
          )}

          {fullscreenActive && (
            <TouchableOpacity
              ref={exitBtnRef}
              style={[fsStyles.exitBtn, !chromeSettled && { opacity: 0 }]}
              onPress={exitFullscreen}
              accessibilityLabel="Exit fullscreen"
              accessibilityRole="button"
              hitSlop={8}
            >
              <Icon name="fullscreen-exit" size={22} color="#fff" />
            </TouchableOpacity>
          )}

          {fullscreenActive && chromeSettled && showControls && (
            <View style={fsStyles.topPill}>
              <Text style={fsStyles.pillChName} numberOfLines={1}>
                {playingChannel?.name}
              </Text>
              {playingChannel?.isHD && (
                <View style={fsStyles.hdBadge}>
                  <Text style={fsStyles.hdText}>HD</Text>
                </View>
              )}
            </View>
          )}

          {isTV && showControls && (
            <View style={styles.lsOverlay}>
              <View style={[styles.lsTopBar, { paddingTop: STATUS_BAR_HEIGHT + 4 }]}>
                <View style={styles.lsTopLeft}>
                  <View style={styles.logoIcon}>
                    <Icon name="grid" size={22} color="#fff" />
                  </View>
                  <View>
                    <Text style={styles.lsAppName}>{APP_CONFIG.APP_NAME}</Text>
                    <Text style={styles.lsMode}>Advanced Mode</Text>
                  </View>
                </View>
                <View style={styles.lsTopRight}>
                  {playingChannel && (
                    <View style={styles.lsChannelBadge}>
                      <Text style={styles.lsChName} numberOfLines={1}>{playingChannel.name}</Text>
                    </View>
                  )}
                  <Pressable
                    style={styles.lsIconBtn}
                    onPress={() => setPlayingChannel(null)}
                    accessibilityLabel="Back to channel grid"
                    accessibilityRole="button"
                  >
                    <Icon name="view-grid-outline" size={22} color="#94a3b8" />
                  </Pressable>
                  <Pressable
                    style={styles.lsIconBtn}
                    onPress={() => navigation.navigate('Selection')}
                  >
                    <Icon name="cog-outline" size={22} color="#94a3b8" />
                  </Pressable>
                </View>
              </View>
            </View>
          )}

          {!chromeSettled && (fullscreenActive) && (
            <View style={fsStyles.settleCover} pointerEvents="none" />
          )}
        </View>
      )}

      {/* ── NEW: TV home (Figma) ─────────────────────────────────────────── */}
      {isTV && !playingChannel && tvM && (
        <TVHome
          m={tvM}
          channels={displayChannels}
          selectedCountry={selectedCountry}
          selectedGenre={selectedGenre}
          genreCounts={genreCounts}
          onCountry={setSelectedCountry}
          onGenre={setSelectedGenre}
          onSelect={handleChannelSelect}
          onSports={goSports}
        />
      )}

      {/* ── Portrait phone: Now Playing info + Up Next (UNCHANGED) ───────── */}
      {isPortraitPhone && isNowPlayingPage && playingChannel && !fullscreenActive && (
        <>
          <View style={npStyles.infoStrip}>
            <View style={npStyles.infoLeft}>
              <Text style={npStyles.infoName}>{playingChannel.name}</Text>
              {playingChannel.language ? (
                <Text style={npStyles.infoMeta}>{playingChannel.language}</Text>
              ) : null}
            </View>
            {playingChannel.isFavorite && (
              <View style={npStyles.favBadge}>
                <Icon name="star" size={11} color="#fbbf24" />
                <Text style={npStyles.favText}>Favourite</Text>
              </View>
            )}
          </View>

          <ScrollView style={npStyles.scrollArea} showsVerticalScrollIndicator={false}>
            <SectionHeader
              icon="television-play"
              iconColor="#22c55e"
              title="Up Next"
              count={recommendedChannels.length}
            />
            <FlatList
              data={recommendedChannels}
              renderItem={renderRecCard}
              keyExtractor={keyExtractor}
              numColumns={recCols}
              columnWrapperStyle={{ gap: CARD_GAP }}
              contentContainerStyle={{ paddingHorizontal: GRID_PADDING, paddingBottom: 28 }}
              scrollEnabled={false}
              getItemLayout={getRecItemLayout}
              ListEmptyComponent={
                <View style={styles.emptyState}>
                  <Icon name="television-off" size={36} color="#1e293b" />
                  <Text style={styles.emptyTitle}>No recommendations</Text>
                </View>
              }
            />
          </ScrollView>
        </>
      )}

      {/* ── NEW: Phone home (Figma) ──────────────────────────────────────── */}
      {isPortraitPhone && !isNowPlayingPage && (
        <PhoneHome
          statusH={STATUS_BAR_HEIGHT}
          width={width}
          channels={displayChannels}
          playingId={playingChannel?.id}
          selectedCountry={selectedCountry}
          selectedGenre={selectedGenre}
          onCountry={setSelectedCountry}
          onGenre={setSelectedGenre}
          onSelect={handleChannelSelect}
          onSports={goSports}
        />
      )}
    </View>
  );
};

// ─── Now Playing styles (UNCHANGED) ───────────────────────────────────────────
const npStyles = StyleSheet.create({
  centerPlayBtn: {
    position: 'absolute',
    top: '50%',
    left: '50%',
    marginLeft: -28,
    marginTop: -28,
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: 'rgba(0,0,0,0.55)',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.15)',
    zIndex: 25,
    elevation: 25,
  },

  fsToggleBtn: {
    position: 'absolute',
    top: 10,
    right: 10,
    backgroundColor: 'rgba(0,0,0,0.55)',
    padding: 7,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.15)',
    zIndex: 10,
  },

  infoStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 10,
    backgroundColor: 'rgba(5,10,25,0.98)',
    borderBottomWidth: 1,
    borderBottomColor: '#0f172a',
  },
  infoLeft: { flex: 1 },
  infoName: { fontSize: 17, fontWeight: '800', color: '#f1f5f9' },
  infoMeta: { fontSize: 11, color: '#64748b', marginTop: 3, fontWeight: '500' },
  favBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: 'rgba(146,64,14,0.2)',
    borderRadius: 8,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderWidth: 1,
    borderColor: 'rgba(251,191,36,0.3)',
  },
  favText: { fontSize: 10, fontWeight: '700', color: '#fbbf24' },

  scrollArea: { flex: 1 },
});

// ─── Root / TV overlay styles (UNCHANGED, trimmed of old home-header styles) ──
const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#030712' },

  logoIcon: {
    backgroundColor: '#1d4ed8',
    padding: 8,
    borderRadius: 10,
    shadowColor: '#3b82f6',
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 0.6,
    shadowRadius: 8,
    elevation: 6,
  },

  // TV overlay
  lsOverlay: { ...StyleSheet.absoluteFillObject, zIndex: 5, justifyContent: 'flex-start' },
  lsTopBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    paddingHorizontal: 20,
    paddingBottom: 10,
    backgroundColor: 'rgba(3,7,18,0.88)',
    borderBottomWidth: 1,
    borderBottomColor: '#0f172a',
  },
  lsTopLeft:  { flexDirection: 'row', alignItems: 'center', gap: 10 },
  lsTopRight: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  lsAppName:  { fontSize: 18, fontWeight: '900', color: '#f1f5f9' },
  lsMode:     { fontSize: 9, color: '#334155', fontWeight: '500', textTransform: 'uppercase', letterSpacing: 0.8 },
  lsChannelBadge: { alignItems: 'flex-end' },
  lsChName:   { fontSize: 13, fontWeight: '700', color: '#e2e8f0', maxWidth: 160 },
  lsIconBtn: {
    backgroundColor: 'rgba(30,41,59,0.8)',
    padding: 12,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#334155',
  },

  // Empty state (used by new home lists + Up Next)
  emptyState: { alignItems: 'center', paddingVertical: 48, gap: 10 },
  emptyTitle:    { fontSize: 15, color: '#64748b', fontWeight: '700' },
  emptySubtitle: { fontSize: 12, color: '#475569', textAlign: 'center', paddingHorizontal: 20 },
});

// ─── Fullscreen chrome styles (UNCHANGED) ─────────────────────────────────────
const fsStyles = StyleSheet.create({
  exitBtn: {
    position: 'absolute',
    top: 14,
    right: 14,
    backgroundColor: 'rgba(0,0,0,0.65)',
    padding: 9,
    borderRadius: 9,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.12)',
    zIndex: 30,
    elevation: 30,
  },

  topPill: {
    position: 'absolute',
    top: 14,
    left: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    backgroundColor: 'rgba(3,7,18,0.78)',
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: 'rgba(59,130,246,0.3)',
    zIndex: 20,
    maxWidth: '55%',
  },
  pillChName: { fontSize: 13, fontWeight: '700', color: '#e2e8f0', flexShrink: 1 },
  hdBadge: {
    backgroundColor: '#1d4ed8',
    borderRadius: 3,
    paddingHorizontal: 5,
    paddingVertical: 2,
    borderWidth: 1,
    borderColor: '#3b82f6',
  },
  hdText: { color: '#93c5fd', fontSize: 7, fontWeight: '900', letterSpacing: 0.5 },

  settleCover: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: '#000',
    zIndex: 15,
  },
});

export default AdvancedUIScreen;