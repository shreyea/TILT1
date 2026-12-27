// src/services/BackgroundService.js
// Android only: keeps the app's code running while music plays with the screen
// off, and shows the lock-screen player (see modules/tilt-background).
import { AppRegistry, Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo-modules-core';

const native = Platform.OS === 'android' ? requireOptionalNativeModule('TiltBackground') : null;

export const hasBackgroundService = !!native;

if (native) {
  // While this task is active React Native keeps timers and network requests
  // going in the background. The service ends it, so it never resolves itself.
  AppRegistry.registerHeadlessTask('TiltBackground', () => () => new Promise(() => {}));
}

export function updateBackground(state) {
  native?.update(state).catch((e) => console.warn('[Background] update failed:', e?.message));
}

export function onBackgroundCommand(listener) {
  const sub = native?.addListener('command', listener);
  return () => sub?.remove();
}
