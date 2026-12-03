import { useEffect, useRef, useState } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
import { Feather } from '@expo/vector-icons'
import Animated, { Easing, FadeIn, FadeInDown, useAnimatedStyle, useReducedMotion, useSharedValue, withSequence, withTiming } from 'react-native-reanimated'
import { colors, fonts, radii, spacing, typography, Text } from '@ocar/mobile-shared'
import { serverNow } from '@/services/api'
import { formatWait, type DockView } from '../stopDock'
import { SlideToConfirm } from './SlideToConfirm'

export type StopDockProps = {
  view: DockView
  /** Already formatted (formatDistance); empty when unknown. */
  distanceText: string
  /** Server-time ISO of the arrival, for the running wait clock. */
  waitSince: string | null
  /** Stops reached plus pending. When it changes after mount (the rider added or removed one) the chip gives one soft pulse. */
  total: number
  /** Resolves false when the save failed, so the slide springs back instead of sticking on "Continuing". */
  onSlideConfirm: () => Promise<boolean>
  /** The Retry or Exit button, whichever `view.action` says. */
  onAction: () => void
}

const EASE = Easing.out(Easing.cubic)

// The stop row of the guided-navigation screen. It is laid out BELOW the native map and ABOVE the control strip (the map is simply shorter),
// never drawn over the map or over Google's own turn banner, trip bar and report button. See the design note in docs/superpowers/specs.
export function StopDock({ view, distanceText, waitSince, total, onSlideConfirm, onAction }: StopDockProps) {
  const reduceMotion = useReducedMotion()
  const [, tick] = useState(0)
  const pulse = useSharedValue(1)
  const lastTotal = useRef(total)

  useEffect(() => {
    if (!view.showWait || !waitSince) return
    const t = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [view.showWait, waitSince])

  useEffect(() => {
    if (lastTotal.current === total) return
    lastTotal.current = total
    if (reduceMotion) return
    pulse.set(withSequence(withTiming(1.18, { duration: 150, easing: EASE }), withTiming(1, { duration: 200, easing: EASE })))
  }, [total, reduceMotion, pulse])

  const chipStyle = useAnimatedStyle(() => ({ transform: [{ scale: pulse.get() }] }))

  if (!view.visible) return null

  const waitSeconds = waitSince ? (serverNow() - new Date(waitSince).getTime()) / 1000 : 0
  const chipBg = view.chip.kind === 'tick' ? colors.moneyInk : view.chip.kind === 'alert' ? colors.error : colors.primaryDark
  const enter = reduceMotion ? FadeIn.duration(120) : FadeInDown.duration(320).easing(EASE)

  return (
    <Animated.View entering={reduceMotion ? FadeIn.duration(120) : FadeIn.duration(220)} style={styles.dock}>
      <View
        style={[styles.row, view.tone === 'error' && styles.rowError]}
        accessible
        accessibilityRole="summary"
        accessibilityLiveRegion="polite"
        accessibilityLabel={`${view.title}. ${view.subtitle}`}
      >
        <Animated.View style={[styles.chip, { backgroundColor: chipBg }, chipStyle]}>
          {view.chip.kind === 'count' ? (
            <Text style={styles.chipNumber}>{view.chip.n}</Text>
          ) : (
            <Feather name={view.chip.kind === 'tick' ? 'check' : 'alert-circle'} size={18} color={colors.inkInverse} />
          )}
        </Animated.View>
        <View style={styles.texts}>
          <Text style={styles.title} numberOfLines={1}>{view.title}</Text>
          {view.subtitle ? <Text style={styles.subtitle} numberOfLines={1}>{view.subtitle}</Text> : null}
        </View>
        {view.showDistance && distanceText ? <Text style={styles.distance}>{distanceText}</Text> : null}
        {view.showWait ? (
          <View style={styles.waitPill} accessibilityLabel={`Waiting ${formatWait(waitSeconds)}`}>
            <Feather name="clock" size={14} color={colors.ink900} />
            <Text style={styles.waitText}>{formatWait(waitSeconds)}</Text>
          </View>
        ) : null}
        {view.action ? (
          <Pressable
            onPress={onAction}
            style={styles.action}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={view.action === 'retry' ? 'Retry saving this stop' : 'Exit navigation'}
          >
            <Text style={styles.actionText}>{view.action === 'retry' ? 'Retry' : 'Exit'}</Text>
          </Pressable>
        ) : null}
      </View>
      {view.slide ? (
        // A slide, not a tap: arriving starts the metered wait and continuing ends it, so a touch from a mounted phone must not do either.
        <Animated.View entering={enter} style={styles.slideBox}>
          <SlideToConfirm label={view.slide.label} doneLabel={view.slide.doneLabel} onConfirm={onSlideConfirm} />
        </Animated.View>
      ) : null}
    </Animated.View>
  )
}

const styles = StyleSheet.create({
  dock: { backgroundColor: colors.surface, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm + 2, minHeight: 60, paddingVertical: spacing.sm, paddingHorizontal: spacing.md },
  rowError: { backgroundColor: colors.errorLight },
  chip: { width: 36, height: 36, borderRadius: radii.full, alignItems: 'center', justifyContent: 'center' },
  chipNumber: { ...typography.label, color: colors.inkInverse, fontFamily: fonts.bold },
  texts: { flex: 1, minWidth: 0 },
  title: { ...typography.body, fontSize: 15, lineHeight: 20, color: colors.ink900, fontFamily: fonts.bold },
  subtitle: { ...typography.caption, color: colors.ink600 },
  distance: { ...typography.body, fontSize: 15, color: colors.ink900, fontFamily: fonts.bold, fontVariant: ['tabular-nums'] },
  waitPill: {
    flexDirection: 'row', alignItems: 'center', gap: spacing.xs + 2, backgroundColor: colors.warningLight, borderRadius: radii.full,
    paddingVertical: spacing.xs + 2, paddingHorizontal: spacing.md - 4,
  },
  waitText: { ...typography.label, color: colors.ink900, fontFamily: fonts.bold, fontVariant: ['tabular-nums'] },
  action: { minHeight: 36, justifyContent: 'center', paddingHorizontal: spacing.md, borderRadius: radii.full, backgroundColor: colors.ink900 },
  actionText: { ...typography.label, color: colors.inkInverse, fontFamily: fonts.bold },
  slideBox: { paddingHorizontal: spacing.md, paddingBottom: spacing.sm },
})
