---
name: publish-loom
description: Publish a freshly recorded Loom outreach video. Asks the user which exact recording in ~/Videos to use (never assumes the newest), moves it into a new folder under ~/Videos/Loom Outreach, renames it raw.mp4 (keeping its mistakes file), cuts out any mistakes the user gives ranges for, runs the Phantom processing pipeline, uploads the result to watch.hassandev.me, and reports the watch link plus any issues. Use when the user says they just recorded a video (or a Loom) and wants it processed, uploaded, or published.
---

# Publish a Loom outreach video

Follow these steps in order. Do not skip steps. Do not improvise other commands.
If any step says **STOP**, stop and tell the user what happened. Do not try to work around it.

## Inputs you need

1. **Folder name**: a short kebab-case name, for example `ai-automation-expert`.
2. **Video title**: the title shown on the website, for example `I will automate your real estate company for you.`

If the user did not give you both, ask for the missing one before doing anything else.
Convert the folder name to lowercase kebab-case (letters, numbers, and hyphens only).

A third input applies only when the recording has a mistakes file (see Step 1):

3. **Cut ranges**: the exact `START-END` time ranges to remove, for example `00:27-00:32`.

The user often dictates with speech-to-text, so names and commands may contain typos (for example "bleed" for "lead"). Use the exact commands below, not the user's spelling of them. If a folder name or title looks like a typo, confirm it with the user instead of guessing.

## Several videos in one request

The user may ask for several videos at once, usually identifying each by the clock time it was recorded ("the 1:18 pm one is website-blog-automation"). Do Steps 1 and 2 (and 2B) for every video first. Then do Steps 3 to 6 for ONE video at a time, never two at once (processing uses a lot of CPU). Write one combined report at the end (Step 7), with one block per video.

## Step 1: Find the new recording

Run:

```bash
ls -lt --time-style=+'%Y-%m-%d %H:%M' ~/Videos/*.mp4 ~/Videos/*.mkv ~/Videos/*.txt 2>/dev/null | head -10
```

- The newest recording is NOT necessarily the one the user means. Never assume the top file. OBS names files by date and time, for example `2026-10-18 14-05-13.mp4`.
- If there are no recordings: **STOP** and tell the user no recording was found in `~/Videos`.
- If the user already identified the exact recording (a full file name, or a clock time), pick the file whose name contains that time as `HH-MM` (24-hour, e.g. 1:18 pm is `13-18`). If more than one file matches that minute, or none, **STOP** and ask which one to use.
- Otherwise, **STOP and ask the user which exact video they mean**, even if only one recording looks new. Show a numbered list of the recordings from the listing above (file name, modified time, and size via `ls -lh`), newest first, and wait for them to pick one by number, name, or clock time. Do not continue until they answer.
- Only look at files directly inside `~/Videos`. Never take files from subfolders.
- Check the file is not still being recorded: `fuser ~/Videos/*.mp4 2>&1`. If it prints a process id for the file you picked, **STOP** and tell the user it is still recording.

Tell the user which file you picked (name and time).

Also look for a **mistakes file**: a `.txt` in `~/Videos` with the exact same name as the recording but ending in `.txt` (for example `2026-11-03 13-18-04.txt`). Match by file name only; ignore the date written inside it. It may not exist, which just means the video was recorded in one take.

```bash
cat "$HOME/Videos/<recording name without extension>.txt" 2>/dev/null
```

## Step 2: Create the project folder and move the recording

Set these values (replace the placeholders):

```bash
SRC="$HOME/Videos/<recording file name>"
DIR="$HOME/Videos/Loom Outreach/<folder-name>"
```

Then run:

```bash
test -e "$DIR" && echo "FOLDER EXISTS" || { mkdir "$DIR" && mv -n "$SRC" "$DIR/raw.mp4" && ls -la "$DIR"; }
```

- If it prints `FOLDER EXISTS`: **STOP** and ask the user for a different folder name. Never overwrite an existing folder.
- Otherwise the listing must show `raw.mp4`. Always quote paths: the `Loom Outreach` folder and the recording names contain spaces.
- If a mistakes file exists, move it into the folder too, as `mistakes.txt`:

```bash
mv -n "$HOME/Videos/<recording name without extension>.txt" "$DIR/mistakes.txt" && ls -la "$DIR"
```

## Step 2B: Cut out mistakes (only if the folder has `mistakes.txt`)

Skip this step if there is no `mistakes.txt`.

`mistakes.txt` only records the moment the user noticed each mistake (for example `Mistake #1: 00:30`). It is NOT a cut list. Never turn it into cuts yourself, and never widen, shift, or guess a range.

1. If the user already gave exact ranges for this video, use them. Otherwise show the user the marker lines from `mistakes.txt` and ask for the exact range to cut for each one, as `START-END` in `MM:SS` (or `HH:MM:SS`; fractions like `02:05.5` are allowed). Times are on the raw recording's timeline, i.e. as seen in a player on the original recording. **STOP and wait for the answer.** Do not run Step 3 until you have the ranges.
2. Each range must have the end after the start. If one is unclear (missing end, "around 0:30"), ask again.
3. Write the file with exactly the user's ranges, one per line, in the order given. Example for one range (use the real ranges):

```bash
printf '00:27-00:32\n' > "$DIR/cuts.txt" && cat "$DIR/cuts.txt"
```

   For several ranges, add one `\n`-terminated line per range in the same `printf`, for example `printf '00:27-00:32\n02:05-02:17\n' > "$DIR/cuts.txt"`.
4. Show the saved `cuts.txt` to the user. If the user typed the exact ranges in their own message, that counts as approval and you can continue. If you had to ask for or clarify the ranges, ask "Are these cuts correct?" and wait for a yes.

Phantom reads `cuts.txt` automatically in Step 3 (do not add any extra flag). The ranges are removed before encoding, and the description and chapters are generated from the cut video. If `cuts.txt` is edited later, re-running the same Phantom command redoes the affected steps by itself.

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
- If the folder has `cuts.txt`, `summary.md` must contain a line starting `Cuts (cuts.txt):` that lists the same ranges (`grep 'Cuts (cuts.txt)' summary.md`). If the run failed with a `cuts.txt line N:` error, the ranges were invalid: **STOP**, show the error, and ask the user for corrected ranges.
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
- Write down the duration (in seconds) of `final.mp4`. When cuts were applied, it should be shorter than the raw recording by at least the total length of the cut ranges (silence trimming removes more).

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

Reply with this, filled in (one block per video if there were several):

```
Published: <Watch URL>

- Title: <title>
- Folder: ~/Videos/Loom Outreach/<folder-name>
- Length: <mm:ss of final.mp4>
- Chapters: <count>
- Cuts: <ranges removed, or "none">
- UUID: <uuid> (needed if the video ever has to be deleted)

Issues:
- <each review flag, missing description, non-200 page status, or anything else unusual>
- or "None found."
```

## Rules

- Never delete anything: not `raw.mp4`, not `mistakes.txt`, not any other recording, not any uploaded video. Leave all the intermediate files in the project folder, including `cuts.txt`.
- Never create `cuts.txt` from `mistakes.txt`. Only write ranges the user gave you.
- Process and upload one video at a time, never two at once.
- Run each command once. If a step fails, stop and report. Do not retry with different flags.
- Do not run `watchhassandev upload` (the non-phantom version) or `watchhassandev delete`.
- Do not edit any code in this project or in Phantom Editor as part of this skill.
