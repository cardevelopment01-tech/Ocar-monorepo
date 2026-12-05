# Assigned ride acknowledgement (phase 2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Steps use checkboxes.

**Goal:** A driver given a ride by Ocar (admin Book, or a reservation starting) sees a ringing card, says "Got it" or backs out
with a reason, and ops are told if nobody answers in 2 minutes.

**Architecture:** Two columns on `ride_assignments`; a small `assignment.service.ts` owns marking, reading, acknowledging and the
2 minute check; the driver app asks `GET /rides/me/active` when told something changed and shows one root-level card.

**Tech Stack:** Express, pg, BullMQ (dispatch queue), Expo / React Native, zustand, vitest.

**Spec:** `docs/superpowers/specs/2026-12-05-assigned-ride-experience-design.md`

## Global Constraints
- Migration `169_assignment_ack.sql` is additive only. Production migration needs the owner's approval (it runs with the deploy).
- No new automatic revert. The 4 minute GPS safety check is unchanged.
- The ops alert is behind `system_config.assignment_unseen_alert_enabled` (default `'false'`): installed apps cannot
  acknowledge, so it is switched on only after the driver release has rolled out. (My call; the spec did not say.)
- Marking, queueing or reading an assignment never fails an assignment or the active-ride response.
- Copy: "Ocar assigned you a ride" / "Your booking is starting"; "Got it, go to pickup"; "I can't take this ride".
- Restyle language from `@ocar/mobile-shared` tokens; no dark theme; no new endless animations.

## Review Focus
- Older API (no `assignment` field): no card, no error.
- Acknowledge request fails offline: the driver is not trapped; the card stays closed and the app retries on the next check.
- Ride cancelled or taken back while the card is up: card and ring go away on the next check.
- Same driver offered the same ride again: the old acknowledgement does not carry over.
- Ride already past `accepted` (driver arrived): no card, no ops alert.

### Task 1: Server
**Files:** create `api/src/db/migrations/169_assignment_ack.sql`, `api/src/modules/rides/assignment.service.ts`,
`api/tests/unit/rides/assignment-ack.test.ts`; modify `rides.service.ts` (force branch), `reservation.service.ts`
(`dispatchToReservedDriver`), `rides.repository.ts` (`createRideAssignment` upsert resets both columns), `rides.routes.ts`,
`jobs/workers/dispatch.worker.ts`, `constants/limits.ts` (`ASSIGNMENT_UNSEEN_ALERT_MINUTES = 2`),
`lib/system-config-bounds.ts`, `apps/admin/lib/system-config-model.ts`.

**Produces:**
- `startAssignment(rideId: bigint, driverId: bigint, by: 'ops' | 'reservation'): Promise<void>` (never throws)
- `getAssignment(rideId, driverId): Promise<{ assignedBy: 'ops' | 'reservation'; acknowledged: boolean } | null>` (never throws)
- `acknowledgeAssignment(driverId, rideId): Promise<{ acknowledged: true }>`; 404 `ASSIGNMENT_NOT_FOUND` otherwise
- `assignmentUnseenCheck(rideId, driverId): Promise<void>`; job `assignment_unseen_check`
- `POST /api/v1/rides/:id/acknowledge` (driver); `GET /api/v1/rides/me/active` gains `assignment`

- [ ] Tests: marks and queues with a 120000 ms delay; a failing query does not throw; acknowledge updates only the caller's
  accepted ride and is idempotent (`COALESCE`), else 404; the check alerts admins once for an unacknowledged accepted ride when
  the switch is `'true'`, and stays silent when acknowledged, moved on, or the switch is off.
- [ ] Run, see them fail; implement; run unit suite and `tsc`; apply migrations to a throwaway PostGIS and exercise the SQL.
- [ ] Commit.

### Task 2: Driver app
**Files:** create `src/features/assignment/{assignment.ts,assignment.test.ts,useAssignmentStore.ts,useAssignedRide.ts,AssignedRideCard.tsx}`;
modify `app/_layout.tsx`, `features/notifications/usePushNotificationRouting.ts`, `app/active-ride/[id]/index.tsx`
(`?cancel=1` opens the cancel sheet), `features/ride-requests/{types.ts,RideRequestOverlay.tsx}` ("Sent by Ocar").

**Consumes:** the `assignment` field and acknowledge route above.

**Produces:** `cardFor(ride, answered: ReadonlySet<string>): AssignedRide | null`;
`useAssignmentStore: { ride, check(), answer(rideId) }`.

- [ ] Tests for `cardFor` (older API, acknowledged, answered, status not accepted) and the store (failed acknowledge is retried,
  404 clears the card).
- [ ] Implement; card rings through `useRideAlertSound(true)` until answered; checks run on sign-in, app foreground, socket
  connect, `notification:new` / foreground push of `ride_force_assigned` or `ride_cancelled`.
- [ ] Run app tests and `tsc`; render the card on the emulator against a sample server and look at it.
- [ ] Commit.
