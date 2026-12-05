/** Notification types after which an assigned ride may have appeared or gone. */
export function isAssignmentNews(type: unknown): boolean {
  return type === 'ride_force_assigned' || type === 'ride_cancelled'
}
