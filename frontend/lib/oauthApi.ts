import { API_BASE_URL } from '@/config/api';
import { getApiAccessToken } from './apiClient';

// ---------------------------------------------------------------------------
// Generic types
// ---------------------------------------------------------------------------

export interface OAuthStatusResponse {
  connected: boolean;
  workspace_name?: string;
  username?: string;
  email?: string;
  connected_at?: string;
  /** ``oauth_connections.id`` of the row backing this status. Used by
   *  feature UIs that need to address a specific connection (e.g. the
   *  GitHub-integration repo picker). ``null`` when ``connected: false``. */
  connection_id?: number | null;
}

export interface OAuthCallbackResponse {
  success: boolean;
  message: string;
  workspace_name?: string;
  username?: string;
}

export interface OAuthDisconnectResponse {
  success: boolean;
  message: string;
}

// ---------------------------------------------------------------------------
// Provider registry — add a new provider by adding one line here
// ---------------------------------------------------------------------------

const OAUTH_PROVIDERS = {
  notion:          { slug: 'notion' },
  github:          { slug: 'github' },
  gmail:           { slug: 'gmail' },
  google_drive:    { slug: 'google-drive' },
  google_calendar: { slug: 'google-calendar' },
  google_sheets:   { slug: 'google-sheets' },
  google_docs:     { slug: 'google-docs' },
  google_search_console: { slug: 'google-search-console' },
  linear:          { slug: 'linear' },
  airtable:        { slug: 'airtable' },
} as const;

export type SaasType = keyof typeof OAUTH_PROVIDERS;

// ---------------------------------------------------------------------------
// Low-level fetch helpers
// ---------------------------------------------------------------------------

function oauthBackendUrl(path: string): string {
  const normalizedPath = path.replace(/^\/+/, '');
  if (typeof window !== 'undefined') {
    return `/api/backend/api/v1/oauth/${normalizedPath}`;
  }
  return `${API_BASE_URL.replace(/\/+$/, '')}/api/v1/oauth/${normalizedPath}`;
}

async function oauthFetch<T>(
  path: string,
  method: 'GET' | 'POST' | 'DELETE',
  body?: Record<string, unknown>,
  options?: { auth?: boolean },
): Promise<T> {
  const token = options?.auth === false ? null : await getApiAccessToken();
  const response = await fetch(oauthBackendUrl(path), {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    credentials: 'include',
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) {
    throw new Error(`OAuth request failed: ${method} ${path} -> ${response.status}`);
  }
  const data = await response.json();
  return data.data ?? data;
}

async function oauthFetchSafe<T>(
  path: string,
  fallback: T,
): Promise<T> {
  try {
    return await oauthFetch<T>(path, 'GET');
  } catch {
    return fallback;
  }
}

// ---------------------------------------------------------------------------
// Factory — creates a full API for any OAuth provider
// ---------------------------------------------------------------------------

export interface OAuthProviderApi {
  getAuthUrl: () => Promise<string>;
  callback:   (code: string, extra?: Record<string, string>) => Promise<OAuthCallbackResponse>;
  getStatus:  () => Promise<OAuthStatusResponse>;
  disconnect: () => Promise<OAuthDisconnectResponse | void>;
}

function createOAuthApi(slug: string): OAuthProviderApi {
  return {
    getAuthUrl: async () => {
      const data = await oauthFetch<{ authorization_url?: string }>(
        `${slug}/authorize`, 'GET',
      );
      const url = (data as any).authorization_url ?? (data as any)?.data?.authorization_url;
      if (!url) throw new Error('authorization_url not found in response');
      return url as string;
    },
    callback: (code, extra) =>
      oauthFetch(`${slug}/callback`, 'POST', { code, ...extra }, { auth: false }),
    getStatus: () =>
      oauthFetchSafe<OAuthStatusResponse>(`${slug}/status`, { connected: false }),
    disconnect: () =>
      oauthFetch(`${slug}/disconnect`, 'DELETE'),
  };
}

// ---------------------------------------------------------------------------
// Generated provider APIs
// ---------------------------------------------------------------------------

type OAuthProviderMap = { [K in SaasType]: OAuthProviderApi };

export const oauth: OAuthProviderMap = Object.fromEntries(
  Object.entries(OAUTH_PROVIDERS).map(([key, { slug }]) => [key, createOAuthApi(slug)]),
) as OAuthProviderMap;

// ---------------------------------------------------------------------------
// openOAuthPopup — universal popup-based OAuth flow
// ---------------------------------------------------------------------------

export async function openOAuthPopup(saasType: SaasType): Promise<boolean> {
  const provider = oauth[saasType];
  if (!provider) throw new Error(`Unknown SaaS type: ${saasType}`);

  const authUrl = await provider.getAuthUrl();

  const width = 600;
  const height = 700;
  const left = window.screenX + (window.outerWidth - width) / 2;
  const top = window.screenY + (window.outerHeight - height) / 2;

  const popup = window.open(
    authUrl,
    `${saasType}-oauth`,
    `width=${width},height=${height},left=${left},top=${top},scrollbars=yes`,
  );

  if (!popup) {
    throw new Error('Popup blocked. Please allow popups and try again.');
  }

  return new Promise((resolve) => {
    const checkClosed = setInterval(() => {
      if (popup.closed) {
        clearInterval(checkClosed);
        resolve(true);
      }
    }, 500);

    setTimeout(() => {
      clearInterval(checkClosed);
      if (!popup.closed) popup.close();
      resolve(false);
    }, 60_000);
  });
}

// ---------------------------------------------------------------------------
// Provider-specific named exports
// ---------------------------------------------------------------------------

// All callbacks accept an optional `state` second arg — the CSRF nonce
// the backend issued during /authorize and round-tripped via the OAuth
// `state` query param. Without it, OAuthStateRepository.consume() fails
// validation and the callback returns 400 (re-wrapped as 500 by the
// router's outer except). Each callback page must read `state` from
// `searchParams` and forward it here.

/** Stash the originating page so the OAuth callback page can navigate
 *  back after success. Same-origin sessionStorage survives the
 *  bounce through github.com / google.com / etc.
 *
 *  The OAuth callback pages call ``window.close()`` first (in case
 *  the dance was started from a popup) and fall back to this URL
 *  otherwise. Without this, full-nav OAuth completions used to leave
 *  the user on a stuck "this window will close automatically" page. */
const _OAUTH_RETURN_KEY = 'oauth_return_to';
function _stashOAuthReturn(): void {
  if (globalThis.window === undefined) return;
  try {
    const here = globalThis.location.pathname + globalThis.location.search;
    sessionStorage.setItem(_OAUTH_RETURN_KEY, here);
  } catch {
    /* sessionStorage may be blocked; the callback falls back to /home */
  }
}

// --- Notion ---
export const getNotionAuthUrl  = () => oauth.notion.getAuthUrl();
export const notionCallback    = (code: string, state?: string) =>
  oauth.notion.callback(code, state ? { state } : undefined);
export const getNotionStatus   = () => oauth.notion.getStatus();
export const disconnectNotion  = () => oauth.notion.disconnect();
export const connectNotion     = async () => { _stashOAuthReturn(); globalThis.location.href = await oauth.notion.getAuthUrl(); };

// --- GitHub ---
export const getGithubStatus   = () => oauth.github.getStatus();
export const githubCallback    = (code: string, state?: string) =>
  oauth.github.callback(code, state ? { state } : undefined);
export const disconnectGithub  = () => oauth.github.disconnect();
export const connectGithub     = async () => { _stashOAuthReturn(); globalThis.location.href = await oauth.github.getAuthUrl(); };

// --- Gmail ---
export const gmailCallback     = (code: string, state?: string) =>
  oauth.gmail.callback(code, state ? { state } : undefined);
export const getGmailStatus    = () => oauth.gmail.getStatus();
export const disconnectGmail   = () => oauth.gmail.disconnect();

// --- Google Drive ---
export const googleDriveCallback  = (code: string, state?: string) =>
  oauth.google_drive.callback(code, state ? { state } : undefined);
export const getGoogleDriveStatus = () => oauth.google_drive.getStatus();
export const disconnectGoogleDrive = () => oauth.google_drive.disconnect();

// --- Google Calendar ---
export const googleCalendarCallback  = (code: string, state?: string) =>
  oauth.google_calendar.callback(code, state ? { state } : undefined);
export const getGoogleCalendarStatus = () => oauth.google_calendar.getStatus();
export const disconnectGoogleCalendar = () => oauth.google_calendar.disconnect();

// --- Google Sheets ---
export const googleSheetsCallback    = (code: string, state?: string) =>
  oauth.google_sheets.callback(code, state ? { state } : undefined);
export const getGoogleSheetsStatus   = () => oauth.google_sheets.getStatus();
export const disconnectGoogleSheets  = () => oauth.google_sheets.disconnect();
export const connectGoogleSheets     = async () => { window.location.href = await oauth.google_sheets.getAuthUrl(); };

// --- Google Docs ---
export const googleDocsCallback    = (code: string, state?: string) =>
  oauth.google_docs.callback(code, state ? { state } : undefined);
export const getGoogleDocsStatus   = () => oauth.google_docs.getStatus();
export const disconnectGoogleDocs  = () => oauth.google_docs.disconnect();

// --- Google Search Console ---
export const googleSearchConsoleCallback = (code: string, state?: string) =>
  oauth.google_search_console.callback(code, state ? { state } : undefined);
export const getGoogleSearchConsoleStatus = () => oauth.google_search_console.getStatus();
export const disconnectGoogleSearchConsole = () => oauth.google_search_console.disconnect();

// --- Linear ---
export const linearCallback    = (code: string, state?: string) =>
  oauth.linear.callback(code, state ? { state } : undefined);
export const getLinearStatus   = () => oauth.linear.getStatus();
export const disconnectLinear  = () => oauth.linear.disconnect();
export const connectLinear     = async () => { window.location.href = await oauth.linear.getAuthUrl(); };

// --- Airtable ---
export const airtableCallback    = (code: string, state?: string) =>
  oauth.airtable.callback(code, state ? { state } : undefined);
export const getAirtableStatus   = () => oauth.airtable.getStatus();
export const disconnectAirtable  = () => oauth.airtable.disconnect();
export const connectAirtable     = async () => { window.location.href = await oauth.airtable.getAuthUrl(); };

// --- Legacy type aliases ---
export type GithubStatusResponse       = OAuthStatusResponse;
export type GithubCallbackResponse     = OAuthCallbackResponse;
export type GithubDisconnectResponse   = OAuthDisconnectResponse;
export type NotionStatusResponse       = OAuthStatusResponse;
export type NotionCallbackResponse     = OAuthCallbackResponse;
export type NotionDisconnectResponse   = OAuthDisconnectResponse;
export type GoogleSheetsStatusResponse = OAuthStatusResponse;
export type GoogleSheetsCallbackResponse  = OAuthCallbackResponse;
export type GoogleSheetsDisconnectResponse = OAuthDisconnectResponse;
export type LinearStatusResponse       = OAuthStatusResponse;
export type LinearCallbackResponse     = OAuthCallbackResponse;
export type LinearDisconnectResponse   = OAuthDisconnectResponse;
export type AirtableStatusResponse     = OAuthStatusResponse;
export type AirtableCallbackResponse   = OAuthCallbackResponse;
export type AirtableDisconnectResponse = OAuthDisconnectResponse;

// Legacy helper
export function handleOAuthRedirect(): { code: string | null; state: string | null } {
  const params = new URLSearchParams(window.location.search);
  return { code: params.get('code'), state: params.get('state') };
}
