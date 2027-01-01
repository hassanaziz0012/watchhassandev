import fs from 'fs';
import path from 'path';
import http from 'http';
import readline from 'readline';
import { exec } from 'child_process';
import { OAuth2Client } from 'google-auth-library';

const SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.force-ssl',
];

/** The shapes a saved token has had: google-auth-library's, and the older Python tool's. */
interface StoredToken {
  access_token?: string;
  token?: string;
  refresh_token?: string;
  expiry_date?: number;
  expiry?: number;
  token_type?: string;
  scope?: string;
  scopes?: string[];
}

export const TOKENS_DIR = path.resolve(import.meta.dirname, '../../tokens');
const CLIENT_SECRET_FILE = path.join(TOKENS_DIR, 'client_secret.json');
const YOUTUBE_TOKEN_FILE = path.join(TOKENS_DIR, 'youtube_token.json');

/**
 * Parses chapters from WebVTT file and returns YouTube-formatted timestamps.
 */
export function parseChaptersFromVtt(vttPath: string): string {
  if (!fs.existsSync(vttPath)) return '';
  const lines = fs.readFileSync(vttPath, 'utf8').split(/\r?\n/);
  const chapters: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const timeMatch = line.match(/^(\d{1,2}:)?(\d{2}):(\d{2})(?:\.\d+)?\s*-->/);
    if (timeMatch) {
      let title = '';
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j].trim();
        if (!next) continue;
        if (next.includes('-->')) break;
        title = next;
        break;
      }
      if (title && title.toLowerCase() !== 'full video') {
        const rawTime = line.split('-->')[0].trim().split('.')[0];
        const parts = rawTime.split(':');
        const formattedTime = parts.length === 3 && parts[0] === '00'
          ? `${parts[1]}:${parts[2]}`
          : parts.join(':');
        chapters.push(`${formattedTime} ${title}`);
      }
    }
  }

  if (chapters.length >= 3) {
    if (!chapters[0].startsWith('00:00') && !chapters[0].startsWith('0:00')) {
      chapters[0] = chapters[0].replace(/^[\d:]+/, '00:00');
    }
    return `\n\nChapters:\n${chapters.join('\n')}`;
  }
  return '';
}

/**
 * Obtains an authenticated OAuth2 client. If no valid token exists, starts
 * a local loopback server to handle the consent flow.
 */
export async function getOAuth2Client(): Promise<OAuth2Client> {
  if (!fs.existsSync(CLIENT_SECRET_FILE)) {
    console.error(`\n❌ Missing OAuth client secret at: ${CLIENT_SECRET_FILE}`);
    console.error('Please ensure tokens/client_secret.json (Desktop App OAuth 2.0 Client) is present.');
    process.exit(1);
  }

  const secretJson = JSON.parse(fs.readFileSync(CLIENT_SECRET_FILE, 'utf8'));
  const config = secretJson.installed || secretJson.web;
  if (!config) {
    console.error('\n❌ Invalid client_secret.json format. Expected "installed" or "web" credentials.');
    process.exit(1);
  }

  const port = 8085;
  const redirectUri = `http://localhost:${port}`;
  const oauth2Client = new OAuth2Client(config.client_id, config.client_secret, redirectUri);

  oauth2Client.on('tokens', (newTokens) => {
    const existing = fs.existsSync(YOUTUBE_TOKEN_FILE)
      ? JSON.parse(fs.readFileSync(YOUTUBE_TOKEN_FILE, 'utf8'))
      : {};
    fs.writeFileSync(YOUTUBE_TOKEN_FILE, JSON.stringify({ ...existing, ...newTokens }, null, 2));
  });

  // Check if we have an existing token
  let tokenData: StoredToken | null = null;
  if (fs.existsSync(YOUTUBE_TOKEN_FILE)) {
    tokenData = JSON.parse(fs.readFileSync(YOUTUBE_TOKEN_FILE, 'utf8'));
  } else if (fs.existsSync(path.join(TOKENS_DIR, 'token.json'))) {
    const fallback = JSON.parse(fs.readFileSync(path.join(TOKENS_DIR, 'token.json'), 'utf8'));
    const scopes = fallback.scopes || (typeof fallback.scope === 'string' ? fallback.scope.split(' ') : []);
    if (scopes.some((s: string) => s.includes('youtube'))) {
      tokenData = fallback;
    }
  }

  if (tokenData && (tokenData.access_token || tokenData.token || tokenData.refresh_token)) {
    oauth2Client.setCredentials({
      access_token: tokenData.access_token || tokenData.token,
      refresh_token: tokenData.refresh_token,
      expiry_date: tokenData.expiry_date || tokenData.expiry,
      token_type: tokenData.token_type || 'Bearer',
      scope: Array.isArray(tokenData.scopes) ? tokenData.scopes.join(' ') : tokenData.scope,
    });
    return oauth2Client;
  }

  // Scheduled runs have nobody to click through a consent screen, so fail loudly instead of waiting
  if (!process.stdin.isTTY) {
    throw new Error('YouTube is not signed in. Run `watchhassandev archive` once in a terminal.');
  }

  // Interactive OAuth authorization
  const authUrl = oauth2Client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: SCOPES,
  });

  console.log('\n=============================================');
  console.log('🔑 YouTube OAuth Authorization Required');
  console.log('=============================================\n');
  console.log(`Opening browser for authentication...\n`);
  console.log(`If the browser does not open automatically, visit this URL:\n\n${authUrl}\n`);

  const code = await new Promise<string>((resolve) => {
    let resolved = false;

    const server = http.createServer((req, res) => {
      try {
        const reqUrl = new URL(req.url || '', `http://localhost:${port}`);
        const authCode = reqUrl.searchParams.get('code');
        if (authCode) {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<h2>Authentication successful!</h2><p>You can close this tab and return to your terminal.</p>');
          if (!resolved) {
            resolved = true;
            server.close();
            resolve(authCode);
          }
        } else {
          res.writeHead(400);
          res.end('Missing code parameter.');
        }
      } catch (err) {
        res.writeHead(500);
        res.end(String(err));
      }
    });

    server.listen(port, () => {
      const openCmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
      exec(`${openCmd} "${authUrl}"`, () => {});
    });

    // Also support manual code entry in terminal
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question('Paste authorization code here (or wait for browser redirect): ', (answer) => {
      rl.close();
      if (!resolved && answer.trim()) {
        resolved = true;
        server.close();
        resolve(answer.trim());
      }
    });
  });

  const { tokens } = await oauth2Client.getToken(code);
  oauth2Client.setCredentials(tokens);
  fs.writeFileSync(YOUTUBE_TOKEN_FILE, JSON.stringify(tokens, null, 2));
  console.log(`\n✅ Authorization successful! Token saved to ${YOUTUBE_TOKEN_FILE}\n`);

  return oauth2Client;
}
