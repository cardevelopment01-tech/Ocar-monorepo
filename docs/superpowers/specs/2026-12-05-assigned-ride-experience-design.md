# Assigned and advance rides: what the driver and rider are told

Status: approved 2026-12-05 (approach B). Phase 1 built on `fix/assigned-ride-notices`, not deployed. Findings are from reading `main`; no phone test.
Mockups: https://claude.ai/artifact/Pht2u4HLkGWkspFQ4CjZPo

## Goal
A driver given a ride by Ocar notices it, understands it and says "got it". The rider is told, calmly and truthfully, where
their booking stands. Priority: reassurance and professionalism.
Non-goals: dispatch logic, fares, penalties, a dark theme.

## How it works today

| Path | Driver gets | Rider gets |
|---|---|---|
| Admin **Ask** (ride due now) | The normal 30 s request card + push. `assignedByOps` is sent but the app ignores it | Search screen |
| Admin **Book** (ride due now) | One ordinary push, "You have a new ride". No card, no ring. Tap opens the ride | Live socket event only. **No push** |
| Admin reserves an advance booking | Push, opens Upcoming bookings | Nothing |
| Reserved booking reaches dispatch | Ride accepted for them; push "Your booking is starting"; Home opens it by itself if mounted | Normal "ride accepted" push |

Code: `rides.service.ts` `adminAssignDriver`, `acceptRide`, `forceAssignGraceCheck`; `reservation.service.ts`
`dispatchToReservedDriver`; driver `features/notifications/pushRouting.ts`, `app/(tabs)/home.tsx`; rider `app/ride/[id]/index.tsx`.

## Defects found
1. **Book never pushes the rider.** The force branch skips the `ride_accepted` notification that `acceptRide` sends.
2. **The 4-minute safety revert can pass for a driver who saw nothing.** It checks for any GPS row on the ride, and every
   ordinary location ping of an online driver is stored against their accepted ride.
3. **If the revert does fire**, neither the driver nor the rider is notified (only admins).
4. **Rider tap on `advance_driver_cancelled` goes nowhere**: the type is missing from rider `pushRouting.ts`.
5. **Advance search screen** says "You can change the time" after the server refuses it; scheduled rides show a searching bar.

## Approaches
| | What | Trade-off |
|---|---|---|
| A. Apps only | Driver app detects an assigned ride and shows a card | Cannot fix the missing rider push; ops never know whether the driver saw it |
| **B. Server + apps, acknowledge (recommended)** | Fix messages on the server; driver taps "Got it"; ops are told if nobody does | One migration; two app releases |
| C. Remove Book, always Ask | Driver must accept | Changes how ops work; a 30 s offer can lapse |

## Design (B)

### Phase 1: truthful messages (API only, no app release)
- Book: send the rider the same `ride_accepted` notification as a normal accept.
- Revert: tell the driver it was taken off them and the rider that we are finding another driver.
- Driver push for Book and reserved dispatch: the loud `ride_requests_v3` channel when every phone of that driver registered it,
  else `ride_requests_v2`. Book's body names the pickup; it stays deliverable for 5 minutes.

### Phase 2: the assignment moment (driver app + API)
- API: `driver_acknowledged_at` on the assignment (additive migration), `POST /rides/:id/acknowledge`, and the active-ride
  response says `assignedBy: ops|reservation` and whether it is acknowledged.
- Driver app: checks for an unacknowledged assignment on the push, the socket notice, and every return to the foreground.
  Shows a full card over any screen, with a ring until answered:
  ```
  Ocar assigned you a ride
  Pickup now  (or: Booking for 6:30 am)
  Saheed Nagar  ->  Puri
  4.2 km away · Cash · Rs 1,240 (sample)
  [ Got it, go to pickup ]
    I can't take this ride
  ```
  "Can't take it" opens the existing cancel-with-reason flow.
- No acknowledgement in 2 minutes: alert ops ("driver has not seen it") with a call button. No new automatic revert;
  old apps cannot acknowledge, so reverting on that would take rides from drivers who are on their way.
- The GPS revert stays as is until most drivers can acknowledge; then replace its test with acknowledgement.
- Ask: label the existing request card "Sent by Ocar".

### Phase 3: the rider's side (rider app)
- Booked state: "Ride booked", pickup time, three steps (Booked, Finding driver, Pickup), no moving elements.
- Searching state: "Finding your driver for 6:30 am", no "15-60 seconds", no change-time promise.
- Assigned: "Your driver is confirmed", name, car, plate, pickup time.
- Dropped or reverted: "Your booking is safe. We're finding another driver."
- Add the missing push route.

### Phase 4 (optional)
Show "A driver is reserved for you" before dispatch. Needs an API field and wording for when it is released. No name shown.

## Order and release
Phase 1 (API deploy) -> 2 (migration with owner approval, API, driver release) -> 3 (rider release) -> 4.
Phases 2 and 3 are restyles plus the changes above, in the approved rider and driver design language.

## To confirm while building
- The rider really receives the `ride_accepted` push for an advance booking, and what shows when no driver is ever found.
- Ring behaviour with the app closed on vivo/oppo phones: a push cannot guarantee a full-screen card there.

## Checks
API tests: Book sends the rider notification; revert notifies both; acknowledge is owner-only and idempotent; ops alert fires
once. App logic tests for "which assignment needs a card". Then one end-to-end run on emulators, and with owner approval one on
the owner's own number.
