import { create } from 'zustand'
import { camelizeKeys } from '@ocar/mobile-shared'
import { api } from '@/services/api'
import { cardFor, type ActiveRide, type AssignedRide } from './assignment'

type State = {
  ride: AssignedRide | null
  /** Asks the server whether an assigned ride is waiting for an answer. */
  check: () => Promise<void>
  /** The driver has seen it: close the card now, tell the server, and keep telling it until it knows. */
  answer: (rideId: string) => void
  reset: () => void
}

// Answered on this phone, not yet confirmed by the server.
const answered = new Set<string>()
// Only the newest check may change the card.
let latest = 0

function send(rideId: string): void {
  api.post(`/api/v1/rides/${rideId}/acknowledge`).catch(() => { /* the next check sends it again */ })
}

export const useAssignmentStore = create<State>((set) => ({
  ride: null,
  check: async () => {
    const mine = ++latest
    let ride: ActiveRide | null = null
    try {
      ride = camelizeKeys<ActiveRide>((await api.get('/api/v1/rides/me/active')).data)
    } catch (err) {
      // 404 = no active ride. Anything else (offline, server trouble) leaves the card as it is.
      if ((err as { response?: { status?: number } }).response?.status !== 404) return
    }
    if (mine !== latest) return
    const id = ride ? String(ride.id) : null
    // Forget an answer once the server has it, or once the ride is no longer ours: the same ride may be given to this driver again.
    for (const a of answered) if (a !== id || ride?.assignment?.acknowledged) answered.delete(a)
    if (id && answered.has(id)) send(id)
    set({ ride: ride ? cardFor(ride, answered) : null })
  },
  answer: (rideId) => {
    latest++
    answered.add(rideId)
    send(rideId)
    set({ ride: null })
  },
  reset: () => {
    latest++
    answered.clear()
    set({ ride: null })
  },
}))
