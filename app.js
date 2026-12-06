(() => {
  "use strict";
  const API = "https://fapi.xt.com/future/market/v1/public";
  const WS_URL = "wss://fstream.xt.com/ws/market";
  const INTERVAL_MS = {"1m":60000,"5m":300000,"15m":900000,"30m":1800000,"1h":3600000,"4h":14400000,"1d":86400000};
  const $ = id => document.getElementById(id);
  const state = {symbol:"btc_usdt", interval:"5m", candles:[], direction:"long", socket:null, reconnectTimer:null, pingTimer:null, candleSeries:null, volumeSeries:null, entryLine:null, stopLine:null, targetLine:null, markers:null, cache:null};
  const chartEl = $("chart");
  const chart = LightweightCharts.createChart(chartEl, {
    layout:{background:{type:"solid",color:"#111c2e"},textColor:"#aab8ca",fontFamily:"Inter, sans-serif"},
    grid:{vertLines:{color:"#1e2b40"},horzLines:{color:"#1e2b40"}},
    rightPriceScale:{borderColor:"#34445b"}, timeScale:{borderColor:"#34445b",timeVisible:true,secondsVisible:false},
    crosshair:{mode:LightweightCharts.CrosshairMode.Normal},
    localization:{locale:"en-US"}
  });
  state.candleSeries = chart.addSeries(LightweightCharts.CandlestickSeries,{
    upColor:"#20c997",downColor:"#f06565",borderUpColor:"#20c997",borderDownColor:"#f06565",wickUpColor:"#20c997",wickDownColor:"#f06565"
  });
  state.volumeSeries = chart.addSeries(LightweightCharts.HistogramSeries,{
    priceFormat:{type:"volume"},priceScaleId:"volume",
    lastValueVisible:false,priceLineVisible:false
  });
  chart.priceScale("volume").applyOptions({scaleMargins:{top:0.82,bottom:0},visible:false});
  new ResizeObserver(()=>chart.applyOptions({width:chartEl.clientWidth,height:chartEl.clientHeight})).observe(chartEl);

  function setStatus(message, kind="") {
    $("connectionText").textContent=message;
    $("connectionDot").parentElement.className="connection "+kind;
  }
  function showLoading(show){$("loadingOverlay").classList.toggle("hidden",!show);$("loadYearBtn").disabled=show;}
  function fmtPrice(v){if(!Number.isFinite(v))return "—";return v.toLocaleString("en-US",{maximumFractionDigits:v<1?6:2});}
  function secTime(raw){let n=Number(raw);if(!Number.isFinite(n))return 0;return n>1e12?Math.floor(n/1000):Math.floor(n);}
  function normalizeKline(row){
    if(Array.isArray(row)){
      // XT may return [timestamp, open, high, low, close, volume, turnover].
      return {time:secTime(row[0]),open:+row[1],high:+row[2],low:+row[3],close:+row[4],volume:+row[5]||0};
    }
    const t=secTime(row.t ?? row.time ?? row.timestamp);
    return {time:t,open:+row.o,high:+row.h,low:+row.l,close:+row.c,volume:+(row.a ?? row.v ?? row.q ?? 0)};
  }
  function extractRows(json){
    const r=json?.result ?? json?.data ?? json;
    if(Array.isArray(r))return r;
    if(Array.isArray(r?.items))return r.items;
    if(Array.isArray(r?.list))return r.list;
    if(Array.isArray(r?.data))return r.data;
    return [];
  }
  async function fetchKlines(symbol, interval, startMs, endMs, limit=1500){
    const url=new URL(API+"/q/kline");
    url.searchParams.set("symbol",symbol);url.searchParams.set("interval",interval);
    url.searchParams.set("startTime",String(startMs));url.searchParams.set("endTime",String(endMs));
    url.searchParams.set("limit",String(limit));
    const res=await fetch(url,{headers:{"Content-Type":"application/x-www-form-urlencoded"}});
    if(!res.ok)throw new Error("XT HTTP "+res.status);
    const json=await res.json();
    if(json.returnCode!==undefined && json.returnCode!==0)throw new Error(json.error?.msg||json.msgInfo||"XT API error");
    return extractRows(json).map(normalizeKline).filter(c=>c.time&&[c.open,c.high,c.low,c.close].every(Number.isFinite));
  }
  function cacheKey(){return `xtchart:${state.symbol}:${state.interval}:1y`;}
  async function openCache(){
    if(state.cache)return state.cache;
    state.cache=await new Promise((resolve,reject)=>{
      const req=indexedDB.open("XTChartCache",1);
      req.onupgradeneeded=()=>req.result.createObjectStore("candles");
      req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
    });
    return state.cache;
  }
  async function readCache(){
    try{const db=await openCache();return await new Promise(resolve=>{const r=db.transaction("candles").objectStore("candles").get(cacheKey());r.onsuccess=()=>resolve(r.result||[]);r.onerror=()=>resolve([]);});}
    catch{return [];}
  }
  async function writeCache(rows){
    try{const db=await openCache();await new Promise(resolve=>{const tx=db.transaction("candles","readwrite");tx.objectStore("candles").put(rows,cacheKey());tx.oncomplete=resolve;tx.onerror=resolve;});}catch(e){console.warn("Cache unavailable",e);}
  }
  function mergeCandles(oldRows,newRows){
    const map=new Map(oldRows.map(c=>[c.time,c]));
    for(const c of newRows)map.set(c.time,c);
    return [...map.values()].sort((a,b)=>a.time-b.time);
  }
  async function loadOneYear(){
    showLoading(true);$("dataStatus").textContent="در حال دریافت تاریخچه…";
    try{
      const cached=await readCache();
      if(cached.length){state.candles=cached;renderCandles();$("dataStatus").textContent=`${cached.length.toLocaleString()} کندل از حافظه مرورگر`;}
      const end=Date.now(), start=end-365*24*60*60*1000, step=INTERVAL_MS[state.interval];
      let cursor=start, collected=[], loops=0, previousLast=0;
      while(cursor<end && loops<500){
        const batch=await fetchKlines(state.symbol,state.interval,cursor,end,1500);
        if(!batch.length)break;
        const sorted=batch.sort((a,b)=>a.time-b.time);
        collected=mergeCandles(collected,sorted);
        const last=sorted[sorted.length-1].time*1000;
        if(last<=previousLast || last<cursor)break;
        previousLast=last;cursor=last+step;
        loops++;
        $("dataStatus").textContent=`دریافت تاریخچه: ${collected.length.toLocaleString()} کندل`;
        if(batch.length<1500)break;
        // Respect XT shared public API quota; small pause between pages.
        await new Promise(r=>setTimeout(r,180));
      }
      if(!collected.length && !cached.length)throw new Error("XT داده‌ای برنگرداند؛ پاسخ API یا پارامترها را باید بررسی کنیم.");
      state.candles=mergeCandles(cached,collected);
      const cutoff=Math.floor(start/1000);state.candles=state.candles.filter(c=>c.time>=cutoff);
      await writeCache(state.candles);renderCandles();
      $("dataStatus").textContent=`${state.candles.length.toLocaleString()} کندل · تاریخچه یک‌ساله`;
    }catch(err){
      console.error(err);$("dataStatus").textContent="خطا در دریافت: "+err.message;
      if(!state.candles.length)setStatus("خطا در دریافت داده","error");
    }finally{showLoading(false);}
  }
  function renderCandles(){
    if(!state.candles.length)return;
    state.candleSeries.setData(state.candles.map(({time,open,high,low,close})=>({time,open,high,low,close})));
    state.volumeSeries.setData(state.candles.map(c=>({time:c.time,value:c.volume,color:c.close>=c.open?"#20c99755":"#f0656555"})));
    chart.timeScale().fitContent();updatePositionLines();addSessionMarkers();
    const last=state.candles[state.candles.length-1];$("lastPrice").textContent=fmtPrice(last.close);
    $("lastUpdate").textContent=new Date(last.time*1000).toLocaleString();
  }
  function addSessionMarkers(){
    if(!state.candles.length||!state.candleSeries.createPriceLine)return;
    const marks=[];const first=state.candles[0].time,last=state.candles[state.candles.length-1].time;
    const configs=[
      {zone:"Asia/Tokyo",start:[9,0],end:[15,0],label:"Tokyo",color:"#e4b34f",position:"belowBar"},
      {zone:"Europe/London",start:[8,0],end:[16,30],label:"London",color:"#4f9cf5",position:"aboveBar"},
      {zone:"America/New_York",start:[9,30],end:[16,0],label:"New York",color:"#bb82ef",position:"belowBar"}
    ];
    const candleTimes=state.candles.map(c=>c.time);
    const findCandle=t=>{let lo=0,hi=candleTimes.length-1;while(lo<hi){const mid=(lo+hi)>>1;if(candleTimes[mid]<t)lo=mid+1;else hi=mid;}return candleTimes[lo];};
    const dayStart=Math.floor(first/86400)*86400, dayEnd=last+86400;
    for(let d=dayStart;d<=dayEnd;d+=86400){
      const date=new Date(d*1000);
      for(const cfg of configs){
        for(const [kind,h,m] of [["start",...cfg.start],["end",...cfg.end]]){
          const ts=localTimeToUtc(date,cfg.zone,h,m);
          if(ts>=first&&ts<=last){const t=findCandle(ts);marks.push({time:t,position:cfg.position,color:cfg.color,shape:kind==="start"?"arrowUp":"arrowDown",text:cfg.label+" "+kind});}
        }
      }
    }
    marks.sort((a,b)=>a.time-b.time);
    if(state.markers)state.markers.setMarkers(marks);
    else state.markers=LightweightCharts.createSeriesMarkers(state.candleSeries,marks);
  }
  function partsAt(date,zone){
    const p=new Intl.DateTimeFormat("en-GB",{timeZone:zone,year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"}).formatToParts(date);
    return Object.fromEntries(p.map(x=>[x.type,x.value]));
  }
  function localTimeToUtc(dayDate,zone,hour,minute){
    const y=dayDate.getUTCFullYear(),m=dayDate.getUTCMonth()+1,d=dayDate.getUTCDate();
    const target=Date.UTC(y,m-1,d,hour,minute,0);
    let guess=target;
    for(let i=0;i<3;i++){const p=partsAt(new Date(guess),zone);const represented=Date.UTC(+p.year,+p.month-1,+p.day,+p.hour,+p.minute,+p.second);guess+=target-represented;}
    return Math.floor(guess/1000);
  }
  function connectLive(){
    if(state.socket){try{state.socket.close();}catch{}}
    clearInterval(state.pingTimer);clearTimeout(state.reconnectTimer);
    setStatus("اتصال زنده به XT…");
    const ws=new WebSocket(WS_URL);state.socket=ws;
    ws.onopen=()=>{
      setStatus("اتصال زنده برقرار","connected");
      ws.send(JSON.stringify({method:"SUBSCRIBE",params:[`trade@${state.symbol}`],id:"xt-chart"}));
      state.pingTimer=setInterval(()=>{if(ws.readyState===WebSocket.OPEN)ws.send("ping");},20000);
    };
    ws.onmessage=e=>{
      if(e.data==="pong"||e.data==="ping")return;
      try{const msg=JSON.parse(e.data);const d=msg.data||{};if(msg.topic!=="trade"&&!msg.event?.startsWith("trade@"))return;
        const price=Number(d.p),qty=Number(d.q||0),time=secTime(d.t||Date.now());
        if(!Number.isFinite(price)||price<=0)return;
        updateLiveCandle(price,qty,time);
      }catch(err){console.debug("WS message skipped",err);}
    };
    ws.onerror=()=>setStatus("خطای اتصال زنده","error");
    ws.onclose=()=>{setStatus("اتصال قطع شد؛ تلاش مجدد…","error");clearInterval(state.pingTimer);state.reconnectTimer=setTimeout(connectLive,3000);};
  }
  function updateLiveCandle(price,qty,time){
    const step=INTERVAL_MS[state.interval],bucket=Math.floor(time*1000/step)*step/1000;
    let last=state.candles[state.candles.length-1];
    if(!last||bucket>last.time){
      const prev=last;last={time:bucket,open:prev?prev.close:price,high:price,low:price,close:price,volume:0};
      state.candles.push(last);
    }else if(bucket<last.time)return;
    last.high=Math.max(last.high,price);last.low=Math.min(last.low,price);last.close=price;last.volume+=qty;
    state.candleSeries.update({time:last.time,open:last.open,high:last.high,low:last.low,close:last.close});
    state.volumeSeries.update({time:last.time,value:last.volume,color:last.close>=last.open?"#20c99755":"#f0656555"});
    $("lastPrice").textContent=fmtPrice(price);$("lastUpdate").textContent=new Date(time*1000).toLocaleTimeString();
    updatePositionLines();
  }
  async function loadTicker(){
    try{
      const r=await fetch(API+"/q/ticker?symbol="+encodeURIComponent(state.symbol));
      if(!r.ok)return;const j=await r.json();const d=j.result||j.data||{};
      const last=+d.c,open=+d.o;
      if(Number.isFinite(last))$("lastPrice").textContent=fmtPrice(last);
      if(Number.isFinite(last)&&Number.isFinite(open)&&open){const ch=(last-open)/open*100;$("change24h").textContent=(ch>=0?"+":"")+ch.toFixed(2)+"%";$("change24h").className=ch>=0?"up":"down";}
      $("high24h").textContent=fmtPrice(+d.h);$("low24h").textContent=fmtPrice(+d.l);
    }catch(e){console.warn("Ticker unavailable",e);}
  }
  function updatePositionLines(){
    const entry=+$("entryInput").value,stop=+$("stopInput").value,target=+$("targetInput").value;
    for(const [key,val,color,title] of [["entryLine",entry,"#e5e7eb","Entry"],["stopLine",stop,"#f06565","Stop"],["targetLine",target,"#20c997","Target"]]){
      if(state[key]){state.candleSeries.removePriceLine(state[key]);state[key]=null;}
      if(Number.isFinite(val)&&val>0)state[key]=state.candleSeries.createPriceLine({price:val,color,lineWidth:2,lineStyle:LightweightCharts.LineStyle.Dashed,axisLabelVisible:true,title});
    }
    if(entry>0&&stop>0&&target>0){
      const risk=Math.abs(entry-stop)/entry*100,reward=Math.abs(target-entry)/entry*100;
      const valid=state.direction==="long"?(stop<entry&&target>entry):(stop>entry&&target<entry);
      $("riskPct").textContent=risk.toFixed(2)+"%";$("rewardPct").textContent=reward.toFixed(2)+"%";
      $("rrValue").textContent=valid?(reward/risk).toFixed(2)+"R":"جهت نامعتبر";
    }else{$("riskPct").textContent=$("rewardPct").textContent=$("rrValue").textContent="—";}
  }
  function setDirection(dir){state.direction=dir;$("longBtn").classList.toggle("active",dir==="long");$("shortBtn").classList.toggle("active",dir==="short");updatePositionLines();}
  function updateSymbol(){
    state.symbol=$("symbolSelect").value;state.interval=$("intervalSelect").value;
    $("symbolTitle").textContent=state.symbol.toUpperCase().replace("_"," / ");
    $("chartSubtitle").textContent=`${state.symbol.toUpperCase()} · ${state.interval} · XT Futures`;
    state.candles=[];state.markers=null;state.candleSeries.setData([]);state.volumeSeries.setData([]);
    $("change24h").textContent=$("high24h").textContent=$("low24h").textContent="—";
    loadTicker();connectLive();loadYear();
  }
  async function loadYear(){await loadOneYear();await loadTicker();}
  $("symbolSelect").addEventListener("change",updateSymbol);
  $("intervalSelect").addEventListener("change",updateSymbol);
  $("loadYearBtn").addEventListener("click",loadYear);
  $("fitBtn").addEventListener("click",()=>chart.timeScale().fitContent());
  $("longBtn").addEventListener("click",()=>setDirection("long"));
  $("shortBtn").addEventListener("click",()=>setDirection("short"));
  ["entryInput","stopInput","targetInput"].forEach(id=>$(id).addEventListener("input",updatePositionLines));
  chart.subscribeClick(param=>{
    if(!param.point)return;
    const price=state.candleSeries.coordinateToPrice(param.point.y);
    if(!Number.isFinite(price))return;
    if(!$("entryInput").value)$("entryInput").value=price.toFixed(6);
    else if(!$("stopInput").value)$("stopInput").value=price.toFixed(6);
    else $("targetInput").value=price.toFixed(6);
    updatePositionLines();
  });
  loadTicker();connectLive();loadYear();
})();