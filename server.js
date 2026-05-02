// VantageHunter 24/7 Signal Server
// Uses ONLY built-in Node.js modules — no npm packages needed
const https = require("https");
const http  = require("http");
const qs    = require("querystring");

const PUSHOVER_TOKEN = process.env.PUSHOVER_TOKEN || "";
const PUSHOVER_USER  = process.env.PUSHOVER_USER  || "";
const ALPACA_KEY     = process.env.ALPACA_KEY     || "";
const ALPACA_SECRET  = process.env.ALPACA_SECRET  || "";

const SYMBOLS = [
  { code:"frxXAUUSD", label:"XAU/USD", minSL:80,  pipMul:10,    source:"deriv"  },
  { code:"frxEURUSD", label:"EUR/USD", minSL:8,   pipMul:10000, source:"deriv"  },
  { code:"frxGBPUSD", label:"GBP/USD", minSL:10,  pipMul:10000, source:"deriv"  },
  { code:"TSLA",      label:"Tesla",   minSL:10,  pipMul:100,   source:"alpaca" },
  { code:"NVDA",      label:"NVIDIA",  minSL:10,  pipMul:100,   source:"alpaca" },
  { code:"SPY",       label:"SPY",     minSL:10,  pipMul:100,   source:"alpaca" },
];

const candleStore = {};
const signalBuf   = {};
const lastNotif   = {};

function get(url, headers={}) {
  return new Promise((resolve) => {
    const u = new URL(url);
    https.get({ hostname:u.hostname, path:u.pathname+u.search, headers }, res => {
      let d = "";
      res.on("data", c => d += c);
      res.on("end", () => { try { resolve(JSON.parse(d)); } catch { resolve({}); } });
    }).on("error", () => resolve({}));
  });
}

function push(title, message, priority=0) {
  if (!PUSHOVER_TOKEN || !PUSHOVER_USER) { console.log("[PUSH SKIP] No keys"); return Promise.resolve(); }
  return new Promise(resolve => {
    const body = qs.stringify({ token:PUSHOVER_TOKEN, user:PUSHOVER_USER, title, message, priority:String(priority), sound:priority>=1?"siren":"pushover" });
    const req = https.request({ hostname:"api.pushover.net", path:"/1/messages.json", method:"POST", headers:{"Content-Type":"application/x-www-form-urlencoded","Content-Length":Buffer.byteLength(body)} }, res => {
      let d=""; res.on("data",c=>d+=c); res.on("end",()=>{ try{const j=JSON.parse(d);console.log("[PUSH]",j.status===1?"OK":"FAIL",title);}catch{} resolve(); });
    });
    req.on("error",e=>{console.error("[PUSH ERR]",e.message);resolve();}); req.write(body); req.end();
  });
}

function detectBias(c) {
  if(c.length<20) return "NEUTRAL";
  const H=[], L=[];
  for(let i=3;i<c.length-3;i++){
    if([1,2,3].every(d=>c[i].h>c[i-d].h&&c[i].h>c[i+d].h)) H.push(c[i].h);
    if([1,2,3].every(d=>c[i].l<c[i-d].l&&c[i].l<c[i+d].l)) L.push(c[i].l);
  }
  if(H.length>=2&&L.length>=2){
    if(H[H.length-1]>H[H.length-2]&&L[L.length-1]>L[L.length-2]) return "BULLISH";
    if(H[H.length-1]<H[H.length-2]&&L[L.length-1]<L[L.length-2]) return "BEARISH";
  }
  const n=Math.min(c.length,50), ma=c.slice(-n).reduce((s,x)=>s+x.c,0)/n;
  return c[c.length-1].c>ma?"BULLISH":"BEARISH";
}

function findOBs(c) {
  const obs=[];
  for(let i=2;i<c.length-2;i++){
    const body=Math.abs(c[i].c-c[i].o), range=(c[i].h-c[i].l)||0.0001;
    const next=c.slice(i+1,Math.min(i+5,c.length));
    const impUp=next.reduce((s,x)=>s+(x.c>x.o?Math.abs(x.c-x.o):0),0);
    const impDn=next.reduce((s,x)=>s+(x.c<x.o?Math.abs(x.c-x.o):0),0);
    if(c[i].c<c[i].o&&impUp>body*1.2&&body/range>0.35){
      const mit=c.slice(i+2).some(x=>x.l<=c[i].l+(c[i].h-c[i].l)*0.1);
      obs.push({type:"bull",h:c[i].h,l:c[i].l,mid:(c[i].h+c[i].l)/2,fresh:!mit});
    }
    if(c[i].c>c[i].o&&impDn>body*1.2&&body/range>0.35){
      const mit=c.slice(i+2).some(x=>x.h>=c[i].h-(c[i].h-c[i].l)*0.1);
      obs.push({type:"bear",h:c[i].h,l:c[i].l,mid:(c[i].h+c[i].l)/2,fresh:!mit});
    }
  }
  return obs.slice(-8);
}

function findConf(c,dir) {
  if(c.length<3) return null;
  const c0=c[c.length-1],c1=c[c.length-2];
  const body=Math.abs(c0.c-c0.o),range=(c0.h-c0.l)||0.0001;
  if(dir==="bull"){
    if(c0.c>c0.o&&c1.c<c1.o&&c0.c>c1.o) return "Bullish Engulfing";
    if(c0.c>c0.o&&body/range>0.70) return "Bullish Displacement";
    const lw=Math.min(c0.o,c0.c)-c0.l; if(lw>body*2&&lw/range>0.5) return "Hammer";
  } else {
    if(c0.c<c0.o&&c1.c>c1.o&&c0.c<c1.o) return "Bearish Engulfing";
    if(c0.c<c0.o&&body/range>0.70) return "Bearish Displacement";
    const uw=c0.h-Math.max(c0.o,c0.c); if(uw>body*2&&uw/range>0.5) return "Shooting Star";
  }
  return null;
}

function analyze(candles,sym) {
  if(candles.length<20) return null;
  const bias=detectBias(candles); if(bias==="NEUTRAL") return null;
  const vt=bias==="BULLISH"?"bull":"bear";
  const obs=findOBs(candles).filter(o=>o.fresh&&o.type===vt); if(!obs.length) return null;
  const cur=candles[candles.length-1].c;
  const ob=obs.sort((a,b)=>Math.abs(cur-a.mid)-Math.abs(cur-b.mid))[0];
  if(cur<ob.l||cur>ob.h) return null;
  const conf=findConf(candles,ob.type); if(!conf) return null;
  const bull=ob.type==="bull",pm=sym.pipMul||10000,minD=(sym.minSL||8)/pm,os=ob.h-ob.l;
  let en,sl;
  if(bull){en=ob.h;sl=ob.l-os*0.15;if(en-sl<minD)sl=en-minD;}
  else{en=ob.l;sl=ob.h+os*0.15;if(sl-en<minD)sl=en+minD;}
  const d=Math.abs(en-sl),tp1=bull?en+d*2:en-d*2,tp2=bull?en+d*3.5:en-d*3.5;
  const slp=Math.round(d*pm),tp1p=Math.round(Math.abs(tp1-en)*pm);
  const rr=slp?(tp1p/slp).toFixed(1):null; if(!rr||parseFloat(rr)<2) return null;
  return {dir:bull?"BUY":"SELL",en,sl,tp1,tp2,rr,conf,label:sym.label};
}

function onCandles(sym,candles) {
  const r=analyze(candles,sym);
  if(!signalBuf[sym.code]) signalBuf[sym.code]=[];
  if(!r){signalBuf[sym.code]=[];return;}
  signalBuf[sym.code]=[...signalBuf[sym.code].slice(-4),r.dir];
  const stable=signalBuf[sym.code].length>=5&&signalBuf[sym.code].every(d=>d===r.dir);
  if(!stable) return;
  const key=r.dir+"_"+r.en.toFixed(3);
  if(lastNotif[sym.code]===key) return;
  lastNotif[sym.code]=key;
  const title="CONFIRMED "+r.dir+" - "+r.label;
  const msg="Entry:"+r.en.toFixed(5)+" SL:"+r.sl.toFixed(5)+" T1:"+r.tp1.toFixed(5)+" R:R 1:"+r.rr+" "+r.conf;
  console.log("[SIGNAL]",title);
  push(title,msg,1);
}

async function fetchDeriv(sym) {
  try {
    const data=await get("https://api.deriv.com/api/v2/ticks_history?ticks_history="+sym.code+"&end=latest&count=200&style=candles&granularity=900");
    if(data.candles&&data.candles.length){
      const c=data.candles.map(x=>({o:+x.open,h:+x.high,l:+x.low,c:+x.close}));
      candleStore[sym.code]=c; onCandles(sym,c);
      console.log("[DERIV]",sym.label,c.length,"candles");
    } else { console.log("[DERIV]",sym.label,"no candles",JSON.stringify(data).slice(0,100)); }
  } catch(e){console.error("[DERIV ERR]",sym.label,e.message);}
}

async function fetchAlpaca(sym) {
  if(!ALPACA_KEY||!ALPACA_SECRET){console.log("[ALPACA] No keys");return;}
  try {
    const data=await get("https://data.alpaca.markets/v2/stocks/"+sym.code+"/bars?timeframe=15Min&limit=200&feed=iex",
      {"APCA-API-KEY-ID":ALPACA_KEY,"APCA-API-SECRET-KEY":ALPACA_SECRET});
    if(data.bars&&data.bars.length){
      const c=data.bars.map(b=>({o:b.o,h:b.h,l:b.l,c:b.c}));
      candleStore[sym.code]=c; onCandles(sym,c);
      console.log("[ALPACA]",sym.label,c.length,"candles");
    } else { console.log("[ALPACA]",sym.label,"no bars",JSON.stringify(data).slice(0,100)); }
  } catch(e){console.error("[ALPACA ERR]",sym.code,e.message);}
}

async function start() {
  console.log("=== VANTAGEHUNTER SERVER v3 ===");
  const deriv=SYMBOLS.filter(s=>s.source==="deriv");
  const alpaca=SYMBOLS.filter(s=>s.source==="alpaca");
  deriv.forEach(s=>{fetchDeriv(s);setInterval(()=>fetchDeriv(s),5*60*1000);});
  alpaca.forEach(s=>{fetchAlpaca(s);setInterval(()=>fetchAlpaca(s),60*1000);});
  await push("VantageHunter Online","Server started. Watching "+SYMBOLS.map(s=>s.label).join(", "),0);
  setInterval(()=>push("VantageHunter Heartbeat","Running. "+Object.keys(candleStore).length+" symbols active.",0),6*60*60*1000);
}

http.createServer((req,res)=>{
  res.writeHead(200,{"Content-Type":"application/json"});
  res.end(JSON.stringify({status:"running",uptime:Math.round(process.uptime())+"s",symbols:Object.keys(candleStore).length}));
}).listen(process.env.PORT||3000,()=>{console.log("[HTTP] Listening on port",process.env.PORT||3000);start();});
