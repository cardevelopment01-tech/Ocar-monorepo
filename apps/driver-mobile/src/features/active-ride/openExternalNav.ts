import { Linking, Platform } from 'react-native'
import { externalNavUrls, openFirst } from './externalNavUrls'

// Opens turn-by-turn in an external Maps app. Deliberately does NOT gate on Linking.canOpenURL:
// on Android 11+ that returns false for any scheme missing from the manifest <queries>, even
// when Maps is installed, so the driver landed on a web link or nothing. openURL itself needs
// no visibility declaration; native scheme first, then the web link.
export function openExternalNav(lat: number, lng: number): Promise<boolean> {
  return openFirst(externalNavUrls(lat, lng, Platform.OS), (url) => Linking.openURL(url))
}
