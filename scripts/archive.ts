#!/usr/bin/env bun
/**
 * Backs up every published Loom video to YouTube (private), then removes its local copies once
 * YouTube has finished processing it. Safe to re-run: uploads are recorded in tokens/youtube_uploads.json.
 * R2 is left alone here; the bucket's own lifecycle rule expires videos after 90 days.
 */
import fs from 'fs';
import path from 'path';
import os from 'os';
import { execFileSync } from 'child_process';
import { youtube, youtube_v3 } from 'googleapis/build/src/apis/youtube';
import { resolveVideo } from '../lib/resolve-video';
import { getOAuth2Client, parseChaptersFromVtt, TOKENS_DIR } from './lib/youtube';

const OUTREACH_DIR = path.join(os.homedir(), 'Videos/Loom Outreach');
const DOWNLOADS_DIR = path.join(os.homedir(), 'Videos/loom-backup');
// On disk, not /tmp (which is RAM)
const CACHE_DIR = path.join(os.homedir(), '.cache/watchhassandev-archive');
const UPLOADS_FILE = path.join(TOKENS_DIR, 'youtube_uploads.json');
const LOCK_FILE = path.join(CACHE_DIR, 'lock');
const SIDECARS = ['summary.md', 'chapters.vtt', 'thumbnail.png', 'title.txt'];

const argv = process.argv.slice(2);
if (argv.includes('-h') || argv.includes('--help')) {
  console.log(`Usage: watchhassandev archive [--dry-run]

Uploads every published Loom video that isn't on YouTube yet (private), then deletes the local
copies of videos YouTube has finished processing:
  ~/Videos/Loom Outreach/<folder>   (the whole folder, including raw.mp4)
  ~/Videos/loom-backup/<slug>
Folders that were never published are left alone.

  --dry-run   Show what would be uploaded and deleted, without doing either`);
  process.exit(0);
}
const unknown = argv.filter((a) => a !== '--dry-run');
if (unknown.length) {
  console.error(`❌ Unknown option: ${unknown.join(' ')}`);
  process.exit(1);
}
const dryRun = argv.includes('--dry-run');

const { RCLONE_REMOTE: remote, BUCKET_NAME: bucket } = process.env;
if (!remote || !bucket) {
  console.error('❌ RCLONE_REMOTE and BUCKET_NAME must be set in .env');
  process.exit(1);
}
const R2 = `${remote}:${bucket}`;

const rclone = (...args: string[]) => execFileSync('rclone', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

const subfolders = (dir: string) =>
  fs.existsSync(dir)
    ? fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name))
    : [];

/** The slug a Loom Outreach folder was published as (written by upload_via_phantom.ts). */
function publishedSlug(folder: string): string | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(folder, 'r2_upload.json'), 'utf8')).slug || null;
  } catch {
    return null;
  }
}

/** The published video inside a local folder, if it's still there. */
function localVideo(folder: string): string | null {
  if (!fs.existsSync(folder)) return null;
  const files = fs.readdirSync(folder);
  const name = ['final.mp4', 'video.mp4'].find((f) => files.includes(f)) ?? files.find((f) => f.endsWith('.mp4') && f !== 'raw.mp4');
  return name ? path.join(folder, name) : null;
}

const duration = (file: string) =>
  parseFloat(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' }));

function isoSeconds(iso: string): number {
  const m = iso.match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!m) return NaN;
  const [d, h, min, s] = m.slice(1).map((v) => Number(v || 0));
  return d * 86400 + h * 3600 + min * 60 + s;
}

function folderSize(dir: string): number {
  return fs.readdirSync(dir, { withFileTypes: true }).reduce((sum, e) => {
    const full = path.join(dir, e.name);
    return sum + (e.isDirectory() ? folderSize(full) : fs.lstatSync(full).size);
  }, 0);
}

function takeLock() {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  if (fs.existsSync(LOCK_FILE)) {
    const pid = Number(fs.readFileSync(LOCK_FILE, 'utf8'));
    if (pid && fs.existsSync(`/proc/${pid}`)) {
      console.log(`Another archive run (pid ${pid}) is still going. Nothing to do.`);
      process.exit(0);
    }
  }
  fs.writeFileSync(LOCK_FILE, String(process.pid));
  process.on('exit', () => fs.rmSync(LOCK_FILE, { force: true }));
}

async function main() {
  takeLock();

  const uploads: Record<string, string> = fs.existsSync(UPLOADS_FILE) ? JSON.parse(fs.readFileSync(UPLOADS_FILE, 'utf8')) : {};
  const saveUploads = () => {
    fs.writeFileSync(`${UPLOADS_FILE}.new`, JSON.stringify(uploads, null, 2));
    fs.renameSync(`${UPLOADS_FILE}.new`, UPLOADS_FILE);
  };

  const inR2 = new Set(
    rclone('lsf', '-R', '--files-only', R2)
      .split('\n')
      .filter((f) => f.endsWith('/video.mp4'))
      .map((f) => path.dirname(f)),
  );

  // Every local folder that holds a published video, by slug
  const local = new Map<string, string[]>();
  const addLocal = (slug: string, folder: string) => local.set(slug, [...(local.get(slug) ?? []), folder]);
  const unpublished: string[] = [];
  for (const folder of subfolders(OUTREACH_DIR)) {
    const slug = publishedSlug(folder);
    if (slug) addLocal(slug, folder);
    else unpublished.push(folder);
  }
  for (const folder of subfolders(DOWNLOADS_DIR)) addLocal(path.basename(folder), folder);

  const slugs = [...new Set([...inR2, ...local.keys()])].sort();
  console.log(`📦 ${inR2.size} video(s) in R2, ${local.size} with local copies, ${Object.keys(uploads).length} recorded on YouTube`);

  const yt = youtube({ version: 'v3', auth: await getOAuth2Client() });
  const failures: string[] = [];

  // 1. Upload whatever isn't on YouTube yet
  for (const slug of slugs.filter((s) => !uploads[s])) {
    const stage = path.join(CACHE_DIR, slug);
    let video = (local.get(slug) ?? []).map(localVideo).find(Boolean) ?? null;
    if (!video && !inR2.has(slug)) {
      failures.push(`${slug}: not on YouTube, and no video left locally or in R2`);
      continue;
    }
    console.log(`\n⬆️  ${slug} (from ${video ?? 'R2'})`);
    if (dryRun) continue;

    try {
      fs.mkdirSync(stage, { recursive: true });
      // Title, description, chapters and thumbnail come from R2 while it still has them
      if (inR2.has(slug)) {
        rclone('copy', `${R2}/${slug}`, stage, ...SIDECARS.flatMap((f) => ['--include', f]));
        if (!video) {
          video = path.join(stage, 'video.mp4');
          rclone('copyto', `${R2}/${slug}/video.mp4`, video);
        }
      }
      const read = (name: string) => {
        const file = path.join(stage, name);
        return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '';
      };
      // YouTube rejects < and > in titles and descriptions
      const clean = (s: string) => s.replace(/[<>]/g, '');
      const title = clean(read('title.txt') || resolveVideo(slug).title).slice(0, 100);
      const chapters = parseChaptersFromVtt(path.join(stage, 'chapters.vtt'));
      const description = clean(read('summary.md') + chapters).slice(0, 5000);

      const res = await yt.videos.insert({
        part: ['snippet', 'status'],
        requestBody: {
          snippet: { title, description, categoryId: '28' },
          status: { privacyStatus: 'private', selfDeclaredMadeForKids: false },
        },
        media: { body: fs.createReadStream(video!) },
      });
      uploads[slug] = res.data.id!;
      saveUploads();
      console.log(`✅ https://youtu.be/${res.data.id}`);

      const thumbnail = path.join(stage, 'thumbnail.png');
      if (fs.existsSync(thumbnail)) {
        try {
          await yt.thumbnails.set({ videoId: res.data.id!, media: { body: fs.createReadStream(thumbnail) } });
        } catch (err) {
          console.warn(`⚠️  Thumbnail not set: ${(err as Error).message}`);
        }
      }
    } catch (err) {
      const { message } = err as Error;
      failures.push(`${slug}: upload failed: ${message}`);
      // No point hammering the API once the daily quota is gone
      if (/quota|exceeded the number/i.test(message)) break;
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
  }

  // 2. Delete local copies, but only of videos YouTube confirms it has in full
  const candidates = [...local.keys()].filter((slug) => uploads[slug]);
  const remoteVideos = new Map<string, youtube_v3.Schema$Video>();
  for (let i = 0; i < candidates.length; i += 50) {
    const res = await yt.videos.list({
      part: ['status', 'contentDetails'],
      id: candidates.slice(i, i + 50).map((slug) => uploads[slug]),
    });
    for (const item of res.data.items ?? []) remoteVideos.set(item.id!, item);
  }

  let freed = 0;
  let waiting = 0;
  for (const slug of candidates) {
    const id = uploads[slug];
    const item = remoteVideos.get(id);
    const state = item?.status?.uploadStatus;
    if (!item) {
      failures.push(`${slug}: https://youtu.be/${id} is not on the channel any more; local copy kept`);
      continue;
    }
    if (state === 'failed' || state === 'rejected') {
      failures.push(`${slug}: YouTube ${state} https://youtu.be/${id}; local copy kept, will re-upload next run`);
      if (!dryRun) {
        delete uploads[slug];
        saveUploads();
      }
      continue;
    }
    if (state !== 'processed') {
      console.log(`⏳ ${slug}: YouTube is still processing it; will delete on a later run`);
      waiting++;
      continue;
    }

    for (const folder of local.get(slug)!) {
      const video = localVideo(folder);
      const onYouTube = isoSeconds(item.contentDetails!.duration!);
      if (video && !(Math.abs(duration(video) - onYouTube) <= 2)) {
        failures.push(`${slug}: ${video} is ${duration(video).toFixed(0)}s but YouTube has ${onYouTube}s; kept`);
        continue;
      }
      const size = folderSize(folder);
      console.log(`🗑️  ${dryRun ? 'Would delete' : 'Deleting'} ${folder} (${(size / 1e6).toFixed(0)} MB)`);
      if (!dryRun) fs.rmSync(folder, { recursive: true });
      freed += size;
    }
  }

  if (unpublished.length) {
    console.log(`\nLeft alone (no record of being published): ${unpublished.map((f) => path.basename(f)).join(', ')}`);
  }
  console.log(`\n${dryRun ? 'Would free' : 'Freed'} ${(freed / 1e6).toFixed(0)} MB. ${waiting} still processing.`);
  if (failures.length) {
    console.error(`\n❌ ${failures.length} problem(s):\n- ${failures.join('\n- ')}`);
    process.exit(1);
  }
}

main().catch((err: Error) => {
  console.error('\nFatal error:', err.message);
  process.exit(1);
});
