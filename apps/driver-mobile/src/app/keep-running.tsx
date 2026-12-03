import { Linking, Pressable, ScrollView, StyleSheet, View } from 'react-native'
import Animated, { FadeInDown } from 'react-native-reanimated'
import { useLocalSearchParams, useRouter } from 'expo-router'
import * as Device from 'expo-device'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { Feather } from '@expo/vector-icons'
import { Button, colors, fonts, h, radii, shadow, spacing, typography, Text } from '@ocar/mobile-shared'
import { GlassChip, ModeHero } from '@/features/go-online/components/ModeHero'
import { keepRunningGuide } from '@/features/keep-running/steps'

// Opened from Profile, and by itself the first time a driver goes online and after an app or Android update (features/keep-running/prompt.ts).
// Some phones stop Ocar in the background to save battery, which freezes the driver's location on the live map and can make them miss ride
// requests. Nothing here is automatic: Android does not let an app change these settings, so it shows the steps for this phone and opens
// the right system screens. The two buttons stay pinned under the steps so they are always in reach, however long the list is.
export default function KeepRunningScreen() {
  const router = useRouter()
  const insets = useSafeAreaInsets()
  const guide = keepRunningGuide(Device.brand)
  // Set when the app saw the battery switch go from on to off (useKeepRunningPrompt): say why the guide came up.
  const { reason } = useLocalSearchParams<{ reason?: string }>()

  const goBack = () => (router.canGoBack() ? router.back() : router.replace('/(tabs)/profile'))
  const openBattery = () => { Linking.sendIntent('android.settings.IGNORE_BATTERY_OPTIMIZATION_SETTINGS').catch(() => { void Linking.openSettings() }) }

  return (
    <View style={[styles.root, { paddingTop: insets.top }]}>
      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        <View style={styles.header}>
          <Pressable onPress={goBack} style={styles.backBtn} accessibilityRole="button" accessibilityLabel="Back" hitSlop={4}>
            <Feather name="arrow-left" size={20} color={colors.ink900} />
          </Pressable>
          <Text style={styles.title} accessibilityRole="header">Keep Ocar running</Text>
          <Text style={styles.subtitle}>
            {reason === 'battery'
              ? 'The battery setting for Ocar was switched off, so your phone may put Ocar to sleep. Turn it back on.'
              : 'Phones can put Ocar to sleep. Ride requests then miss you.'}
          </Text>
        </View>

        <Animated.View entering={FadeInDown.duration(340)} style={styles.heroWrap}>
          <ModeHero kind="return" height={212}>
            <View style={styles.heroTop}>
              <GlassChip icon="smartphone" label={guide.title} />
            </View>
            <View style={styles.heroBottom}>
              <Text style={styles.heroTitle}>Stay online, screen off</Text>
              <Text style={styles.heroBody}>A few phone switches. Set them once.</Text>
            </View>
          </ModeHero>
        </Animated.View>

        <Animated.View entering={FadeInDown.duration(340).delay(80)} style={styles.steps}>
          {guide.steps.map((label, i) => (
            <View key={label} style={[styles.step, i > 0 ? styles.stepRuled : null]}>
              <Text style={styles.stepNumber} accessibilityElementsHidden importantForAccessibility="no">{i + 1}</Text>
              <Text style={styles.stepText} accessibilityLabel={`Step ${i + 1}. ${label}`}>{label}</Text>
            </View>
          ))}
        </Animated.View>

        <View style={styles.note}>
          <Feather name="info" size={16} color={colors.ink600} style={styles.noteIcon} />
          <Text style={styles.noteText}>Menu names change between phone versions. If you cannot find one, search Ocar in your phone settings.</Text>
        </View>
      </ScrollView>

      <View style={[styles.footer, { paddingBottom: Math.max(insets.bottom, spacing.md) }]}>
        <Button label="Open battery settings" onPress={openBattery} />
        <Button label="Open Ocar app settings" variant="secondary" onPress={() => { void Linking.openSettings() }} />
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },
  content: { paddingBottom: spacing.lg },
  header: { paddingHorizontal: spacing.lg, paddingBottom: spacing.lg, gap: spacing.xs },
  // Same round white control as the go-online screens and Home's wallet and bell pills.
  backBtn: { width: 40, height: 40, borderRadius: 20, backgroundColor: colors.surface, borderWidth: 1, borderColor: h.line08, alignItems: 'center', justifyContent: 'center', marginBottom: spacing.sm, alignSelf: 'flex-start' },
  title: { ...typography.display, color: colors.ink900 },
  subtitle: { ...typography.body, color: colors.ink600 },
  heroWrap: { marginHorizontal: spacing.lg },
  heroTop: { position: 'absolute', top: spacing.md + 2, left: spacing.md + 2 },
  heroBottom: { position: 'absolute', left: spacing.md + 2, right: spacing.md + 2, bottom: spacing.md + 2, gap: 2 },
  heroTitle: { fontFamily: fonts.bold, fontSize: 24, lineHeight: 30, letterSpacing: -0.4, color: colors.inkInverse },
  heroBody: { ...typography.label, fontSize: 14, lineHeight: 20, color: 'rgba(255,255,255,0.88)' },
  // The hero is the only full-bleed element; the steps sit in one quiet white card with the page's own margins.
  steps: { marginHorizontal: spacing.lg, marginTop: spacing.lg, backgroundColor: colors.surface, borderRadius: radii['2xl'], borderWidth: 1, borderColor: colors.border, boxShadow: shadow.sm },
  step: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.sm + 4, paddingHorizontal: spacing.md + 4, paddingVertical: spacing.md },
  stepRuled: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  stepNumber: { width: 20, fontFamily: fonts.bold, fontSize: 20, lineHeight: 26, color: colors.primary, fontVariant: ['tabular-nums'] },
  stepText: { flex: 1, minWidth: 0, fontFamily: fonts.medium, fontSize: 16, lineHeight: 24, color: colors.ink900 },
  note: { flexDirection: 'row', gap: spacing.sm, marginHorizontal: spacing.lg + 4, marginTop: spacing.md },
  noteIcon: { marginTop: 3 },
  noteText: { flex: 1, minWidth: 0, fontFamily: fonts.regular, fontSize: 14, lineHeight: 21, color: colors.ink600 },
  footer: { gap: spacing.sm + 2, paddingHorizontal: spacing.lg, paddingTop: spacing.md, backgroundColor: colors.bg, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
})
