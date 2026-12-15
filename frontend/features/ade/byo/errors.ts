/**
 * Turns the BYO layer's machine codes (`auth_timed_out`, `start_timed_out`, …)
 * into the sentence the person reads. Anything else (a CLI's own message, a
 * backend `detail`) passes through untouched.
 */
import { translateAde, type AdeMessageKey, type ResolvedAdeLanguage } from '../i18n';

const ERROR_KEYS: Record<string, AdeMessageKey> = {
  host_unreachable: 'byo.error.hostUnreachable',
  host_engine_not_ready: 'byo.error.engineNotReady',
  auth_url_missing: 'byo.error.authUrlMissing',
  auth_timed_out: 'byo.error.authTimedOut',
  device_auth_failed: 'byo.error.deviceAuthFailed',
  auth_still_logged_out: 'byo.error.authStillLoggedOut',
  start_timed_out: 'byo.error.startTimedOut',
  stream_connect_failed: 'byo.error.streamConnectFailed',
  connection_interrupted: 'byo.error.connectionInterrupted',
};

export function byoErrorText(message: string, lang: ResolvedAdeLanguage): string {
  const key = ERROR_KEYS[message.trim()];
  return key ? translateAde(lang, key) : message;
}
