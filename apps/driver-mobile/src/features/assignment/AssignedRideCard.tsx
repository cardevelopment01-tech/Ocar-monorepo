import { useEffect, useState } from 'react'
import { Modal, Pressable, StyleSheet, View } from 'react-native'
import { useRouter } from 'expo-router'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import * as Location from 'expo-location'
import { Feather } from '@expo/vector-icons'
import { Button, colors, fonts, radii, spacing, Text } from '@ocar/mobile-shared'
import { haversineMetres } from '@/features/active-ride/geo'
import { useRideAlertSound } from '@/features/ride-requests/useRideAlertSound'
import { whenLabel } from '@/features/reservations/format'
import { useAssignmentStore } from './useAssignmentStore'
import type { AssignedRide } from './assignment'

/** A ride Ocar gave this driver. It rings until the driver answers, so it cannot be missed or mistaken for an ordinary notification. */
export function AssignedRideCard() {
  const ride = useAssignmentStore((s) => s.ride)
  useRideAlertSound(ride != null)
  if (!ride) return null
  return <Card key={ride.rideId} ride={ride} />
}

function Card({ ride }: { ride: AssignedRide }) {
  const router = useRouter()
  const insets = useSafeAreaInsets()
  const answer = useAssignmentStore((s) => s.answer)
  const km = useStraightLineKm(ride.pickupLat, ride.pickupLng)
  const booked = ride.assignedBy === 'reservation'
  const later = ride.scheduledFor != null && new Date(ride.scheduledFor).getTime() > Date.now()
  const when = later ? whenLabel(new Date(ride.scheduledFor!), new Date()) : 'Now'

  function open(cancel: boolean) {
    answer(ride.rideId)
    router.navigate(`/active-ride/${ride.rideId}${cancel ? '?cancel=1' : ''}`)
  }

  return (
    // Back does nothing: the card is answered with one of its two buttons.
    <Modal visible transparent animationType="slide" statusBarTranslucent navigationBarTranslucent onRequestClose={() => {}}>
      <View style={styles.scrim}>
        <View style={[styles.sheet, { paddingBottom: insets.bottom + spacing.md }]} accessibilityViewIsModal>
          <View style={styles.header}>
            <View style={styles.badge}><Feather name={booked ? 'calendar' : 'user-check'} size={22} color={colors.primaryDark} /></View>
            <View style={styles.headerText}>
              <Text style={styles.kicker}>{booked ? 'Your reserved booking' : 'Assigned by Ocar'}</Text>
              <Text style={styles.title} accessibilityRole="header">{booked ? 'Your booking is starting' : 'Ocar assigned you a ride'}</Text>
            </View>
          </View>

          <View style={styles.tiles}>
            <View style={styles.tile}>
              <Text style={styles.tileLabel}>Pickup</Text>
              <Text style={[styles.tileValue, later && styles.tileValueSmall]}>{when}</Text>
              {km ? <Text style={styles.tileNote}>{km} km away in a straight line</Text> : null}
            </View>
            {ride.fare != null ? (
              <View style={styles.tile}>
                <Text style={styles.tileLabel}>{ride.payLabel ? `Fare, ${ride.payLabel.toLowerCase()}` : 'Fare'}</Text>
                <Text style={styles.tileValue}>₹{Math.round(ride.fare).toLocaleString('en-IN')}</Text>
                <Text style={styles.tileNote}>Estimated</Text>
              </View>
            ) : null}
          </View>

          <View style={styles.route}>
            <View style={styles.stop}><View style={styles.dotPickup} /><Text style={styles.place} numberOfLines={2}>{ride.pickup}</Text></View>
            {ride.drop ? <View style={styles.stop}><View style={styles.dotDrop} /><Text style={styles.place} numberOfLines={2}>{ride.drop}</Text></View> : null}
          </View>

          <Text style={styles.note}>This card rings until you answer.</Text>
          <Button label="Got it, go to pickup" onPress={() => open(false)} />
          <Pressable onPress={() => open(true)} style={styles.cannot} accessibilityRole="button">
            <Text style={styles.cannotText}>I can&apos;t take this ride</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  )
}

/** Distance from the phone's last known position, or null when there is none. */
function useStraightLineKm(lat: number, lng: number): string | null {
  const [km, setKm] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    Location.getLastKnownPositionAsync({ maxAge: 5 * 60_000 })
      .then((p) => {
        if (live && p) setKm((haversineMetres([p.coords.latitude, p.coords.longitude], [lat, lng]) / 1000).toFixed(1))
      })
      .catch(() => {})
    return () => { live = false }
  }, [lat, lng])
  return km
}

const styles = StyleSheet.create({
  scrim: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(20,23,26,0.45)' },
  sheet: { backgroundColor: colors.surface, borderTopLeftRadius: radii['2xl'], borderTopRightRadius: radii['2xl'], paddingHorizontal: spacing.lg, paddingTop: spacing.lg, gap: spacing.md },
  header: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  badge: { width: 48, height: 48, borderRadius: radii.lg, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.primarySubtle },
  headerText: { flex: 1 },
  kicker: { fontFamily: fonts.semibold, fontSize: 14, lineHeight: 20, color: colors.primaryDark },
  title: { fontFamily: fonts.bold, fontSize: 24, lineHeight: 30, color: colors.ink900 },
  tiles: { flexDirection: 'row', gap: spacing.sm + spacing.xs },
  tile: { flex: 1, backgroundColor: colors.surface2, borderRadius: radii.lg, borderWidth: 1, borderColor: colors.border, padding: spacing.md },
  tileLabel: { fontFamily: fonts.medium, fontSize: 13, lineHeight: 18, color: colors.ink600 },
  tileValue: { fontFamily: fonts.bold, fontSize: 24, lineHeight: 32, color: colors.ink900, fontVariant: ['tabular-nums'] },
  tileValueSmall: { fontSize: 18, lineHeight: 26 },
  tileNote: { fontFamily: fonts.regular, fontSize: 12, lineHeight: 18, color: colors.ink600 },
  route: { gap: spacing.sm + spacing.xs },
  stop: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.sm + spacing.xs },
  dotPickup: { width: 12, height: 12, borderRadius: 6, marginTop: 6, backgroundColor: colors.surface, borderWidth: 3, borderColor: colors.primary },
  dotDrop: { width: 12, height: 12, borderRadius: 3, marginTop: 6, backgroundColor: colors.ink900 },
  place: { flex: 1, fontFamily: fonts.semibold, fontSize: 16, lineHeight: 24, color: colors.ink900 },
  note: { fontFamily: fonts.regular, fontSize: 13, lineHeight: 20, color: colors.ink600 },
  cannot: { minHeight: 48, alignItems: 'center', justifyContent: 'center' },
  cannotText: { fontFamily: fonts.semibold, fontSize: 15, lineHeight: 20, color: colors.ink600 },
})
