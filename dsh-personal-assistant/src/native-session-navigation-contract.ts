export const NATIVE_SESSION_NAVIGATION_PATH = '/personal-assistant/v1/native-session-navigation'
export const NATIVE_SESSION_NAVIGATION_HEADER = 'x-dsh-native-session-navigation'
export const NATIVE_SESSION_NAVIGATION_DEADLINE = 'x-dsh-native-session-navigation-deadline'
export const NATIVE_SESSION_NAVIGATION_TIMEOUT_MS = 6_000

export function isNavigationSessionId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/u.test(value)
}
