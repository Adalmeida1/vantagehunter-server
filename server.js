// ─── VANTAGEHUNTER 24/7 SIGNAL SERVER ────────────────────────────────────────
const WebSocket = require("ws");
const https     = require("https");
const http      = require("http");
const qs        = require("querystring");

// ── CONFIG ────────────────────────────────────────────────────────────────────
const PUSHOVER_TOKEN = process.env.PUSHOVER_TOKEN || "aoitvhugv8ih9w543w2bbhfjb2dwzy";
const PUSHOVER_USER  = process.env.PUSHOVER_USER  || "ughuh4d1z58qj3fm7uyxy9c9kvdsad";
const ALPACA_KEY     = process.env.ALPACA_KEY     || "";
const ALPACA_SECRET  = process.env.ALPACA_SECRET  || "";

const DERIV_SYMBOLS = [
  { code: "frxXAUUSD", label: "XAU/USD", minSL: 80,  pipMul: 10   },
  { code: "frxEURUSD", label: "EUR/USD", minSL: 8,   pipMul: 10000 },
  { code: "frxGBPUSD", label: "GBP/USD", minSL: 10,  pipMul: 10000 },
];

const ALPACA_SYMBOLS = [
  { code: "TSLA", label: "Tesla",       minSL: 10, pipMul: 100 },
  { code: "NVDA", label: "NVIDIA",      minSL: 10, pipMul: 100 },
  { code: "SPY",  label: "S&P 500 ETF", minSL: 10, pipMul: 100 },
  { code: "QQQ",  label: "Nasdaq ETF",  minSL: 10, pipMul: 100 },
  { code: "AMD",  label: "AMD",         minSL: 10, pipMul: 100 },
];

const candleStore = {};
const signalBuf   = {};
const lastNotif   = {};

// ── PUSHOVER ──────────────────────────────────────────────────────────────────
function push(title, message, priority = 0) {
  return new Promise((resolve) => {
    const body = qs.stringify({
      token: PUSHOVER_TOKEN, user: PUSHOVER_USER,
      title, message, priority: String(priority),
      sound: priority >= 1 ? "siren" : "pushover",
    });
    const req = https.request({
      hostname: "api.pushover.net",
      path:     "/1/messages.json",
      method:   "POST",
      headers:  { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": body.length },
    }, res => {
      let data = "";
      res.on("data", d => data += d);
      res.on("end", () => {
        try { const j = JSON.parse(data); console.log("[PUSHOVER]", j.status === 1 ? "OK" : "FAIL", title); }
        catch {}
        resolve();
      });
    });
    req.on("error", e => { console.error("[PUSHOVER] Error:", e.message); resolve(); });
    req.write(body);
    req.end();
  });
}

// ── HTTP fetch helper ─────────────────────────────────────────────────────────
function httpGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const u   = new URL(url);
    const mod = u.protocol === "https:" ? https : http;
    const req = mod.request({ hostname: u.hostname, path: u.pathname + u.search, headers }, res => {
      let data = "";
      res.on("data", d => data += d);
      res.on("end", () => { try { resolve(JSON.parse(data)); } catch { resolve({}); } });
    });
    req.on("error", reject);
    req.end();
  });
}

// ── SIGNAL ENGINE ─────────────────────────────────────────────────────────────
function toPips(diff, pipMul) { return Math.round(Math.abs(diff) * pipMul); }

function detectBias(candles) {
  if (candles.length < 20) return "NEUTRAL";
  const highs = [], lows = [];
  for (let i = 3; i < candles.length - 3; i++) {
    if ([1,2,3].every(d => candles[i].high > candles[i-d].high && candles[i].high > candles[i+d].high)) highs.push(candles[i].high);
    if ([1,2,3].every(d => candles[i].low  < candles[i-d].low  && candles[i].low  < candles[i+d].low))  lows.push(candles[i].low);
  }
  if (highs.length >= 2 && lows.length >= 2) {
    const hh = highs[highs.length-1] > highs[highs.length-2];
    const hl = lows[lows.length-1]   > lows[lows.length-2];
    const ll = lows[lows.length-1]   < lows[lows.length-2];
    const lh = highs[highs.length-1] < highs[highs.length-2];
    if (hh && hl) return "BULLISH";
    if (ll && lh) return "BEARISH";
  }
  if (candles.length >= 50) {
    const ma50  = candles.slice(-50).reduce((s,c) => s+c.close, 0) / 50;
    const price = candles[candles.length-1].close;
    if (price > ma50) return "BULLISH";
    if (price < ma50) return "BEARISH";
  }
  return "NEUTRAL";
}

function findOrderBlocks(candles) {
  const obs = [], len = candles.length;
  for (let i = 2; i < len - 2; i++) {
    const c   = candles[i];
    const bull = c.close > c.open;
    const body  = Math.abs(c.close - c.open);
    const range = (c.high - c.low) || 0.0001;
    const next  = candles.slice(i+1, Math.min(i+5, len));
    const impUp   = next.reduce((s,x) => s+(x.close>x.open?Math.abs(x.close-x.open):0), 0);
    const impDown = next.reduce((s,x) => s+(x.close<x.open?Math.abs(x.close-x.open):0), 0);
    if (!bull && impUp   > body*1.2 && body/range > 0.35) {
      const mit = candles.slice(i+2,len).some(x => x.low  <= c.low + (c.high-c.low)*0.1);
      obs.push({ type:"bullish", high:c.high, low:c.low, mid:(c.high+c.low)/2, fresh:!mit });
    }
    if ( bull && impDown > body*1.2 && body/range > 0.35) {
      const mit = candles.slice(i+2,len).some(x => x.high >= c.high - (c.high-c.low)*0.1);
      obs.push({ type:"bearish", high:c.high, low:c.low, mid:(c.high+c.low)/2, fresh:!mit });
    }
  }
  return obs.slice(-8);
}

function findConfirmation(candles, dir) {
  if (candles.length < 3) return null;
  const c0 = candles[candles.length-1], c1 = candles[candles.length-2];
  const body0 = Math.abs(c0.close-c0.open), range0 = (c0.high-c0.low)||0.0001;
  if (dir === "bullish") {
    if (c0.close>c0.open && c1.close<c1.open && c0.close>c1.open) return "Bullish Engulfing";
    if (c0.close>c0.open && body0/range0>0.70) return "Bullish Displacement";
    const lw = Math.min(c0.open,c0.close)-c0.low;
    if (lw > body0*2 && lw/range0>0.5) return "Hammer";
  } else {
    if (c0.close<c0.open && c1.close>c1.open && c0.close<c1.open) return "Bearish Engulfing";
    if (c0.close<c0.open && body0/range0>0.70) return "Bearish Displacement";
    const uw = c0.high-Math.max(c0.open,c0.close);
    if (uw > body0*2 && uw/range0>0.5) return "Shooting Star";
  }
  return null;
}

function analyzeSignal(candles, sym) {
  if (candles.length < 20) return null;
  const bias = detectBias(candles);
  if (bias === "NEUTRAL") return null;
  const validType = bias === "BULLISH" ? "bullish" : "bearish";
  const freshOBs  = findOrderBlocks(candles).filter(ob => ob.fresh && ob.type === validType);
  if (!freshOBs.length) return null;
  const current = candles[candles.length-1].close;
  const bestOB  = freshOBs.sort((a,b) => Math.abs(current-a.mid)-Math.abs(current-b.mid))[0];
  const inZone  = current >= bestOB.low && current <= bestOB.high;
  if (!inZone) return null;
  const conf = findConfirmation(candles, bestOB.type);
  if (!conf) return null;
  const isBull   = bestOB.type === "bullish";
  const pipMul   = sym.pipMul || 10000;
  const minSLDist = (sym.minSL || 8) / pipMul;
  const obSize   = bestOB.high - bestOB.low;
  let entry, sl;
  if (isBull) {
    entry = bestOB.high;
    sl    = bestOB.low - obSize*0.15;
    if (entry-sl < minSLDist) sl = entry - minSLDist;
  } else {
    entry = bestOB.low;
    sl    = bestOB.high + obSize*0.15;
    if (sl-entry < minSLDist) sl = entry + minSLDist;
  }
  const slDist = Math.abs(entry-sl);
  const tp1 = isBull ? entry+slDist*2   : entry-slDist*2;
  const tp2 = isBull ? entry+slDist*3.5 : entry-slDist*3.5;
  const slPips  = toPips(slDist, pipMul);
  const tp1Pips = toPips(Math.abs(tp1-entry), pipMul);
  const rr1     = slPips ? (tp1Pips/slPips).toFixed(1) : null;
  if (!rr1 || parseFloat(rr1) < 2) return null;
  return { direction: isBull?"BUY":"SELL", bias, entry, sl, tp1, tp2, rr: rr1, conf };
}

function onNewCandle(sym, candles) {
  const result = analyzeSignal(candles, sym);
  const code   = sym.code;
  if (!signalBuf[code]) signalBuf[code] = [];
  if (!result) { signalBuf[code] = []; return; }
  signalBuf[code] = [...signalBuf[code].slice(-4), result.direction];
  const stable = signalBuf[code].length >= 5 && signalBuf[code].every(d => d === result.direction);
  if (!stable) return;
  const key = result.direction + "_" + result.entry.toFixed(3);
  if (lastNotif[code] === key) return;
  lastNotif[code] = key;
  const title   = "CONFIRMED " + result.direction + " — " + sym.label;
  const message = "Entry: " + result.entry.toFixed(5) +
    " | SL: " + result.sl.toFixed(5) +
    " | T1: " + result.tp1.toFixed(5) +
    " | T2: " + result.tp2.toFixed(5) +
    " | R:R 1:" + result.rr +
    " | " + result.conf;
  console.log("[SIGNAL FIRE]", title);
  push(title, message, 1);
}

// ── DERIV ─────────────────────────────────────────────────────────────────────
function connectDeriv(sym) {
  const ws = new WebSocket("wss://ws.derivws.com/websockets/v3?app_id=1089");
  if (!candleStore[sym.code]) candleStore[sym.code] = [];
  ws.on("open", () => {
    console.log("[DERIV] Connected:", sym.label);
    ws.send(JSON.stringify({ ticks_history: sym.code, end:"latest", count:200, style:"candles", granularity:900, subscribe:1 }));
  });
  ws.on("message", raw => {
    try {
      const d = JSON.parse(raw);
      if (d.msg_type === "candles" && d.candles) {
        candleStore[sym.code] = d.candles.map(c => ({ open:+c.open, high:+c.high, low:+c.low, close:+c.close, time:c.epoch }));
        console.log("[DERIV]", sym.label, candleStore[sym.code].length, "candles loaded");
      }
      if (d.msg_type === "ohlc" && d.ohlc) {
        const arr = candleStore[sym.code];
        const c   = { open:+d.ohlc.open, high:+d.ohlc.high, low:+d.ohlc.low, close:+d.ohlc.close, time:d.ohlc.epoch };
        if (arr.length && arr[arr.length-1].time === c.time) { arr[arr.length-1] = c; }
        else { arr.push(c); if (arr.length > 300) arr.shift(); onNewCandle(sym, arr); }
      }
    } catch {}
  });
  ws.on("close", () => { console.log("[DERIV] Reconnecting:", sym.label); setTimeout(() => connectDeriv(sym), 5000); });
  ws.on("error", e => console.error("[DERIV] Error:", sym.label, e.message));
}

// ── ALPACA ────────────────────────────────────────────────────────────────────
async function fetchAlpaca(sym) {
  if (!ALPACA_KEY || !ALPACA_SECRET) return;
  try {
    const data = await httpGet(
      "https://data.alpaca.markets/v2/stocks/" + sym.code + "/bars?timeframe=15Min&limit=200&feed=iex",
      { "APCA-API-KEY-ID": ALPACA_KEY, "APCA-API-SECRET-KEY": ALPACA_SECRET }
    );
    if (data.bars && data.bars.length) {
      const candles = data.bars.map(b => ({ open:b.o, high:b.h, low:b.l, close:b.c, time:new Date(b.t).getTime()/1000 }));
      candleStore[sym.code] = candles;
      onNewCandle(sym, candles);
      console.log("[ALPACA]", sym.label, candles.length, "candles analyzed");
    }
  } catch (e) { console.error("[ALPACA] Error:", sym.code, e.message); }
}

// ── START ─────────────────────────────────────────────────────────────────────
async function start() {
  console.log("=== VANTAGEHUNTER SERVER STARTED ===");
  await push("VantageHunter Server Online", "24/7 monitoring active. Watching " +
    [...DERIV_SYMBOLS,...ALPACA_SYMBOLS].map(s=>s.label).join(", "), 0);
  DERIV_SYMBOLS.forEach(sym => connectDeriv(sym));
  if (ALPACA_KEY && ALPACA_SECRET) {
    ALPACA_SYMBOLS.forEach(sym => { fetchAlpaca(sym); setInterval(() => fetchAlpaca(sym), 60000); });
  }
  setInterval(() => push("VantageHunter Heartbeat", "Server running. " + Object.keys(candleStore).length + " instruments monitored.", 0), 6*60*60*1000);
}

http.createServer((req, res) => {
  res.writeHead(200, {"Content-Type":"application/json"});
  res.end(JSON.stringify({ status:"running", uptime: Math.round(process.uptime())+"s", instruments: Object.keys(candleStore).length }));
}).listen(process.env.PORT || 3000, () => { console.log("[HTTP] Port", process.env.PORT || 3000); start(); });


// ── CONFIG — set as Railway environment variables ─────────────────────────────
const PUSHOVER_TOKEN = process.env.PUSHOVER_TOKEN || "aoitvhugv8ih9w543w2bbhfjb2dwzy";
const PUSHOVER_USER  = process.env.PUSHOVER_USER  || "ughuh4d1z58qj3fm7uyxy9c9kvdsad";
const ALPACA_KEY     = process.env.ALPACA_KEY     || "";
const ALPACA_SECRET  = process.env.ALPACA_SECRET  || "";

// Instruments to watch
const DERIV_SYMBOLS = [
  { code: "frxXAUUSD", label: "XAU/USD", minSL: 80,  pipMul: 10  },
  { code: "frxEURUSD", label: "EUR/USD", minSL: 8,   pipMul: 10000 },
  { code: "frxGBPUSD", label: "GBP/USD", minSL: 10,  pipMul: 10000 },
];

const ALPACA_SYMBOLS = [
  { code: "TSLA",  label: "Tesla",       minSL: 10, pipMul: 100 },
  { code: "NVDA",  label: "NVIDIA",      minSL: 10, pipMul: 100 },
  { code: "SPY",   label: "S&P 500 ETF", minSL: 10, pipMul: 100 },
  { code: "QQQ",   label: "Nasdaq ETF",  minSL: 10, pipMul: 100 },
  { code: "AMD",   label: "AMD",         minSL: 10, pipMul: 100 },
];

// ── STATE ─────────────────────────────────────────────────────────────────────
const candleStore   = {}; // { symbol: candle[] }
const signalBuf     = {}; // { symbol: { signal, count, dir }[] }
const lastNotif     = {}; // { symbol: signalKey } — prevent duplicate alerts
const activeSignals = {}; // { symbol: lockedSignal } — track accepted signals

// ── PUSHOVER ──────────────────────────────────────────────────────────────────
async function push(title, message, priority = 0) {
  try {
    const params = new URLSearchParams({
      token: PUSHOVER_TOKEN, user: PUSHOVER_USER,
      title, message, priority: String(priority),
      sound: priority >= 1 ? "siren" : "pushover",
    });
    const res = await fetch("https://api.pushover.net/1/messages.json", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString(),
    });
    const data = await res.json();
    if (data.status === 1) {
      console.log("[PUSHOVER] Sent:", title);
    } else {
      console.warn("[PUSHOVER] Failed:", data);
    }
  } catch (e) {
    console.error("[PUSHOVER] Error:", e.message);
  }
}

// ── SIGNAL ENGINE — same 5 rules as the app ──────────────────────────────────
function toPips(priceDiff, pipMul) {
  return Math.round(Math.abs(priceDiff) * pipMul);
}

function detectBias(candles) {
  if (candles.length < 20) return "NEUTRAL";
  const highs = [], lows = [];
  for (let i = 3; i < candles.length - 3; i++) {
    if ([1,2,3].every(d => candles[i].high > candles[i-d].high && candles[i].high > candles[i+d].high))
      highs.push(candles[i].high);
    if ([1,2,3].every(d => candles[i].low < candles[i-d].low && candles[i].low < candles[i+d].low))
      lows.push(candles[i].low);
  }
  if (highs.length >= 2 && lows.length >= 2) {
    const hh = highs[highs.length-1] > highs[highs.length-2];
    const hl = lows[lows.length-1]   > lows[lows.length-2];
    const ll = lows[lows.length-1]   < lows[lows.length-2];
    const lh = highs[highs.length-1] < highs[highs.length-2];
    if (hh && hl) return "BULLISH";
    if (ll && lh) return "BEARISH";
  }
  const ma50 = candles.length >= 50
    ? candles.slice(-50).reduce((s,c) => s+c.close, 0) / 50 : null;
  if (ma50) {
    const price = candles[candles.length-1].close;
    if (price > ma50) return "BULLISH";
    if (price < ma50) return "BEARISH";
  }
  return "NEUTRAL";
}

function findOrderBlocks(candles) {
  const obs = [];
  const len = candles.length;
  if (len < 6) return obs;
  for (let i = 2; i < len - 2; i++) {
    const c = candles[i];
    const isBull  = c.close > c.open;
    const body    = Math.abs(c.close - c.open);
    const nextSlice = candles.slice(i+1, Math.min(i+5, len));
    const impulseUp   = nextSlice.reduce((s,x) => s+(x.close>x.open?Math.abs(x.close-x.open):0), 0);
    const impulseDown = nextSlice.reduce((s,x) => s+(x.close<x.open?Math.abs(x.close-x.open):0), 0);
    const threshold = body * 1.2;
    if (!isBull && impulseUp > threshold && body/((c.high-c.low)||1) > 0.35) {
      const mitigated = candles.slice(i+2, len).some(x => x.low <= c.low + (c.high-c.low)*0.1);
      obs.push({ type:"bullish", high:c.high, low:c.low, mid:(c.high+c.low)/2, idx:i, fresh:!mitigated });
    }
    if (isBull && impulseDown > threshold && body/((c.high-c.low)||1) > 0.35) {
      const mitigated = candles.slice(i+2, len).some(x => x.high >= c.high - (c.high-c.low)*0.1);
      obs.push({ type:"bearish", high:c.high, low:c.low, mid:(c.high+c.low)/2, idx:i, fresh:!mitigated });
    }
  }
  return obs.slice(-8);
}

function findConfirmation(candles, direction) {
  if (candles.length < 3) return null;
  const c0 = candles[candles.length-1];
  const c1 = candles[candles.length-2];
  const body0 = Math.abs(c0.close - c0.open);
  const range0 = c0.high - c0.low || 0.0001;
  if (direction === "bullish") {
    if (c0.close > c0.open && c1.close < c1.open && c0.close > c1.open && c0.open <= c1.close)
      return "Bullish Engulfing";
    if (c0.close > c0.open && body0/range0 > 0.70)
      return "Bullish Displacement";
    const lw = Math.min(c0.open, c0.close) - c0.low;
    if (lw > body0*2 && lw/range0 > 0.5) return "Hammer";
  } else {
    if (c0.close < c0.open && c1.close > c1.open && c0.close < c1.open && c0.open >= c1.close)
      return "Bearish Engulfing";
    if (c0.close < c0.open && body0/range0 > 0.70)
      return "Bearish Displacement";
    const uw = c0.high - Math.max(c0.open, c0.close);
    if (uw > body0*2 && uw/range0 > 0.5) return "Shooting Star";
  }
  return null;
}

function analyzeSignal(candles, sym) {
  if (candles.length < 20) return null;

  const bias = detectBias(candles);
  if (bias === "NEUTRAL") return null;

  const validType = bias === "BULLISH" ? "bullish" : "bearish";
  const obs = findOrderBlocks(candles);
  const freshOBs = obs.filter(ob => ob.fresh && ob.type === validType);
  if (!freshOBs.length) return null;

  const current = candles[candles.length-1].close;
  const bestOB  = freshOBs.sort((a,b) => Math.abs(current-a.mid)-Math.abs(current-b.mid))[0];

  // Check if price is in zone
  const priceInOB = current >= bestOB.low && current <= bestOB.high;
  if (!priceInOB) return null; // only signal when price actually in zone

  // Check for confirmation candle
  const confCandle = findConfirmation(candles, bestOB.type);
  if (!confCandle) return null;

  // Calculate levels
  const isBull  = bestOB.type === "bullish";
  const pipMul  = sym.pipMul || 10000;
  const minSL   = sym.minSL  || 8;
  const obSize  = bestOB.high - bestOB.low;
  let entry, sl, tp1, tp2;

  if (isBull) {
    entry = bestOB.high;
    sl    = bestOB.low - obSize * 0.15;
    const minSLDist = minSL / pipMul;
    if ((entry - sl) < minSLDist) sl = entry - minSLDist;
    const d = entry - sl;
    tp1 = entry + d * 2;
    tp2 = entry + d * 3.5;
  } else {
    entry = bestOB.low;
    sl    = bestOB.high + obSize * 0.15;
    const minSLDist = minSL / pipMul;
    if ((sl - entry) < minSLDist) sl = entry + minSLDist;
    const d = sl - entry;
    tp1 = entry - d * 2;
    tp2 = entry - d * 3.5;
  }

  const slPips  = toPips(entry - sl, pipMul);
  const tp1Pips = toPips(tp1 - entry, pipMul);
  const rr1     = slPips ? (tp1Pips / slPips).toFixed(1) : null;
  if (!rr1 || parseFloat(rr1) < 2) return null; // R:R must be >= 1:2

  return {
    signal:    isBull ? "CONFIRMED BUY" : "CONFIRMED SELL",
    direction: isBull ? "BUY" : "SELL",
    bias, entry, sl, tp1, tp2, slPips, rr: rr1, confCandle,
    symbol: sym.label, code: sym.code,
  };
}

// ── PROCESS NEW CANDLE ────────────────────────────────────────────────────────
function processCandle(sym, candles) {
  const result = analyzeSignal(candles, sym);
  const code   = sym.code;

  if (!signalBuf[code]) signalBuf[code] = [];

  if (!result) {
    signalBuf[code] = [];
    return;
  }

  // Add to stability buffer — must hold 5 consecutive
  signalBuf[code] = [...signalBuf[code].slice(-4), result.direction];
  const stable = signalBuf[code].length >= 5 &&
                 signalBuf[code].every(d => d === result.direction);

  if (!stable) return;

  // Notify only once per setup
  const notifKey = result.direction + "_" + result.entry.toFixed(3);
  if (lastNotif[code] === notifKey) return;
  lastNotif[code] = notifKey;

  // FIRE THE NOTIFICATION
  const title   = result.signal + " — " + result.symbol;
  const message = [
    "Entry: "  + result.entry.toFixed(5),
    "SL: "     + result.sl.toFixed(5),
    "T1: "     + result.tp1.toFixed(5),
    "T2: "     + result.tp2.toFixed(5),
    "R:R 1:"   + result.rr,
    result.confCandle + " confirmed",
    "Open VantageHunter to accept",
  ].join(" | ");

  console.log("[SIGNAL]", title);
  push(title, message, 1); // priority 1 = siren sound
}

// ── DERIV WEBSOCKET ───────────────────────────────────────────────────────────
function connectDeriv(sym) {
  const ws = new WebSocket("wss://ws.derivws.com/websockets/v3?app_id=1089");
  candleStore[sym.code] = [];

  ws.on("open", () => {
    console.log("[DERIV] Connected:", sym.label);
    ws.send(JSON.stringify({
      ticks_history: sym.code, end: "latest", count: 200,
      style: "candles", granularity: 900, subscribe: 1, // 15min candles
    }));
  });

  ws.on("message", raw => {
    try {
      const d = JSON.parse(raw);
      if (d.msg_type === "candles" && d.candles) {
        candleStore[sym.code] = d.candles.map(c => ({
          open: parseFloat(c.open), high: parseFloat(c.high),
          low: parseFloat(c.low),  close: parseFloat(c.close),
          time: c.epoch,
        }));
        console.log("[DERIV]", sym.label, "loaded", candleStore[sym.code].length, "candles");
      }
      if (d.msg_type === "ohlc" && d.ohlc) {
        const candles = candleStore[sym.code];
        const ohlc = {
          open:  parseFloat(d.ohlc.open),
          high:  parseFloat(d.ohlc.high),
          low:   parseFloat(d.ohlc.low),
          close: parseFloat(d.ohlc.close),
          time:  d.ohlc.epoch,
        };
        // Update last candle or add new one
        if (candles.length && candles[candles.length-1].time === ohlc.time) {
          candles[candles.length-1] = ohlc;
        } else {
          candles.push(ohlc);
          if (candles.length > 300) candles.shift();
          // Analyze on each closed candle
          processCandle(sym, candles);
        }
      }
    } catch {}
  });

  ws.on("close", () => {
    console.log("[DERIV] Disconnected:", sym.label, "— reconnecting in 5s");
    setTimeout(() => connectDeriv(sym), 5000);
  });

  ws.on("error", e => console.error("[DERIV] Error:", sym.label, e.message));
}

// ── ALPACA POLLING ────────────────────────────────────────────────────────────
async function fetchAlpacaBars(sym) {
  if (!ALPACA_KEY || !ALPACA_SECRET) return;
  try {
    const headers = {
      "APCA-API-KEY-ID":     ALPACA_KEY,
      "APCA-API-SECRET-KEY": ALPACA_SECRET,
    };
    const url = "https://data.alpaca.markets/v2/stocks/" + sym.code +
                "/bars?timeframe=15Min&limit=200&feed=iex";
    const res  = await fetch(url, { headers });
    const data = await res.json();
    if (data.bars && data.bars.length) {
      const candles = data.bars.map(b => ({
        open:  b.o, high: b.h, low: b.l, close: b.c,
        time:  new Date(b.t).getTime() / 1000,
      }));
      candleStore[sym.code] = candles;
      processCandle(sym, candles);
      console.log("[ALPACA]", sym.label, "—", candles.length, "candles analyzed");
    }
  } catch (e) {
    console.error("[ALPACA] Error:", sym.code, e.message);
  }
}

function startAlpacaPolling() {
  if (!ALPACA_KEY || !ALPACA_SECRET) {
    console.log("[ALPACA] No keys — skipping stock monitoring");
    return;
  }
  // Poll every 60 seconds during market hours
  ALPACA_SYMBOLS.forEach(sym => {
    fetchAlpacaBars(sym);
    setInterval(() => fetchAlpacaBars(sym), 60000);
  });
}

// ── STARTUP ───────────────────────────────────────────────────────────────────
async function start() {
  console.log("===========================================");
  console.log("  VANTAGEHUNTER SERVER — 24/7 MONITORING");
  console.log("===========================================");
  console.log("Watching:", [...DERIV_SYMBOLS, ...ALPACA_SYMBOLS].map(s => s.label).join(", "));

  // Send startup notification
  await push(
    "VantageHunter Server Started",
    "24/7 monitoring active. Watching " + DERIV_SYMBOLS.length + " forex pairs and " +
    ALPACA_SYMBOLS.length + " stocks. You will be notified on CONFIRMED signals.",
    0
  );

  // Connect to Deriv for forex/Gold
  DERIV_SYMBOLS.forEach(sym => connectDeriv(sym));

  // Start Alpaca polling for stocks
  startAlpacaPolling();

  // Keep-alive heartbeat every 6 hours
  setInterval(async () => {
    const watching = Object.keys(candleStore).length;
    console.log("[HEARTBEAT] Monitoring", watching, "instruments");
    await push(
      "VantageHunter — Still Running",
      "Server active. Monitoring " + watching + " instruments. No missed signals.",
      0
    );
  }, 6 * 60 * 60 * 1000);
}

// Simple HTTP server for Railway health check
const http = require("http");
http.createServer((req, res) => {
  const status = {
    status:      "running",
    uptime:      Math.round(process.uptime()) + "s",
    instruments: Object.keys(candleStore).length,
    watching:    [...DERIV_SYMBOLS, ...ALPACA_SYMBOLS].map(s => s.label),
  };
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(status));
}).listen(process.env.PORT || 3000, () => {
  console.log("[HTTP] Health check server running on port", process.env.PORT || 3000);
  start();
});
