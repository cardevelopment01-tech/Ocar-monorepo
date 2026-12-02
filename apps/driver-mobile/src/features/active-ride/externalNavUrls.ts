export function externalNavUrls(lat: number, lng: number, os: string): string[] {
  const native =
    os === 'android'
      ? `google.navigation:q=${lat},${lng}&mode=d`
      : `comgooglemaps://?daddr=${lat},${lng}&directionsmode=driving`
  return [native, `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}&travelmode=driving`]
}

// Tries each url in order; resolves false (never throws) if none opens.
export async function openFirst(urls: string[], open: (url: string) => Promise<unknown>): Promise<boolean> {
  for (const url of urls) {
    try {
      await open(url)
      return true
    } catch {
      // try the next one
    }
  }
  return false
}
