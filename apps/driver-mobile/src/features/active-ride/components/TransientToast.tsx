import { useEffect, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { Feather } from '@expo/vector-icons'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import Animated, { Easing, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated'
import { colors, radii, shadows, spacing, typography, fonts, Text } from '@ocar/mobile-shared'

export type TransientToastProps = {
  /** Bumps on every new toast -- re-triggers the show/auto-dismiss cycle even while a previous one is still fading out. 0 = never shown. */
  alertKey: number
  message: string
  icon: React.ComponentProps<typeof Feather>['name']
  /** warning = a caution (speeding); success = something recovered. error stays reserved for failures. */
  tone: 'warning' | 'success'
}

const VISIBLE_MS = 3_500
const ANIM_MS = 220

// Auto-dismissing pill at the top of the ride screen: above the persistent RideSheet chrome, below SOSButton/CancelSheet.
export function TransientToast({ alertKey, message, icon, tone }: TransientToastProps) {
  const insets = useSafeAreaInsets()
  const [visible, setVisible] = useState(false)
  const progress = useSharedValue(0)

  useEffect(() => {
    if (alertKey === 0) return
    setVisible(true)
    progress.set(withTiming(1, { duration: ANIM_MS, easing: Easing.out(Easing.cubic) }))
    let unmountTimer: ReturnType<typeof setTimeout> | null = null
    const hide = setTimeout(() => {
      progress.set(withTiming(0, { duration: ANIM_MS, easing: Easing.in(Easing.cubic) }))
      // Tracked, so a screen that unmounts inside this window does not set state afterwards.
      unmountTimer = setTimeout(() => setVisible(false), ANIM_MS)
    }, VISIBLE_MS)
    return () => {
      clearTimeout(hide)
      if (unmountTimer) clearTimeout(unmountTimer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-fires purely off alertKey bumping
  }, [alertKey])

  const animatedStyle = useAnimatedStyle(() => ({
    opacity: progress.get(),
    transform: [{ translateY: (1 - progress.get()) * -16 }],
  }))

  if (!visible) return null
  const accent = tone === 'success' ? colors.success : colors.warning
  return (
    <Animated.View pointerEvents="none" style={[styles.wrap, { top: insets.top + spacing.md }, animatedStyle]}>
      <View style={[styles.pill, { backgroundColor: tone === 'success' ? colors.successLight : colors.warningLight, borderColor: accent }]}>
        <Feather name={icon} size={15} color={accent} />
        <Text style={styles.text}>{message}</Text>
      </View>
    </Animated.View>
  )
}

const styles = StyleSheet.create({
  wrap: { position: 'absolute', left: 0, right: 0, alignItems: 'center', zIndex: 9 },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
    borderWidth: 1,
    borderRadius: radii.full,
    paddingVertical: spacing.xs + 2,
    paddingHorizontal: spacing.md,
    ...shadows.buttonPrimary,
  },
  text: { ...typography.label, color: colors.ink900, fontFamily: fonts.bold },
})
