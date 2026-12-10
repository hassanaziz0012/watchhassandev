---
name: upwork-job-finder
description: Find fresh, high-quality Upwork jobs - client hire rate 70%+, no hire, no interviews, no invites, recently posted. Opens Chrome and the Upwork search by itself. Default AI automation or dev gigs. Read-only. Use when Hassan asks to find Upwork jobs or run the job finder.
---

# Upwork Job Finder

Find the best Upwork jobs for Hassan (freelance AI full stack developer: Python, n8n/automation, AI agents and LLM APIs, web apps) and filter out the trash. Hassan applies himself. NEVER click Apply, Send proposal, Save job, or anything that submits or changes data. This skill only reads.

Follow the steps IN ORDER. Do not skip the filter announcement in Step 1.

## Tools you use

- Chrome tools (`mcp__claude-in-chrome__*`). If they are deferred, load them all in ONE `ToolSearch` call: `select:mcp__claude-in-chrome__tabs_context_mcp,mcp__claude-in-chrome__tabs_create_mcp,mcp__claude-in-chrome__navigate,mcp__claude-in-chrome__javascript_tool,mcp__claude-in-chrome__browser_batch,mcp__claude-in-chrome__computer`.
- Progress updates are ordinary short messages in the chat.
- Open your own tab. Hassan does not need to open Upwork or the extension sidebar first.

## Step 0: Start Chrome and open the search

1. Call `tabs_context_mcp` with `createIfEmpty: true`. If it works, Chrome is already connected: go to 3.
2. If Chrome is not connected, check that the desktop is logged in and the keyring is unlocked:
   `busctl --user get-property org.freedesktop.secrets /org/freedesktop/secrets/collection/login org.freedesktop.Secret.Collection Locked`
   - `b false`: start Chrome with `systemd-run --user --collect google-chrome-stable --profile-directory=Default`, wait about 10 seconds, and try `tabs_context_mcp` again.
   - `b true` or an error: do NOT start Chrome (its saved logins need the keyring). Ask Hassan to log in to the desktop. Never enter the password yourself.
3. Create a new tab and navigate to `https://www.upwork.com/nx/search/jobs/?q=automation&sort=recency`. If Hassan gave a search term, use it as `q` (for "any dev", use `q=full%20stack%20developer`). If Hassan pasted an Upwork search URL, use that instead so its filters are kept.
4. If the page shows a login screen or a CAPTCHA, stop and ask Hassan to handle it.

## Default filters (the user can override any of these in their message)

1. Category: AI automation gigs by default. Also accept general software development, web development, and mobile app development gigs if the user asks for them or says "any dev". If the user names a different niche, use that.
2. Client hire rate: 70% or higher.
3. Job activity: client has NOT hired anyone (no "Hires" count of 1 or more), "Interviewing" is 0, "Invites sent" is 0.
4. Posted recently: within the last 3 days (72 hours).
5. Client activity: client last viewed the job within the last 2 days, OR has not viewed it yet.
6. Search: `automation`, newest first, no extra page filters. If Hassan pastes a search URL, keep its filters exactly as they are.

## Step 1: Print the filters before searching

Send this to the user, filled in with the real values (defaults or the user's overrides), then continue without waiting:

```
Starting the Upwork search with these filters:
- Category: <AI automation / dev / user's niche>
- Client hire rate: <70>% or higher
- Job must have: no hire, 0 interviewing, 0 invites sent
- Posted within: <3 days>
- Client last viewed: within <2 days> or not yet viewed
- Search: <search term, or the filters from the pasted URL>
I will check each candidate job page, so this can take several minutes. I will send progress updates.
```

## Step 2: Collect job tiles from the search results

Run this with `javascript_tool` (action `javascript_exec`) on the Upwork tab. It starts a background loop and returns immediately. It copies the page's current filters, sorts newest first, and stops when a whole page is older than the age limit. Change `MAXH` only if the user changed the posted-within value (hours).

```js
window.__jobs={}; window.__log={page:0,done:false,err:null,stopped:null};
const MAXH=72;
const ageH=t=>{const m=(t||'').match(/^Posted (\d+) (minute|hour|day|week|month|quarter|year)s? ago/i); if(/^Posted yesterday/i.test(t||''))return 24; if(/^Posted (just now|today)/i.test(t||''))return 1; if(!m)return null; const n=+m[1]; return {minute:n/60,hour:n,day:n*24,week:n*168,month:n*720,quarter:n*2160,year:n*8760}[m[2].toLowerCase()];};
(async()=>{
 const p=new URLSearchParams(location.search);
 ['_modalInfo','from_recent_search','is_sts_vector_search_result','pageTitle'].forEach(k=>p.delete(k));
 p.set('per_page','50'); p.set('sort','recency');
 try{
  for(let n=1;n<=25;n++){
   p.set('page',n);
   const r=await fetch('/nx/search/jobs/?'+p.toString(),{credentials:'include'});
   if(!r.ok){window.__log.err='status '+r.status;break;}
   const d=new DOMParser().parseFromString(await r.text(),'text/html');
   const tiles=[...d.querySelectorAll('article.job-tile')];
   if(!tiles.length)break;
   window.__log.page=n; let known=0, old=0;
   tiles.forEach(a=>{
    const id=a.getAttribute('data-ev-job-uid'); const text=a.innerText.replace(/\s+/g,' ');
    const posted=(text.match(/Posted [^·]+?(?=·|Proposals)/)||[])[0]||null;
    const age=ageH(posted||'');
    if(age!==null){known++; if(age>MAXH)old++;}
    window.__jobs[id]={id,title:(a.querySelector('h2,h3')||{}).innerText||'',text:text.slice(0,1200),posted,age};
   });
   if(known>=5 && old===known){window.__log.stopped='page '+n+' all older than limit';break;}
   await new Promise(r=>setTimeout(r,500));
  }
 }catch(e){window.__log.err=String(e)}
 window.__log.done=true;
})(); 'started'
```

Then poll every ~20 seconds with `browser_batch` (two `computer` wait actions of 10 seconds, then a `javascript_tool` call returning `JSON.stringify({log:window.__log,n:Object.keys(window.__jobs).length})`) until `log.done` is true.

IMPORTANT: if the first page shows `sort=recency` did not order newest-first (page 1 has many tiles older than 3 days mixed with new ones), that is fine: the loop only stops when a full page is old. If `log.err` is set (for example status 403 or 429), wait 60 seconds and tell the user; do not hammer the site.

## Step 3: Pick candidates (recent + relevant)

Keep a job as a candidate if BOTH are true:

- Recent: `age` is not null and `age <= MAXH`, OR `age` is null (featured posts have no date; keep them but remember they are "date unknown").
- Relevant: matches the category regex below.

AI automation regex (default):
`/\b(ai|a\.i\.|n8n|llm|gpt|openai|claude|gemini|agentic|agents?|chatbot|rag|langchain|vapi|retell|voice|automation|automate|zapier|make\.com|workflow|scraping|scraper|python)\b/i`

Dev regex (use when the user wants software, web or mobile dev):
`/\b(web ?dev|website|full.?stack|front.?end|back.?end|react|next\.?js|node|django|flask|fastapi|python|typescript|javascript|saas|api|mobile app|ios|android|flutter|react native|swift|kotlin|app developer)\b/i`

Run it:

```js
const RE=/PASTE_REGEX_HERE/i;
window.__cand=Object.values(window.__jobs).filter(j=>(j.age===null||j.age<=72)&&RE.test(j.title+' '+j.text));
JSON.stringify({total:Object.keys(window.__jobs).length,cand:window.__cand.length,titles:window.__cand.map(j=>j.id.slice(-5)+':'+j.title.slice(0,40)).slice(0,20)})
```

The tool output is cut off at roughly 1000 characters, so print titles in small groups (10 or fewer per call). Then manually drop obviously irrelevant jobs by title (for example video editing, data entry, graphic design, pure marketing, appointment setting/cold calling, Microsoft Copilot consulting, training/tutoring) by removing their ids from `window.__cand`. Keep anything that is a real build job.

If `__cand` is empty, report that no fresh jobs matched and go to Step 6.

## Step 4: Check each candidate's job page (the real filter)

The job page shows the client's hire rate and the job activity. Use this exact code. The URL id format is `~02` + the id (for example id `2117436831571950694` becomes `/jobs/~022117436831571950694`). Do NOT drop the `02` prefix or you will get 404s.

```js
window.__det={}; window.__dlog={i:0,done:false,err:0};
(async()=>{
 const list=window.__cand;
 for(let k=0;k<list.length;k++){
  const j=list[k];
  try{
   const r=await fetch('/jobs/~02'+j.id,{credentials:'include'});
   if(!r.ok){window.__dlog.err++; if(r.status==429||r.status==403){await new Promise(r=>setTimeout(r,8000));} window.__dlog.i=k+1; continue;}
   const d=new DOMParser().parseFromString(await r.text(),'text/html');
   const x=d.body.innerText.replace(/\s+/g,' ');
   const i=x.indexOf('Activity on this job'), c=x.indexOf('About the client');
   window.__det[j.id]={act:i>=0?x.slice(i,c>i?c:i+900):null, cl:c>=0?x.slice(c,c+330):null, posted:(x.match(/Posted (yesterday|just now|\d+ \w+ ago)/)||[])[0]||null};
  }catch(e){window.__dlog.err++}
  window.__dlog.i=k+1;
  await new Promise(r=>setTimeout(r,700));
 }
 window.__dlog.done=true;
})(); 'started'
```

This runs about 20 to 25 jobs per minute. Poll the same way as Step 2 with `JSON.stringify(window.__dlog)`. Do not put more than about 10 wait actions of 10 seconds in one `browser_batch` (the call times out at 2 minutes). Send the user a short progress update every few minutes (for example "88 of 140 checked"). If `__dlog.err` grows quickly, stop and tell the user.

## Step 5: Apply the filters

```js
const MAXV=48; // "client last viewed" limit in hours
const viewH=t=>{
 if(/just now|moments? ago/i.test(t))return 0; if(/yesterday/i.test(t))return 24;
 if(/last week/i.test(t))return 168; if(/last month/i.test(t))return 720;
 const m=t.match(/(\d+)\s*(second|sec|minute|min|hour|hr|day|week|month|quarter|year)s? ago/i); if(!m)return null;
 return +m[1]*{second:1/3600,sec:1/3600,minute:1/60,min:1/60,hour:1,hr:1,day:24,week:168,month:720,quarter:2160,year:8760}[m[2].toLowerCase()];
};
const out=[], fail={hire:0,noact:0,unparsed:0,hired:0,interviewing:0,invites:0,viewed:0};
for(const j of window.__cand){
 const d=window.__det[j.id]; if(!d||!d.act||!d.cl){fail.noact++;continue;}
 const hr=+((d.cl.match(/(\d+)% hire rate/)||[])[1]??-1);
 if(hr<70){fail.hire++;continue;}
 const n=re=>{const m=d.act.match(re);return m?+m[1]:null};
 const hires=n(/Hires?\s*(?:\(|:)\s*(\d+)/i), intv=n(/Interview(?:s|ing)\s*(?:\(|:)\s*(\d+)/i), inv=n(/Invites(?: sent)?\s*(?:\(|:)\s*(\d+)/i);
 const seen=/Last viewed by client/i.test(d.act);
 const lv=(d.act.match(/Last viewed by client:?\s*(just now|moments? ago|yesterday|last (?:week|month)|\d+\s*[a-z]+ ago)/i)||[])[1]||null;
 // Fail closed: a value that cannot be read must never count as zero. Upwork may omit "Hires" when there are none.
 if(intv===null||inv===null||(seen&&(!lv||viewH(lv)===null))||(hires===null&&/Hires/i.test(d.act))){fail.unparsed++;continue;}
 if(hires>0){fail.hired++;continue;}
 if(intv>0){fail.interviewing++;continue;}
 if(inv>0){fail.invites++;continue;}
 if(lv&&viewH(lv)>MAXV){fail.viewed++;continue;}
 const posted=j.posted||d.posted; const dateKnown=j.age!==null;
 out.push({id:j.id,title:j.title,hr,posted:posted||'date unknown',dateKnown,age:j.age,lv:lv||'not yet',props:(d.act.match(/Proposals\s*(?:\(|:)\s*(Less than \d+|\d+ to \d+|\d+\+)/i)||[])[1]||'?',spent:(d.cl.match(/\$[\d.,KM]+ total spent/)||[])[0]||'spend not shown',rating:(j.text.match(/Rating is ([\d.]+) out/)||[])[1],pay:(j.text.match(/Hourly: \$[\d.]+ - \$[\d.]+|Fixed price[^$]*\$[\d,.]+|Est\. budget:\s*\$[\d,.]+/)||[])[0]||'no rate shown',clientKey:(d.cl.match(/\d+ jobs posted/)||[''])[0]+(d.cl.match(/\$[\d.,KM]+ total spent/)||[''])[0]});
}
window.__out=out.sort((a,b)=>(a.age??999)-(b.age??999));
JSON.stringify({passed:out.length,fail})
```

Notes:
- A missing hire rate (`-1`) fails (new client with no history). Keep it that way.
- The activity box reads like `Proposals(50+) Invites(1) Sent:1 ... Interviews(1) ... Hires(0) Last viewed by client:6 hours ago`. A hire, interview or invite count of 1 or more rejects the job.
- If `fail.unparsed` is above 0, or every job that passed the hire rate also passed every activity check, Upwork has probably changed its labels. Print one `act` string, fix the patterns, and re-run Step 5 before reporting anything.
- Jobs with unknown posted date (featured) that pass everything go in a separate "Date unknown" group in the results.
- If two passed jobs have the same `clientKey`, they are probably the same client posting twice: mention that.

Print results in small chunks (5 to 6 rows per call, short fields) because tool output is cut off at about 1000 characters. Get the full job id from `id` (the link is `https://www.upwork.com/jobs/~02` + id).

## Step 6: Report to the user

Give ONE final message with:

1. The filters actually used (one line).
2. A table of every job that passed, newest first: title (linked as `https://www.upwork.com/jobs/~02<id>`), posted, client last viewed, hire rate, client spent and rating, pay (hourly range or fixed budget), proposals count. Mark "50+" proposals as crowded.
3. A separate small "Date unknown (featured posts)" table if any.
4. One line of counts: how many jobs were scanned, how many were fresh and relevant, and how many were dropped for each reason (low hire rate, already hired, interviewing, invites, client inactive, unreadable page).
5. A short "Top picks" note: the 1 to 3 best fits for an AI full stack developer (fresh, strong client history, good pay, fewer proposals). Be brief and honest.
6. If fewer than 5 jobs passed, say so and OFFER (do not do it automatically) to widen the window to 4 to 7 days or re-run later today.

Do not paste the user's internal data (email, phone) anywhere. Do not apply to jobs. Offer to draft proposals only as a follow-up. For a job Hassan picks, they record a Loom for the proposal, and the `publish-loom` skill processes and uploads it to give the watch link to include.

## Common problems and fixes

- Job page returns 404: you forgot the `02` prefix (`/jobs/~02` + id).
- Tool says it failed or timed out: you awaited a long loop. Always start loops without awaiting (as in the code above) and poll `window.__log` or `window.__dlog`.
- Output ends with [TRUNCATED]: print fewer rows per call with shorter fields.
- Status 429 or 403: wait, slow down, tell the user. Never retry in a tight loop.
- `window.__jobs` is undefined: the page was reloaded or you navigated away. Re-run Step 2.
- Do not use curl or any non-browser method; the logged-in Chrome tab is the only way in.