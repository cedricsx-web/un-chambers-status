// fetch-journal.cjs
// 1. Fetches journal via Puppeteer -> saves journal.json
// 2. Fetches UN News RSS -> saves 5 topics to Supabase
// Zero Claude API calls.

const { writeFileSync, mkdirSync, readFileSync } = require("fs");
const https = require("https");

const SB_URL = process.env.VITE_SUPABASE_URL || "";
const SB_KEY = process.env.VITE_SUPABASE_ANON_KEY || "";

const ROOM_TO_CHAMBER = {
  "general assembly hall":              "General Assembly Hall",
  "security council chamber":           "Security Council",
  "security council consultations room":"Security Council",
  "trusteeship council chamber":        "Trusteeship Council",
  "economic and social council chamber":"Economic and Social Council",
};
const ORGAN_TO_CHAMBER = {
  "general assembly":           "General Assembly Hall",
  "security council":           "Security Council",
  "trusteeship council":        "Trusteeship Council",
  "economic and social council":"Economic and Social Council",
};

function chamberForRoom(raw) {
  const l = (raw||"").toLowerCase();
  for (const [k,v] of Object.entries(ROOM_TO_CHAMBER)) { if (l.includes(k)) return v; }
  return null;
}
function chamberForOrgan(name) {
  const l = (name||"").toLowerCase();
  for (const [k,v] of Object.entries(ORGAN_TO_CHAMBER)) { if (l.includes(k)) return v; }
  return null;
}
function stripHtml(s) {
  return (s||"").replace(/<[^>]+>/g,"").replace(/&amp;/g,"&").replace(/&nbsp;/g," ").replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/\s+/g," ").trim();
}
function getText(f) {
  if (!f) return "";
  if (typeof f==="string") return stripHtml(f);
  return stripHtml((f.en||f.En||Object.values(f)[0]||"").toString());
}
function roomFromValue(r) {
  if (!r) return "";
  if (typeof r==="string") return stripHtml(r);
  if (Array.isArray(r)) { for (const x of r) { const v=roomFromValue(x); if (v) return v; } return ""; }
  if (typeof r==="object") {
    for (const k of ["value","name","title","roomName","label","description","en","En"]) {
      if (r[k]) { const v=roomFromValue(r[k]); if (v) return v; }
    }
  }
  return "";
}
function getRoom(item) {
  if (!item) return "";
  for (const k of ["rooms","room","roomName","venue","venues","location","locations","place"]) {
    const v=roomFromValue(item[k]);
    if (v) return v;
  }
  return "";
}
// Last resort: look through every text in the meeting for a known chamber name
function chamberFromAnyText(item) {
  let found=null;
  (function walk(o,depth){
    if (found||!o||depth>4) return;
    if (typeof o==="string") { found=chamberForRoom(stripHtml(o)); return; }
    if (typeof o==="object") { for (const k in o) { walk(o[k],depth+1); if (found) return; } }
  })(item,0);
  return found;
}
function fmtTime(t) {
  if (!t) return "TBD";
  const m=t.toString().match(/(\d{1,2}):(\d{2})/);
  if (!m) return t.toString().trim();
  let h=parseInt(m[1]); const min=m[2];
  const p=h>=12?"PM":"AM";
  if (h>12) h-=12; if (h===0) h=12;
  return h+":"+min+" "+p;
}
function todayInNewYork() {
  const parts=new Intl.DateTimeFormat("en-US",{timeZone:"America/New_York",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(new Date());
  const p={}; parts.forEach(function(x){p[x.type]=x.value;});
  return p.year+"-"+p.month+"-"+p.day;
}
function emptyChambers() {
  return [
    {room:"General Assembly Hall",meetings:[]},
    {room:"Security Council",meetings:[]},
    {room:"Trusteeship Council",meetings:[]},
    {room:"Economic and Social Council",meetings:[]},
  ];
}
function saveResult(dateStr,chambers,meetings,note) {
  mkdirSync("public",{recursive:true});
  writeFileSync("public/journal.json",JSON.stringify({
    date:dateStr,fetched_at:new Date().toISOString(),
    ny_date:todayInNewYork(),source:"journal-api.un.org",
    note:note||null,chambers:chambers,meetings:meetings,
  },null,2));
  console.log("Saved "+meetings.length+" meetings | "+(note||"ok"));
}
function parseAgendaItems(data) {
  const items=Array.isArray(data)?data:(data.items||data.agendaItems||data.program||[]);
  const out=[];
  items.forEach(function(item){
    const t=getText(item.description||item.title||item.text||item.name||item);
    if (t&&t.length>2) out.push(t);
  });
  return out;
}
let loggedKeys=false;
function parseJournalData(data,agendaById) {
  const allMeetings=[], chamberMap={};
  agendaById=agendaById||{};
  function add(ch,entry){if(!chamberMap[ch])chamberMap[ch]=[];chamberMap[ch].push(entry);}

  function processSubsidiary(groups) {
    if (!Array.isArray(groups)) return;
    groups.forEach(function(group){
      const organName=stripHtml(group.groupNameTitle||getText(group.name)||"");
      (group.sessions||[]).forEach(function(session){
        const sName=stripHtml(session.name||getText(session.title)||organName);
        const sNum=stripHtml(session.session||"");
        const bodyLabel=sNum?sName+", "+sNum:sName;
        const sTime=session.startTime||session.time||"";
        (session.meetings||[]).forEach(function(m,mIdx){
          if (m.cancelled||m.isCancelled) return;
          const num=getText(m.meetingNumber);
          const ttl=getText(m.title)||getText(m.name)||getText(m.subject);
          const rawTitle=num||ttl; if (!rawTitle) return;
          const agenda=agendaById[m.id]||[];
          const fullTitle=bodyLabel?bodyLabel+" -- "+rawTitle:rawTitle;
          const time=fmtTime((m.timeFrom||m.startTime||sTime||"").toString());
          const rawRoom=getRoom(m);
          const chamber=chamberForRoom(rawRoom)||chamberFromAnyText(m);
          console.log("  Room: "+(rawRoom||"(none)")+(chamber?" => "+chamber:"")+" | "+rawTitle);
          if (!rawRoom&&!loggedKeys) { loggedKeys=true; console.log("  (no room found; meeting fields: "+Object.keys(m).join(", ")+")"); }
          const isConsultation=(rawRoom&&rawRoom.toLowerCase().includes("consultations"))||(fullTitle&&fullTitle.toLowerCase().includes("consultations of the whole"));
          allMeetings.push({title:fullTitle,time,room:rawRoom||null});
          if (chamber) add(chamber,{time,title:fullTitle,agenda,id:m.id||null,isConsultation:isConsultation||false,origOrder:mIdx});
        });
      });
    });
  }

  function processOrgans(specialGroups) {
    if (!Array.isArray(specialGroups)) return;
    specialGroups.forEach(function(group){
      const organName=stripHtml(group.groupNameTitle||getText(group.name)||"");
      const chamber=chamberForOrgan(organName);
      (group.sessions||[]).forEach(function(session){
        const sTime=session.startTime||session.time||"";
        (session.meetings||[]).forEach(function(m){
          if (m.cancelled||m.isCancelled) return;
          const num=getText(m.meetingNumber);
          const ttl=getText(m.title)||getText(m.name)||getText(m.subject);
          const rawTitle=num||ttl; if (!rawTitle) return;
          const isClosed=!!(m.isClosed||m.closed||m.isPrivate);
          const shortTitle=rawTitle+(isClosed?" [Closed]":"");
          const time=fmtTime((m.timeFrom||m.startTime||sTime||"").toString());
          const rawRoom=getRoom(m);
          allMeetings.push({title:(organName?organName+" -- ":"")+shortTitle,time,room:rawRoom||null});
          if (chamber) add(chamber,{time,title:shortTitle,agenda:agendaById[m.id]||[],id:m.id||null});
        });
      });
    });
  }

  function processOther(section) {
    if (!section) return;
    const groups=Array.isArray(section)?section:(section.groups||[]);
    groups.forEach(function(group){
      const organName=stripHtml(group.groupNameTitle||getText(group.name)||"");
      (group.sessions||[]).forEach(function(session){
        const sName=stripHtml(session.name||getText(session.title)||organName);
        const sNum=stripHtml(session.session||"");
        const bodyLabel=sNum?sName+", "+sNum:sName;
        const sTime=session.startTime||session.time||"";
        (session.meetings||[]).forEach(function(m){
          if (m.cancelled||m.isCancelled) return;
          const num=getText(m.meetingNumber);
          const ttl=getText(m.title)||getText(m.name)||getText(m.subject);
          const rawTitle=num||ttl; if (!rawTitle) return;
          const fullTitle=bodyLabel?bodyLabel+" -- "+rawTitle:rawTitle;
          const time=fmtTime((m.timeFrom||m.startTime||sTime||"").toString());
          const rawRoom=getRoom(m);
          const isConsult=rawRoom&&rawRoom.toLowerCase().includes("consultations");
          allMeetings.push({title:fullTitle,time,room:rawRoom||null});
          // Map to chamber by room name (e.g. Trusteeship meetings in otherMeetings)
          const chamber=chamberForRoom(rawRoom);
          if (chamber) {
            if (!chamberMap[chamber]) chamberMap[chamber]=[];
            chamberMap[chamber].push({time,title:fullTitle,agenda:[],id:m.id||null,isConsultation:isConsult||false});
          }
        });
      });
    });
  }

  const om=data.officialMeetings||{};
  processSubsidiary(om.groups||[]);
  processOrgans(om.specialGroups||[]);
  processOther(data.informalMeetings||data.informalConsultations);
  processOther(data.otherMeetings);

  return {allMeetings,chamberMap};
}

// -- RSS topic generation (no AI) -------------------------------------
function fetchUrl(url) {
  return new Promise(function(resolve,reject){
    const mod = url.startsWith("https") ? https : require("http");
    const req = mod.get(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; UN-Briefing-Bot/1.0)",
        "Accept": "application/rss+xml, application/xml, text/xml, */*",
      },
      timeout: 15000,
    }, function(res) {
      // Follow redirects
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return fetchUrl(res.headers.location).then(resolve).catch(reject);
      }
      let body = "";
      res.on("data", function(c) { body += c; });
      res.on("end", function() { resolve(body); });
    });
    req.on("error", reject);
    req.on("timeout", function() { req.destroy(); reject(new Error("timeout")); });
  });
}

function parseRssItems(xml, max) {
  const items = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/g;
  let match;
  while ((match = itemRegex.exec(xml)) !== null && items.length < max) {
    const block = match[1];
    const title = stripHtml((block.match(/<title><!\[CDATA\[(.*?)\]\]><\/title>/s)||block.match(/<title>(.*?)<\/title>/s)||[])[1]||"");
    const desc  = stripHtml((block.match(/<description><!\[CDATA\[(.*?)\]\]><\/description>/s)||block.match(/<description>(.*?)<\/description>/s)||[])[1]||"");
    const link  = ((block.match(/<link>(.*?)<\/link>/s)||[])[1]||"").trim();
    if (title && title.length > 5) items.push({title, desc, link});
  }
  return items;
}

// Map news to SDG and UN entity
function mapToSdg(title, desc) {
  const text = (title+" "+desc).toLowerCase();
  if (text.includes("climate")||text.includes("environment")||text.includes("emission")) return {sdg:"SDG 13: Climate Action",entity:"UNEP"};
  if (text.includes("peace")||text.includes("security council")||text.includes("conflict")||text.includes("ceasefire")) return {sdg:"SDG 16: Peace, Justice and Strong Institutions",entity:"Security Council"};
  if (text.includes("food")||text.includes("hunger")||text.includes("famine")) return {sdg:"SDG 2: Zero Hunger",entity:"WFP"};
  if (text.includes("health")||text.includes("disease")||text.includes("pandemic")||text.includes("who ")) return {sdg:"SDG 3: Good Health and Well-being",entity:"WHO"};
  if (text.includes("refugee")||text.includes("displaced")||text.includes("asylum")) return {sdg:"SDG 10: Reduced Inequalities",entity:"UNHCR"};
  if (text.includes("women")||text.includes("gender")||text.includes("girl")) return {sdg:"SDG 5: Gender Equality",entity:"UN Women"};
  if (text.includes("child")||text.includes("youth")||text.includes("education")) return {sdg:"SDG 4: Quality Education",entity:"UNICEF"};
  if (text.includes("water")||text.includes("ocean")||text.includes("sea")) return {sdg:"SDG 14: Life Below Water",entity:"UNEP"};
  if (text.includes("poverty")||text.includes("economic")||text.includes("development")) return {sdg:"SDG 1: No Poverty",entity:"UNDP"};
  if (text.includes("human rights")||text.includes("rights")) return {sdg:"SDG 16: Peace, Justice and Strong Institutions",entity:"OHCHR"};
  if (text.includes("nuclear")||text.includes("disarmament")||text.includes("weapon")) return {sdg:"SDG 16: Peace, Justice and Strong Institutions",entity:"IAEA"};
  if (text.includes("migrant")||text.includes("migration")) return {sdg:"SDG 10: Reduced Inequalities",entity:"IOM"};
  if (text.includes("trade")||text.includes("economy")||text.includes("finance")) return {sdg:"SDG 8: Decent Work and Economic Growth",entity:"UNCTAD"};
  return {sdg:"SDG 17: Partnerships for the Goals",entity:"UN Secretariat"};
}

function mapToTag(title, desc) {
  const text=(title+" "+desc).toLowerCase();
  if (text.includes("security council")||text.includes("general assembly")||text.includes("meeting")) return "UN Meeting";
  if (text.includes("international day")) return "International Day";
  if (text.includes("crisis")||text.includes("emergency")||text.includes("war")) return "Global Crisis";
  if (text.includes("diplomat")||text.includes("agreement")||text.includes("treaty")) return "Diplomacy";
  return "Humanitarian";
}

async function generateTopicsFromRss(meetings, dateStr) {
  const RSS_FEEDS = [
    "https://news.un.org/feed/subscribe/en/news/all/rss.xml",
    "https://www.un.org/press/en/rss.xml",
  ];

  let items = [];

  for (const feed of RSS_FEEDS) {
    try {
      console.log("Fetching RSS: "+feed);
      const xml = await fetchUrl(feed);
      const parsed = parseRssItems(xml, 10);
      if (parsed.length > 0) {
        console.log("Got "+parsed.length+" RSS items from "+feed);
        items = parsed;
        break;
      }
    } catch(e) {
      console.log("RSS fetch failed ("+feed+"): "+e.message);
    }
  }

  // If RSS failed, fall back to meeting-based topics
  if (items.length === 0) {
    console.log("RSS unavailable - generating topics from meetings list");
    items = meetings.slice(0,5).map(function(m){
      return {title:m, desc:m, link:""};
    });
  }

  // Take top 5 unique items
  const selected = items.slice(0,5);

  // Build topic objects
  const topics = selected.map(function(item) {
    const {sdg, entity} = mapToSdg(item.title, item.desc);
    const tag = mapToTag(item.title, item.desc);
    // Trim description to ~100 words for detail field
    const words = item.desc.split(/\s+/).filter(Boolean);
    const detail = words.slice(0,80).join(" ")+(words.length>80?"...":"");
    // Create 3 bullet points from the description
    const sentences = item.desc.split(/\.\s+/).filter(function(s){return s.length>20;}).slice(0,4);
    const bullets = sentences.length >= 2
      ? sentences.slice(0,3).map(function(s){return s.trim().replace(/\.$/,"");})
      : ["See full story for details","Updated today at the United Nations","Follow developments at un.org/news"];

    return {
      title: item.title.length > 60 ? item.title.slice(0,57)+"..." : item.title,
      sdg,
      un_entity: entity,
      tag,
      bullets,
      detail: detail||item.title,
      link: item.link||null,
    };
  });

  return topics;
}

async function saveTopicsToSupabase(dateStr, topics) {
  if (!SB_URL||!SB_KEY) { console.log("No Supabase -- skipping"); return; }
  await fetch(SB_URL+"/rest/v1/daily_topics?date=eq."+dateStr,{
    method:"DELETE",
    headers:{"apikey":SB_KEY,"Authorization":"Bearer "+SB_KEY},
  });
  const res=await fetch(SB_URL+"/rest/v1/daily_topics",{
    method:"POST",
    headers:{"Content-Type":"application/json","apikey":SB_KEY,"Authorization":"Bearer "+SB_KEY,"Prefer":"return=minimal"},
    body:JSON.stringify({date:dateStr,topics:JSON.stringify(topics)}),
  });
  if (res.ok) console.log("Topics saved to Supabase for "+dateStr);
  else { const t=await res.text(); console.log("Supabase save failed: "+t); }
}


// -- Scrape UN observances list ---------------------------
async function scrapeObservances() {
  const MONTHS={"january":"01","february":"02","march":"03","april":"04","may":"05","june":"06","july":"07","august":"08","september":"09","october":"10","november":"11","december":"12"};
  const MON3={"jan":"01","feb":"02","mar":"03","apr":"04","may":"05","jun":"06","jul":"07","aug":"08","sep":"09","oct":"10","nov":"11","dec":"12"};
  try {
    console.log("Scraping UN observances list...");
    const html = await fetchUrl("https://www.un.org/en/observances/list-days-weeks");
    const observances = [];
    // Parse links with pattern: [Name](url) ... DD Mon
    const linkRe = /\[([^\]]+)\]\((https?:\/\/[^)]+)\)[^\n]*\n+\s*(\d{2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)/gi;
    let m;
    while ((m = linkRe.exec(html)) !== null) {
      const name = m[1].trim().replace(/\s+/g,' ');
      const url  = m[2].trim();
      const day  = m[3];
      const mon  = MON3[(m[4]||"").toLowerCase()]||"00";
      if(mon!=="00"&&day&&name&&url) {
        observances.push({month_day:mon+"-"+day, name, url});
      }
    }
    console.log("Parsed "+observances.length+" observances from UN page");
    return observances;
  } catch(e) {
    console.log("Observances scrape failed:", e.message);
    return [];
  }
}

async function updateObservancesInSupabase(observances) {
  if(!SB_URL||!SB_KEY||!observances.length) return;
  // Upsert each observance
  let updated=0;
  for(const obs of observances) {
    try {
      const r = await fetch(SB_URL+"/rest/v1/observances?on_conflict=month_day,name",{
        method:"POST",
        headers:{"Content-Type":"application/json","apikey":SB_KEY,"Authorization":"Bearer "+SB_KEY,"Prefer":"resolution=merge-duplicates,return=minimal"},
        body:JSON.stringify(obs)
      });
      if(r.ok) updated++;
    } catch(e){}
  }
  console.log("Updated "+updated+"/"+observances.length+" observances in Supabase");
}

// -- Days with no meetings (holidays, recess) -------------------------
// Counts every meeting in all sections, whatever the parser makes of it
function countRaw(o) {
  const c={total:0,active:0};
  (function walk(x){
    if (!x||typeof x!=="object") return;
    if (Array.isArray(x)) { x.forEach(walk); return; }
    for (const k in x) {
      if (k==="meetings"&&Array.isArray(x[k])) {
        x[k].forEach(function(m){ c.total++; if (!(m.cancelled||m.isCancelled)) c.active++; });
      } else walk(x[k]);
    }
  })(o);
  return c;
}
// Ask the UN Journal API directly. Returns the data, or null if anything is off.
async function askApi(dateStr) {
  const u="https://journal-api.un.org/api/v2/meetings/all/"+dateStr;
  try {
    const res=await fetch(u,{headers:{"Accept":"application/json"},signal:AbortSignal.timeout(20000)});
    const text=await res.text();
    console.log("API check "+u+" -> "+res.status+" ("+text.length+"b)");
    if (!res.ok) return null;
    const o=JSON.parse(text);
    return (o&&o.officialMeetings)?{data:o,url:u}:null;
  } catch(e) { console.log("API check failed: "+e.message); return null; }
}
function alreadyHaveMeetings(dateStr) {
  try {
    const j=JSON.parse(readFileSync("public/journal.json","utf8"));
    return j.date===dateStr&&(j.meetings||[]).length>0;
  } catch(e) { return false; }
}

// Parse, save journal.json, then update topics. Sets exitCode 1 on failure.
async function finish(dateStr,journalData,journalUrl,agendaById,confirmedEmpty) {
  const result=parseJournalData(journalData,agendaById);
  const chamberMap=result.chamberMap;

  console.log("Chambers:");
  ["General Assembly Hall","Security Council","Trusteeship Council","Economic and Social Council"].forEach(function(c){
    const ms=chamberMap[c]||[];
    if (ms.length>0) ms.forEach(function(m){console.log("  "+c+": "+m.time+" -- "+m.title);});
    else console.log("  "+c+": none");
  });

  const seen={}, titles=[];
  result.allMeetings.forEach(function(m){
    if (m.title&&m.title.length>3&&!seen[m.title]){seen[m.title]=true;titles.push(m.title);}
  });
  const finalTitles=titles.slice(0,30);
  console.log("Total meetings: "+finalTitles.length);

  const chambers=["General Assembly Hall","Security Council","Trusteeship Council","Economic and Social Council"]
    .map(function(name){
      const ms=chamberMap[name]||[];
      return {room:name,meetings:ms.map(function(m){return {time:m.time,title:m.title,agenda:m.agenda||[],id:m.id||null,isConsultation:m.isConsultation||false,origOrder:m.origOrder||0};})};
    });

  if (finalTitles.length===0&&!confirmedEmpty) {
    console.error("FAILED: data found at "+journalUrl+" but 0 meetings parsed. journal.json left unchanged.");
    process.exitCode=1; return;
  }
  saveResult(dateStr,chambers,finalTitles,finalTitles.length===0?"No meetings today":"Live from "+journalUrl+" -- "+finalTitles.length+" meetings");

  // Update observances from UN website (weekly on Mondays)
  const today_dow = new Date().toLocaleDateString("en-US",{timeZone:"America/New_York",weekday:"long"});
  if(today_dow==="Monday") {
    try {
      const obs = await scrapeObservances();
      if(obs.length>0) await updateObservancesInSupabase(obs);
    } catch(e){ console.log("Observances update failed:",e.message); }
  }

  // Generate topics from RSS (no API cost)
  try {
    const topics=await generateTopicsFromRss(finalTitles,dateStr);
    if (topics&&topics.length>0) {
      await saveTopicsToSupabase(dateStr,topics);
      console.log("Topics saved from RSS: "+topics.length);
      topics.forEach(function(t){console.log("  - "+t.title);});
    }
  } catch(e) { console.log("RSS topics failed: "+e.message); }
}

// -- Main -------------------------------------------------------------
async function main() {
  const dateStr=todayInNewYork();
  const dow=new Date(dateStr+"T12:00:00").toLocaleDateString("en-US",{timeZone:"America/New_York",weekday:"long"});
  console.log("NY date: "+dateStr+" ("+dow+")");
  if (dow==="Saturday"||dow==="Sunday") { saveResult(dateStr,emptyChambers(),[],"Weekend -- no meetings"); return; }

  // Quick way: no browser, just the API. The workflow runs this first and
  // only falls back to the slow browser way below if it fails.
  if (process.argv.includes("--quick")) {
    try {
      const got=await askApi(dateStr);
      if (!got) { console.error("Quick fetch failed"); process.exitCode=1; return; }
      const c=countRaw(got.data);
      const empty=c.active===0&&(c.total>0||!alreadyHaveMeetings(dateStr));
      await finish(dateStr,got.data,got.url,{},empty);
    } catch(e) { console.error("Quick fetch failed: "+e.message); process.exitCode=1; }
    return;
  }

  const puppeteer=require("puppeteer");
  const url="https://journal.un.org/en/new-york/all/"+dateStr;
  console.log("Opening: "+url);
  let browser;
  try {
    browser=await puppeteer.launch({
      headless:"new",
      args:["--no-sandbox","--disable-setuid-sandbox","--disable-dev-shm-usage","--disable-gpu"],
    });
    const page=await browser.newPage();
    await page.setUserAgent("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/122.0.0.0 Safari/537.36");
    await page.setExtraHTTPHeaders({"Accept-Language":"en-US,en;q=0.9"});

    let journalData=null, journalUrl=null;
    const agendaById={};
    const apiCalls=[];

    // Any JSON that has the journal shape counts, whatever URL it came from
    function looksLikeJournal(o){
      return !!(o&&typeof o==="object"&&!Array.isArray(o)&&(o.officialMeetings||o.informalMeetings||o.otherMeetings));
    }
    function countMeetings(o){
      let n=0;
      const om=(o&&o.officialMeetings)||{};
      [].concat(om.groups||[],om.specialGroups||[]).forEach(function(g){
        (g.sessions||[]).forEach(function(s){ n+=(s.meetings||[]).length; });
      });
      return n;
    }
    function takeJournal(parsed,src){
      if (!looksLikeJournal(parsed)) return false;
      if (journalData&&countMeetings(parsed)<=countMeetings(journalData)) return true;
      journalData=parsed; journalUrl=src;
      console.log("Captured journal data ("+countMeetings(parsed)+" official meetings) from "+src);
      return true;
    }

    page.on("response",async function(response){
      const rUrl=response.url();
      const type=response.request().resourceType();
      if (type!=="xhr"&&type!=="fetch") return;
      apiCalls.push(response.status()+" "+rUrl);
      try {
        const text=(await response.buffer()).toString("utf8").trim();
        if (!text.startsWith("{")&&!text.startsWith("[")) return;
        const parsed=JSON.parse(text);
        if (takeJournal(parsed,rUrl)) return;
        if (rUrl.includes("/agendatext")||rUrl.includes("/agenda")||rUrl.includes("/program")) {
          const idM=rUrl.match(/\/([a-f0-9-]{36})\//i)||rUrl.match(/\/([a-f0-9-]{36})$/i);
          const id=idM?idM[1]:null;
          const items=parseAgendaItems(parsed);
          if (id&&items.length>0) { agendaById[id]=items; console.log("Agenda "+id.slice(0,8)+": "+items.join(" | ")); }
        }
      } catch(e){}
    });

    // Open the page, up to 2 tries, then wait up to 30s for the data
    for (let attempt=1; attempt<=2&&!journalData; attempt++) {
      try {
        await page.goto(url,{waitUntil:"networkidle2",timeout:60000});
      } catch(e){ console.log("Page load try "+attempt+": "+e.message); }
      console.log("Landed on: "+page.url());
      for (let i=0;i<30&&!journalData;i++) await new Promise(function(r){setTimeout(r,1000);});
    }

    // Fallback: ask the API directly from inside the page
    if (!journalData) {
      console.log("Nothing captured from page traffic, trying the API directly");
      const candidates=[
        "https://journal-api.un.org/api/allnew/"+dateStr,
        "https://journal-api.un.org/api/allnew/"+dateStr+"/en",
        "https://journal-api.un.org/api/all/"+dateStr,
      ];
      for (const cUrl of candidates) {
        if (journalData) break;
        try {
          const r=await page.evaluate(async function(u){
            const res=await fetch(u,{headers:{"Accept":"application/json"}});
            return {status:res.status,text:await res.text()};
          },cUrl);
          console.log("Direct "+cUrl+" -> "+r.status+" ("+r.text.length+"b)");
          const t=(r.text||"").trim();
          if (t.startsWith("{")) takeJournal(JSON.parse(t),cUrl);
        } catch(e){ console.log("Direct "+cUrl+" failed: "+e.message); }
      }
    }

    if (!journalData) {
      console.log("Requests the page made ("+apiCalls.length+"):");
      apiCalls.slice(0,60).forEach(function(c){ console.log("  "+c); });
    }

    // Nothing found, or an empty day: check with the API itself
    let confirmedEmpty=false;
    if (!journalData||countRaw(journalData).active===0) {
      const check=await askApi(dateStr);
      if (check) {
        journalData=check.data; journalUrl=check.url;
        const c=countRaw(check.data);
        // Never wipe out meetings already saved today unless they were cancelled
        confirmedEmpty=c.active===0&&(c.total>0||!alreadyHaveMeetings(dateStr));
      }
    }

    // Navigate to main organ meeting pages (SC + GA) to capture agenda
    if (journalData) {
      const sg=(journalData.officialMeetings||{}).specialGroups||[];
      for (const organKey of ["security council","general assembly"]) {
        for (const group of sg) {
          if ((group.groupNameTitle||"").toLowerCase().includes(organKey)) {
            for (const session of (group.sessions||[])) {
              for (const m of (session.meetings||[])) {
                if (m.id&&!m.isCancelled) {
                  try {
                    const mUrl="https://journal.un.org/en/meeting/Officials/"+m.id+"/"+dateStr;
                    console.log("Navigating to "+organKey+": "+mUrl);
                    await page.goto(mUrl,{waitUntil:"networkidle2",timeout:20000});
                    await new Promise(function(r){setTimeout(r,3000);});
                  } catch(e){ console.log("Nav error: "+e.message); }
                  break;
                }
              }
              break;
            }
            break;
          }
        }
      }
    }

    await browser.close();
    if (!journalData) {
      console.error("FAILED: no journal data found. journal.json left unchanged.");
      process.exitCode=1; return;
    }

    await finish(dateStr,journalData,journalUrl,agendaById,confirmedEmpty);

  } catch(err) {
    if (browser){try{await browser.close();}catch(e){}}
    console.error("FAILED: "+err.message+" -- journal.json left unchanged.");
    process.exitCode=1;
  }
}

// Exit at once: leftover news connections kept the script alive for 15 seconds
main().then(
  function(){ process.exit(process.exitCode||0); },
  function(e){ console.error("FAILED: "+e.message); process.exit(1); }
);
