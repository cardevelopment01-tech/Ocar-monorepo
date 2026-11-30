// Safe entry points to pingerRuntime for code that unit tests load in plain node (locationSync, backgroundTask, the go-online api).
// pingerRuntime imports react-native and expo, so it is required lazily and any failure (no module, a test environment) is a quiet no-op:
// the JS path then behaves exactly as it did before the native pinger existed.

type Runtime = typeof import('./pingerRuntime')

let injected: Runtime | null = null
/** Tests only: stands in for pingerRuntime, which cannot load in plain node. */
export function _useRuntimeForTests(r: Runtime | null): void { injected = r }

function rt(): Runtime | null {
  if (injected) return injected
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- deliberate lazy require, see file header comment
    return require('./pingerRuntime') as Runtime
  } catch {
    return null
  }
}

export function setPingToken(token: string | null | undefined): void { try { rt()?.setPingToken(token) } catch { /* the JS path carries on */ } }
export function pingerTrackingStarted(): void { try { rt()?.onTrackingStarted() } catch { /* the JS path carries on */ } }
export function pingerTrackingStopped(): void { try { rt()?.onTrackingStopped() } catch { /* the JS path carries on */ } }

/** True only when the native pinger is running, healthy and has an accepted ping in the last minute: JS then skips its own idle heartbeat and position. */
export function nativeIsCovering(): boolean {
  try { const r = rt(); return r ? !r.jsShouldSendIdlePing() : false } catch { return false }
}
