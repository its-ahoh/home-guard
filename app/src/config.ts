/**
 * Development settings, from a local .env file (never committed):
 *   EXPO_PUBLIC_CORE_URL=http://homeguard.local:8580   (the machine running the core)
 *   EXPO_PUBLIC_CORE_TOKEN=...                         (from: npm run cli -- add-device "My iPhone")
 * Pairing by QR code replaces this in build step 1.
 */
export const config = {
  coreUrl: process.env.EXPO_PUBLIC_CORE_URL ?? 'http://homeguard.local:8580',
  coreToken: process.env.EXPO_PUBLIC_CORE_TOKEN ?? '',
};
