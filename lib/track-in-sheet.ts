/**
 * Records page views / plays / completions in a Google Sheet.
 *
 * Talks to the Sheets REST API directly with `fetch` and signs the service-account
 * JWT with WebCrypto, so it runs on Cloudflare Workers without pulling the (very
 * large) `googleapis` package into the server bundle.
 */

export type TrackingEventType = 'page_view' | 'video_play' | 'video_completion';

export interface TrackingPayload {
  url: string;
  event: TrackingEventType;
}

const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets';
const HEADER_ROW = ['URL', 'Page views', 'Video plays', 'Video completions'];

interface ServiceAccountCredentials {
  clientEmail: string;
  privateKey: string;
}

function decodeBase64(input: string): string {
  const binary = atob(input);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/**
 * Resolves Google Service Account credentials from environment variables.
 * Supports GOOGLE_SERVICE_ACCOUNT_EMAIL + GOOGLE_PRIVATE_KEY, or a single
 * GOOGLE_SERVICE_ACCOUNT_KEY holding the JSON key (raw or base64 encoded).
 */
function getServiceAccountCredentials(): ServiceAccountCredentials | null {
  let clientEmail = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  let privateKey = process.env.GOOGLE_PRIVATE_KEY;

  if (!clientEmail || !privateKey) {
    const rawKey = process.env.GOOGLE_SERVICE_ACCOUNT_KEY;
    if (rawKey) {
      try {
        const trimmed = rawKey.trim();
        const parsed = JSON.parse(trimmed.startsWith('{') ? trimmed : decodeBase64(trimmed));
        if (parsed.client_email && parsed.private_key) {
          clientEmail = parsed.client_email;
          privateKey = parsed.private_key;
        }
      } catch (e) {
        console.error('[Google Sheets Tracking] Failed to parse GOOGLE_SERVICE_ACCOUNT_KEY:', e);
      }
    }
  }

  if (!clientEmail || !privateKey) {
    return null;
  }

  // Clean and ensure newlines in private key are properly formatted
  const stripQuotes = (s: string) =>
    (s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")) ? s.slice(1, -1) : s;
  let formattedKey = stripQuotes(privateKey.trim());
  if (formattedKey.endsWith(',')) {
    formattedKey = formattedKey.slice(0, -1).trim();
  }
  formattedKey = stripQuotes(formattedKey).replace(/\\n/g, '\n').replace(/\r/g, '');

  return { clientEmail: clientEmail.trim(), privateKey: formattedKey };
}

function base64UrlEncode(data: ArrayBuffer | Uint8Array | string): string {
  const bytes =
    typeof data === 'string' ? new TextEncoder().encode(data) : data instanceof Uint8Array ? data : new Uint8Array(data);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function importPrivateKey(pem: string): Promise<CryptoKey> {
  const body = pem
    .replace(/-----BEGIN PRIVATE KEY-----/, '')
    .replace(/-----END PRIVATE KEY-----/, '')
    .replace(/\s+/g, '');
  const der = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
}

// Access tokens live for an hour; reuse them across requests handled by the same isolate.
let cachedToken: { value: string; expiresAt: number } | null = null;

async function getAccessToken(credentials: ServiceAccountCredentials): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedToken.expiresAt - 60 > now) {
    return cachedToken.value;
  }

  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64UrlEncode(
    JSON.stringify({ iss: credentials.clientEmail, scope: SHEETS_SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 }),
  );
  const unsigned = `${header}.${claims}`;
  const key = await importPrivateKey(credentials.privateKey);
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned));
  const assertion = `${unsigned}.${base64UrlEncode(signature)}`;

  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    cache: 'no-store',
  });
  if (!res.ok) {
    throw new Error(`Google token request failed (${res.status}): ${await res.text()}`);
  }
  const data = (await res.json()) as { access_token: string; expires_in: number };
  cachedToken = { value: data.access_token, expiresAt: now + data.expires_in };
  return data.access_token;
}

async function sheetsRequest<T>(
  token: string,
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`${SHEETS_API}/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });
  if (!res.ok) {
    throw new Error(`Sheets API ${method} failed (${res.status}): ${await res.text()}`);
  }
  return (await res.json()) as T;
}

// Serialize sheet operations within an isolate to reduce read-modify-write races.
let queuePromise: Promise<void> = Promise.resolve();

export async function trackInSheet(url: string, event: TrackingEventType): Promise<{ success: boolean; error?: string }> {
  return new Promise((resolve) => {
    queuePromise = queuePromise.then(async () => {
      try {
        resolve(await executeTrackInSheet(url, event));
      } catch (err: unknown) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        console.error('[Google Sheets Tracking] Error updating sheet:', errorMsg);
        resolve({ success: false, error: errorMsg });
      }
    });
  });
}

async function executeTrackInSheet(rawUrl: string, event: TrackingEventType): Promise<{ success: boolean; error?: string }> {
  const spreadsheetId = process.env.GOOGLE_SHEET_ID;
  if (!spreadsheetId) {
    console.warn('[Google Sheets Tracking] GOOGLE_SHEET_ID is not configured. Event tracking skipped.');
    return { success: false, error: 'GOOGLE_SHEET_ID is not configured' };
  }

  const credentials = getServiceAccountCredentials();
  if (!credentials) {
    console.warn(
      '[Google Sheets Tracking] Missing Google Service Account credentials. ' +
        'Set GOOGLE_SERVICE_ACCOUNT_EMAIL and GOOGLE_PRIVATE_KEY (or GOOGLE_SERVICE_ACCOUNT_KEY).',
    );
    return { success: false, error: 'Google Service Account credentials not configured' };
  }

  const sheetName = process.env.GOOGLE_SHEET_NAME || 'Sheet1';
  const base = encodeURIComponent(spreadsheetId);
  const range = (r: string) => encodeURIComponent(`${sheetName}!${r}`);
  const token = await getAccessToken(credentials);
  const cleanUrl = rawUrl.trim();

  // 1. Fetch current rows in Columns A:D
  let rows: string[][];
  try {
    const data = await sheetsRequest<{ values?: string[][] }>(token, 'GET', `${base}/values/${range('A:D')}`);
    rows = data.values || [];
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    if (errorMsg.includes('(403)') || errorMsg.includes('(404)')) {
      console.error(
        `[Google Sheets Tracking] Permission denied or sheet not found. ` +
          `Make sure the Google Sheet (${spreadsheetId}) is shared with the service account as "Editor".`,
      );
    }
    throw err;
  }

  // 2. If the sheet is empty, ensure header row exists
  if (rows.length === 0) {
    await sheetsRequest(token, 'POST', `${base}/values/${range('A1:D1')}:append?valueInputOption=USER_ENTERED`, {
      values: [HEADER_ROW],
    });
    rows.push(HEADER_ROW);
  }

  // 3. Search for matching URL (row 0 is the header)
  const foundRowIndex = rows.findIndex((row, i) => i > 0 && (row[0] || '').trim() === cleanUrl);
  const column = event === 'page_view' ? 1 : event === 'video_play' ? 2 : 3;

  if (foundRowIndex !== -1) {
    // Existing row: increment the corresponding cell
    const current = parseInt(rows[foundRowIndex][column] || '0', 10) || 0;
    const cell = `${'ABCD'[column]}${foundRowIndex + 1}`;
    await sheetsRequest(token, 'PUT', `${base}/values/${range(cell)}?valueInputOption=USER_ENTERED`, {
      values: [[current + 1]],
    });
  } else {
    // New row: [URL, page_views, video_plays, video_completions]
    const newRow: (string | number)[] = [cleanUrl, 0, 0, 0];
    newRow[column] = 1;
    await sheetsRequest(
      token,
      'POST',
      `${base}/values/${range('A:D')}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`,
      { values: [newRow] },
    );
  }

  return { success: true };
}
