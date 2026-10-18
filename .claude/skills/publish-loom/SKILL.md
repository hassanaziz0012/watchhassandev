---
name: publish-loom
description: Publish a freshly recorded Loom outreach video. Moves the newest recording from ~/Videos into a new folder under ~/Videos/Loom Outreach, renames it raw.mp4, runs the Phantom processing pipeline, uploads the result to watch.hassandev.me, and reports the watch link plus any issues. Use when the user says they just recorded a video (or a Loom) and wants it processed, uploaded, or published.
---

# Publish a Loom outreach video

Follow these steps in order. Do not skip steps. Do not improvise other commands.
If any step says **STOP**, stop and tell the user what happened. Do not try to work around it.

## Inputs you need

1. **Folder name**: a short kebab-case name, for example `ai-automation-expert`.
2. **Video title**: the title shown on the website, for example `I will automate your real estate company for you.`

If the user did not give you both, ask for the missing one before doing anything else.
Convert the folder name to lowercase kebab-case (letters, numbers, and hyphens only).

The user often dictates with speech-to-text, so names and commands may contain typos. Use the exact commands below, not the user's spelling of them.

## Step 1: Find the new recording

Run:

```bash
ls -lt --time-style=+'%Y-%m-%d %H:%M' ~/Videos/*.mp4 ~/Videos/*.mkv 2>/dev/null | head -5
```

- The newest file at the top is the recording. OBS names files by date and time, for example `2026-10-18 14-05-13.mp4`.
- If there are no files: **STOP** and tell the user no recording was found in `~/Videos`.
- If the top two files were both modified within a few minutes of each other, **STOP** and ask the user which one to use.
- Only look at files directly inside `~/Videos`. Never take files from subfolders.

Tell the user which file you picked (name and time).

## Step 2: Create the project folder and move the recording

Set these values (replace the placeholders):

```bash
SRC="$HOME/Videos/<recording file name>"
DIR="$HOME/Videos/Loom Outreach/<folder-name>"
```

Then run:

```bash
test -e "$DIR" && echo "FOLDER EXISTS" || { mkdir "$DIR" && mv "$SRC" "$DIR/raw.mp4" && ls -la "$DIR"; }
```

- If it prints `FOLDER EXISTS`: **STOP** and ask the user for a different folder name. Never overwrite an existing folder.
- Otherwise the listing must show `raw.mp4`. Always quote paths: the `Loom Outreach` folder and the recording names contain spaces.

## Step 3: Process the video

Run this from inside the project folder. It takes about 5 to 10 minutes, so run it in the background with a long timeout (at least 30 minutes) and wait for it to finish:

```bash
cd "$DIR" && phantom projects process --raw raw.mp4 -y > process.log 2>&1; echo "exit $?"
```

The command is `phantom projects process` (plural `projects`). The `-y` flag skips the confirmation prompt.

When it finishes, check the result:

```bash
cd "$DIR" && tail -c 3000 process.log | tr '\r' '\n' | grep -E "COMPLETED SUCCESSFULLY|ERROR|Error|Traceback|Total Execution" ; ls -la
```

- If the exit code is not `0`, or you do not see `COMPLETED SUCCESSFULLY`: **STOP**. Show the user the last 30 lines of `process.log`.
- The folder must now contain `final.mp4`, `metadata.json`, and `summary.md`.
- If the final video has a different name (for example `final-video.mp4`), rename it to `final.mp4`. If there is no final video at all: **STOP**.

## Step 4: Check the processing results

Run:

```bash
cd "$DIR" && python3 -c "
import json
m = json.load(open('metadata.json'))
print('description chars:', len(m.get('description', '')))
ts = m.get('timestamps', [])
print('chapters:', len(ts))
for t in ts: print(' ', t.get('timestamp'), t.get('topic'))
" && sed -n '/## Review flags/,/## Timing/p' summary.md && ffprobe -v error -show_entries format=duration -of csv=p=0 final.mp4
```

- If `chapters` is `0`: **STOP**. The upload needs chapters. Tell the user that metadata generation produced no timestamps.
- If the description is empty, note it as an issue but continue.
- Write down every line under `Review flags` (for example audio clicking at certain times). These are not blockers. You will report them at the end.
- Write down the duration (in seconds) of `final.mp4`.

## Step 5: Upload to watch.hassandev.me

Run this from the `watchhassandev` project directory. Put the title in double quotes. The `< /dev/null` stops the command from waiting for keyboard input.

```bash
cd /home/hassan/Desktop/programming/watchhassandev && watchhassandev uploadphantom "$DIR/final.mp4" --title "<Video title>" < /dev/null 2>&1 | tr '\r' '\n' | grep -E "Step [0-9]|✅|❌|rror|Successfully|Title:|UUID|Watch URL"
```

The command is `uploadphantom` (one word). This can take several minutes, so use a timeout of at least 30 minutes.

- You must see `Successfully uploaded to Cloudflare R2!` and a line starting with `📺 Watch URL:`. If you don't: **STOP** and show the user the output.
- Write down the **Watch URL** and the **UUID**.

## Step 6: Check the link

```bash
curl -s -o /dev/null -w "%{http_code}\n" "<Watch URL>"
```

- `200` means the page is live.
- Any other code is an issue. Report it, but do not re-upload unless the user asks.

## Step 7: Report to the user

Reply with this, filled in:

```
Published: <Watch URL>

- Title: <title>
- Folder: ~/Videos/Loom Outreach/<folder-name>
- Length: <mm:ss of final.mp4>
- Chapters: <count>
- UUID: <uuid> (needed if the video ever has to be deleted)

Issues:
- <each review flag, missing description, non-200 page status, or anything else unusual>
- or "None found."
```

## Rules

- Never delete anything: not `raw.mp4`, not any other recording, not any uploaded video. Leave all the intermediate files in the project folder.
- Run each command once. If a step fails, stop and report. Do not retry with different flags.
- Do not run `watchhassandev upload` (the non-phantom version) or `watchhassandev delete`.
- Do not edit any code in this project or in Phantom Editor as part of this skill.
