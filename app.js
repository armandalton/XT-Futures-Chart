(() => {
  "use strict";

  const API = "https://xt-chart-proxy.arman8256.workers.dev/future/market/v1/public";
  const WS_URL = "wss://fstream.xt.com/ws/market";
  const INTERVAL_MS = {"1m":60000,"5m":300000,"15m":900000,"30m":1800000,"1h":3600000,"4h":14400000,"1d":86400000};
  const POSITION_STOP_PERCENT = 0.34;
  const POSITION_RR = 3;
  const $ = id => document.getElementById(id);

  const state = {
    symbol:"btc_usdt", interval:"5m", candles:[], direction:"long", socket:null,
    reconnectTimer:null, pingTimer:null, candleSeries:null, volumeSeries:null,
    emaSeries:null, emaLast:null, smmaSeries:null, smmaLast:null, smmaPrevious:null,
    entryLine:null, stopLine:null, targetLine:null,
    markers:null, db:null, loading:false, toolMode:null, fibPoints:[], fibSvg:null, wins:0, losses:0
  };

  const chartEl = $("chart");
  const chart = LightweightCharts.createChart(chartEl, {
    layout:{background:{type:"solid",color:"#111c2e"},textColor:"#aab8ca",fontFamily:"Inter, sans-serif"},
    grid:{vertLines:{color:"#1e2b40"},horzLines:{color:"#1e2b40"}},
    rightPriceScale:{borderColor:"#34445b"},
    timeScale:{borderColor:"#34445b",timeVisible:true,secondsVisible:false},
    crosshair:{mode:LightweightCharts.CrosshairMode.Normal},
    localization:{locale:"en-US"}
  });

  state.candleSeries = chart.addSeries(LightweightCharts.CandlestickSeries, {
    upColor:"#20c997",downColor:"#f06565",borderUpColor:"#20c997",borderDownColor:"#f06565",wickUpColor:"#20c997",wickDownColor:"#f06565"
  });

  state.volumeSeries = chart.addSeries(LightweightCharts.HistogramSeries, {
    priceFormat:{type:"volume"},priceScaleId:"volume",lastValueVisible:false,priceLineVisible:false
  });

  state.emaSeries = chart.addSeries(LightweightCharts.LineSeries, {
    color:"#f5c451",lineWidth:2,priceLineVisible:false,lastValueVisible:true,crosshairMarkerVisible:false,title:"EMA 20",visible:false
  });

  state.smmaSeries = chart.addSeries(LightweightCharts.LineSeries, {
    color:"#55c7ff",lineWidth:2,priceLineVisible:false,lastValueVisible:true,crosshairMarkerVisible:false,title:"SMMA 20",visible:false
  });

  // Draggable Stop Loss handle.
  const slDragHandle = document.createElement("div");
  slDragHandle.className = "sl-drag-handle";
  slDragHandle.textContent = "SL ↕";
  slDragHandle.title = "برای تغییر استاپ، بالا یا پایین بکش";
  slDragHandle.style.display = "none";
  chartEl.appendChild(slDragHandle);

  let slDragging = false;

  function positionStopDragHandle() {
    const entry = Number($("entryInput").value);
    const stop = Number($("stopInput").value);
    const target = Number($("targetInput").value);

    const valid =
      Number.isFinite(entry) && entry > 0 &&
      Number.isFinite(stop) && stop > 0 &&
      Number.isFinite(target) && target > 0 &&
      (state.direction === "long" ? stop < entry : stop > entry);

    if (!valid) {
      slDragHandle.style.display = "none";
      return;
    }

    const y = state.candleSeries.priceToCoordinate(stop);

    if (y === null || !Number.isFinite(y)) {
      slDragHandle.style.display = "none";
      return;
    }

    slDragHandle.style.display = "flex";
    slDragHandle.style.top = `${y}px`;
  }

  slDragHandle.addEventListener("pointerdown", event => {
    event.preventDefault();
    event.stopPropagation();

    if (!Number.isFinite(Number($("entryInput").value))) return;

    slDragging = true;
    slDragHandle.classList.add("dragging");

    try {
      slDragHandle.setPointerCapture(event.pointerId);
    } catch {}
  });

  slDragHandle.addEventListener("pointermove", event => {
    if (!slDragging) return;

    event.preventDefault();
    event.stopPropagation();

    const rect = chartEl.getBoundingClientRect();
    const y = event.clientY - rect.top;
    const price = state.candleSeries.coordinateToPrice(y);
    const entry = Number($("entryInput").value);

    if (
      !Number.isFinite(price) ||
      !Number.isFinite(entry) ||
      entry <= 0 ||
      price <= 0
    ) return;

    const minimumGap = entry * 0.00000001;

    let stop;

    if (state.direction === "long") {
      stop = Math.min(price, entry - minimumGap);
    } else {
      stop = Math.max(price, entry + minimumGap);
    }

    if (!Number.isFinite(stop) || stop <= 0) return;

    const risk = Math.abs(entry - stop);
    const target = state.direction === "long"
      ? entry + risk * POSITION_RR
      : entry - risk * POSITION_RR;

    if (!Number.isFinite(target) || target <= 0) return;

    $("stopInput").value = stop.toFixed(8);
    $("targetInput").value = target.toFixed(8);

    updatePositionLines();
  });

  function stopDragging(event) {
    slDragging = false;
    slDragHandle.classList.remove("dragging");

    if (event && slDragHandle.hasPointerCapture?.(event.pointerId)) {
      try {
        slDragHandle.releasePointerCapture(event.pointerId);
      } catch {}
    }

    positionStopDragHandle();
  }

  slDragHandle.addEventListener("pointerup", stopDragging);
  slDragHandle.addEventListener("pointercancel", stopDragging);
  slDragHandle.addEventListener("lostpointercapture", () => {
    slDragging = false;
    slDragHandle.classList.remove("dragging");
  });

  chart.timeScale().subscribeVisibleLogicalRangeChange(positionStopDragHandle);

  // TP drag handle and live RR label.
  const tpDragHandle=document.createElement("div");
  tpDragHandle.className="tp-drag-handle";
  tpDragHandle.textContent="TP ↕";
  tpDragHandle.title="برای تغییر حد سود، بالا یا پایین بکش";
  tpDragHandle.style.display="none";
  chartEl.appendChild(tpDragHandle);

  const rrBadge=document.createElement("div");
  rrBadge.className="rr-live-badge";
  rrBadge.style.display="none";
  chartEl.appendChild(rrBadge);

  let tpDragging=false;

  function positionTargetDragHandle(){
    const entry=Number($("entryInput").value);
    const target=Number($("targetInput").value);
    const stop=Number($("stopInput").value);

    const valid=
      Number.isFinite(entry)&&entry>0&&
      Number.isFinite(target)&&target>0&&
      Number.isFinite(stop)&&stop>0&&
      (state.direction==="long"?target>entry:target<entry);

    if(!valid){
      tpDragHandle.style.display="none";
      rrBadge.style.display="none";
      return;
    }

    const y=state.candleSeries.priceToCoordinate(target);

    if(y===null||!Number.isFinite(y)){
      tpDragHandle.style.display="none";
      rrBadge.style.display="none";
      return;
    }

    tpDragHandle.style.display="flex";
    tpDragHandle.style.top=y+"px";

    const entryY=state.candleSeries.priceToCoordinate(entry);

    if(entryY!==null&&Number.isFinite(entryY)){
      rrBadge.style.display="block";
      rrBadge.style.top=((entryY+y)/2)+"px";
      rrBadge.textContent="RR "+(Math.abs(target-entry)/Math.abs(entry-stop)).toFixed(2);
    }
  }

  tpDragHandle.addEventListener("pointerdown",event=>{
    event.preventDefault();
    event.stopPropagation();
    tpDragging=true;
    tpDragHandle.classList.add("dragging");

    try{
      tpDragHandle.setPointerCapture(event.pointerId);
    }catch{}
  });

  tpDragHandle.addEventListener("pointermove",event=>{
    if(!tpDragging)return;

    event.preventDefault();
    event.stopPropagation();

    const rect=chartEl.getBoundingClientRect();
    const price=state.candleSeries.coordinateToPrice(event.clientY-rect.top);
    const entry=Number($("entryInput").value);

    if(!Number.isFinite(price)||price<=0||!Number.isFinite(entry)||entry<=0)return;

    const target=state.direction==="long"
      ? Math.max(price,entry*1.00000001)
      : Math.min(price,entry*0.99999999);

    if(!Number.isFinite(target)||target<=0)return;

    $("targetInput").value=target.toFixed(8);
    updatePositionLines();
  });

  function stopTargetDragging(event){
    tpDragging=false;
    tpDragHandle.classList.remove("dragging");

    if(event&&tpDragHandle.hasPointerCapture?.(event.pointerId)){
      try{
        tpDragHandle.releasePointerCapture(event.pointerId);
              }catch{}
    }

    positionTargetDragHandle();
  }

  tpDragHandle.addEventListener("pointerup",stopTargetDragging);
  tpDragHandle.addEventListener("pointercancel",stopTargetDragging);
  tpDragHandle.addEventListener("lostpointercapture",()=>{
    tpDragging=false;
    tpDragHandle.classList.remove("dragging");
  });
      }catch{}
    }

    positionTargetDragHandle();
  }

  tpDragHandle.addEventListener("pointerup",stopTargetDragging);
  tpDragHandle.addEventListener("pointercancel",stopTargetDragging);
  tpDragHandle.addEventListener("lostpointercapture",()=>{
    tpDragging=false;
    tpDragHandle.classList.remove("dragging");
  });  // Fibonacci retracement.
  const fibSvg=document.createElementNS("http://www.w3.org/2000/svg","svg");
  fibSvg.setAttribute("class","fib-overlay");
  fibSvg.setAttribute("aria-hidden","true");
  chartEl.appendChild(fibSvg);
  state.fibSvg=fibSvg;

  // Optimized Tokyo range overlay: canvas + precomputed cache.
  const tokyoCanvas=document.createElement("canvas");
  tokyoCanvas.className="tokyo-range-overlay";
  tokyoCanvas.setAttribute("aria-hidden","true");
  tokyoCanvas.style.cssText="position:absolute;inset:0;width:100%;height:100%;z-index:14;pointer-events:none;";
  chartEl.appendChild(tokyoCanvas);

  const tokyoCtx=tokyoCanvas.getContext("2d",{alpha:true});
  let tokyoRanges=[];

  function clearFib(){
    state.fibPoints=[];
    fibSvg.innerHTML="";
    $("fibMeasureBtn")?.classList.remove("tool-active");
  }

  function renderFib(){
    fibSvg.innerHTML="";

    if(state.fibPoints.length!==2||!state.candles.length)return;

    const [a,b]=state.fibPoints;
    const x1=chart.timeScale().timeToCoordinate(a.time);
    const x2=chart.timeScale().timeToCoordinate(b.time);
    const y1=state.candleSeries.priceToCoordinate(a.price);
    const y2=state.candleSeries.priceToCoordinate(b.price);

    if(![x1,x2,y1,y2].every(Number.isFinite))return;

    const width=chartEl.clientWidth;
    const ns="http://www.w3.org/2000/svg";

    const anchor=document.createElementNS(ns,"line");
    anchor.setAttribute("x1",x1);
    anchor.setAttribute("y1",y1);
    anchor.setAttribute("x2",x2);
    anchor.setAttribute("y2",y2);
    anchor.setAttribute("class","fib-anchor");
    fibSvg.appendChild(anchor);

    [
      {ratio:0,label:"0",color:"#f5c451"},
      {ratio:.786,label:"0.786",color:"#55c7ff"},
      {ratio:1,label:"1",color:"#f5c451"}
    ].forEach(level=>{
      const price=b.price+(a.price-b.price)*level.ratio;
      const y=state.candleSeries.priceToCoordinate(price);

      if(!Number.isFinite(y))return;

      const line=document.createElementNS(ns,"line");
      line.setAttribute("x1",Math.min(x1,x2));
      line.setAttribute("x2",width-4);
      line.setAttribute("y1",y);
      line.setAttribute("y2",y);
      line.setAttribute("class","fib-level");
      line.setAttribute("stroke",level.color);
      fibSvg.appendChild(line);

      const label=document.createElementNS(ns,"text");
      label.setAttribute("x",width-9);
      label.setAttribute("y",y-5);
      label.setAttribute("text-anchor","end");
      label.setAttribute("class","fib-label");
      label.textContent=level.label+" · "+fmtPrice(price);
      fibSvg.appendChild(label);
    });
  }

  chart.timeScale().subscribeVisibleLogicalRangeChange(()=>{
    positionStopDragHandle();
    positionTargetDragHandle();
    renderFib();
    renderTokyoRangeLines();
  });

  chart.priceScale("volume").applyOptions({scaleMargins:{top:0.82,bottom:0},visible:false});

  new ResizeObserver(() => {
    chart.applyOptions({width:chartEl.clientWidth,height:chartEl.clientHeight});
    positionStopDragHandle();
    positionTargetDragHandle();
    renderFib();
    renderTokyoRangeLines();
  }).observe(chartEl);

  function setStatus(message,kind="") {
    $("connectionText").textContent=message;
    $("connectionDot").parentElement.className="connection "+kind;
  }

  function showLoading(show) {
    $("loadingOverlay").classList.toggle("hidden",!show);
    $("loadYearBtn").disabled=show;
  }

  function fmtPrice(v) {
    if(!Number.isFinite(v)) return "—";
    return v.toLocaleString("en-US",{maximumFractionDigits:v<1?6:2});
  }

  function secTime(raw) {
    const n=Number(raw); if(!Number.isFinite(n)) return 0;
    return n>1e12?Math.floor(n/1000):Math.floor(n);
  }

  function normalizeKline(row) {
    if(Array.isArray(row)) return {time:secTime(row[0]),open:+row[1],high:+row[2],low:+row[3],close:+row[4],volume:+row[5]||0};
    return {time:secTime(row.t??row.time??row.timestamp),open:+row.o,high:+row.h,low:+row.l,close:+row.c,volume:+(row.a??row.volume??0)};
  }

  function extractRows(json) {
    const r=json?.result??json?.data??json;
    if(Array.isArray(r)) return r;
    if(Array.isArray(r?.items)) return r.items;
    if(Array.isArray(r?.list)) return r.list;
    if(Array.isArray(r?.data)) return r.data;
    return [];
  }

  async function fetchKlines(symbol,interval,endMs,limit=1500) {
    const url=new URL(API+"/q/kline");
    url.searchParams.set("symbol",symbol);
    url.searchParams.set("interval",interval);
    url.searchParams.set("endTime",String(endMs));
    url.searchParams.set("limit",String(limit));

    const controller=new AbortController();
    const timeout=setTimeout(()=>controller.abort(),20000);

    try {
      const response=await fetch(url,{signal:controller.signal,mode:"cors"});
      const body=await response.text();

      if(!response.ok) throw new Error("XT HTTP "+response.status+": "+body.slice(0,160));

      let json;
      try{json=JSON.parse(body);}
      catch{throw new Error("پاسخ تاریخچه JSON معتبر نیست.");}

      if(json.returnCode!==undefined && Number(json.returnCode)!==0)
        throw new Error(json.msgInfo||json.error?.msg||"XT API خطا برگرداند");

      return extractRows(json).map(normalizeKline).filter(c=>
        c.time>0 && [c.open,c.high,c.low,c.close].every(Number.isFinite)
      );

    } catch(e) {
      if(e.name==="AbortError") throw new Error("پاسخ API کندل‌ها در ۲۰ ثانیه نرسید.");
      if(e instanceof TypeError) throw new Error("اتصال به API کندل XT برقرار نشد؛ شبکه یا CORS را بررسی کن.");
      throw e;
    } finally {
      clearTimeout(timeout);
    }
  }

  function cacheKey(){
    return `xtchart:${state.symbol}:${state.interval}:1y`;
  }

  function openDB(){
    if(state.db) return Promise.resolve(state.db);

    return new Promise((resolve,reject)=>{
      const req=indexedDB.open("XTChartCache",1);

      req.onupgradeneeded=()=>{
        if(!req.result.objectStoreNames.contains("candles"))
          req.result.createObjectStore("candles");
      };

      req.onsuccess=()=>{
        state.db=req.result;
        resolve(state.db);
      };

      req.onerror=()=>reject(req.error);
    });
  }

  async function readCache(){
    try{
      const db=await openDB();

      return await new Promise(resolve=>{
        const req=db.transaction("candles").objectStore("candles").get(cacheKey());
        req.onsuccess=()=>resolve(Array.isArray(req.result)?req.result:[]);
        req.onerror=()=>resolve([]);
      });

    }catch(e){
      console.warn("IndexedDB read failed",e);
      return [];
    }
  }

  async function writeCache(rows){
    try{
      const db=await openDB();

      await new Promise(resolve=>{
        const tx=db.transaction("candles","readwrite");
        tx.objectStore("candles").put(rows,cacheKey());
        tx.oncomplete=resolve;
        tx.onerror=resolve;
        tx.onabort=resolve;
      });

    }catch(e){
      console.warn("IndexedDB write failed",e);
    }
  }

  function mergeCandles(a,b){
    const map=new Map(a.map(c=>[c.time,c]));
    for(const c of b) map.set(c.time,c);
    return [...map.values()].sort((x,y)=>x.time-y.time);
  }

  async function loadOneYear(){
    if(state.loading)return;

    state.loading=true;
    showLoading(true);

    try{
      let rows=await readCache();
      const yearStart=Math.floor((Date.now()-365*86400000)/1000);
      const step=INTERVAL_MS[state.interval];
      const maxPages=Math.min(Math.ceil(365*86400000/(step*1500))+8,500);
            rows=rows.filter(c=>c.time>=yearStart).sort((a,b)=>a.time-b.time);

      if(rows.length){
        state.candles=rows;
        renderCandles();
        $("dataStatus").textContent=`${rows.length.toLocaleString()} کندل از حافظه مرورگر؛ در حال بررسی داده‌های جدید…`;
      }else{
        $("dataStatus").textContent="دریافت اولیه تاریخچه یک‌ساله از XT…";
      }

      const cachedNewest=rows.length?rows[rows.length-1].time:0;
      let endMs=Date.now(),page=0,oldestSeen=Infinity;

      while(page<maxPages){
        const batch=await fetchKlines(state.symbol,state.interval,endMs,1500);
        if(!batch.length)break;

        const sorted=batch.sort((a,b)=>a.time-b.time);
        const oldest=sorted[0].time;

        if(oldest>=oldestSeen)break;
        oldestSeen=oldest;

        rows=mergeCandles(rows,sorted).filter(c=>c.time>=yearStart);
        state.candles=rows;
        await writeCache(rows);

        $("dataStatus").textContent=`به‌روزرسانی تاریخچه: ${rows.length.toLocaleString()} کندل · صفحه ${page+1}`;

        if((cachedNewest && oldest<=cachedNewest) || oldest<=yearStart || batch.length<1500)break;

        endMs=oldest*1000-1;
        page++;
        await new Promise(r=>setTimeout(r,180));
      }

      page=0;

      while(rows.length && rows[0].time>yearStart && page<maxPages){
        endMs=rows[0].time*1000-1;

        const batch=await fetchKlines(state.symbol,state.interval,endMs,1500);
        if(!batch.length)break;

        const sorted=batch.sort((a,b)=>a.time-b.time);
        const oldest=sorted[0].time;

        rows=mergeCandles(rows,sorted).filter(c=>c.time>=yearStart);
        state.candles=rows;
        await writeCache(rows);

        $("dataStatus").textContent=`تکمیل تاریخچه: ${rows.length.toLocaleString()} کندل · صفحه ${page+1}`;

        if(oldest<=yearStart || batch.length<1500)break;

        page++;
        await new Promise(r=>setTimeout(r,180));
      }

      if(!rows.length)throw new Error("XT هیچ کندلی برنگرداند.");

      state.candles=rows;
      await writeCache(rows);
      renderCandles();

      const first=new Date(rows[0].time*1000).toLocaleDateString();
      const last=new Date(rows[rows.length-1].time*1000).toLocaleDateString();

      $("dataStatus").textContent=`${rows.length.toLocaleString()} کندل ذخیره‌شده · ${first} تا ${last}`;
      setStatus("اتصال زنده برقرار · تاریخچه ذخیره شده","connected");

    }catch(e){
      console.error("History error",e);
      $("dataStatus").textContent="خطا در دریافت: "+e.message;
      if(!state.candles.length)setStatus("خطا در دریافت تاریخچه","error");

    }finally{
      state.loading=false;
      showLoading(false);
    }
  }

  function getEmaPeriod(){
    return Math.max(2,Math.min(500,Math.floor(Number($("emaPeriod").value)||20)));
  }

  function refreshEma(){
    if(!$("emaToggle").checked || !state.candles.length){
      state.emaSeries.setData([]);
      state.emaLast=null;
      state.emaSeries.applyOptions({visible:false});
      return;
    }

    const period=getEmaPeriod(),k=2/(period+1);
    let ema=state.candles[0].close;

    const points=state.candles.map(c=>{
      ema=c.close*k+ema*(1-k);
      return {time:c.time,value:ema};
    });

    state.emaLast=ema;
    state.emaSeries.applyOptions({visible:true,title:"EMA "+period});
    state.emaSeries.setData(points);
  }

  function getSmmaPeriod(){
    return Math.max(2,Math.min(500,Math.floor(Number($("smmaPeriod").value)||20)));
  }

  // SMMA uses an SMA seed for the first complete period, then Wilder-style smoothing.
  function refreshSmma(){
    if(!$("smmaToggle").checked || !state.candles.length){
      state.smmaSeries.setData([]);
      state.smmaLast=null;
      state.smmaPrevious=null;
      state.smmaSeries.applyOptions({visible:false});
      return;
    }

    const period=getSmmaPeriod();

    if(state.candles.length<period){
      state.smmaSeries.setData([]);
      state.smmaLast=null;
      state.smmaPrevious=null;
      state.smmaSeries.applyOptions({visible:false});
      return;
    }

    let sum=0;

    for(let i=0;i<period;i++){
      sum+=state.candles[i].close;
    }

    let smma=sum/period;
    const points=[{
      time:state.candles[period-1].time,
      value:smma
    }];

    for(let i=period;i<state.candles.length;i++){
      smma=(smma*(period-1)+state.candles[i].close)/period;

      points.push({
        time:state.candles[i].time,
        value:smma
      });
    }

    state.smmaLast=points[points.length-1].value;
    state.smmaPrevious=points.length>1
      ? points[points.length-2].value
      : null;

    state.smmaSeries.applyOptions({
      visible:true,
      title:"SMMA "+period
    });

    state.smmaSeries.setData(points);
  }

  function renderCandles(){
    if(!state.candles.length)return;

    state.candleSeries.setData(state.candles.map(c=>({
      time:c.time,open:c.open,high:c.high,low:c.low,close:c.close
    })));

    state.volumeSeries.setData(state.candles.map(c=>({
      time:c.time,value:c.volume,
      color:c.close>=c.open?"#20c99755":"#f0656555"
    })));

    refreshEma();
    refreshSmma();

    chart.timeScale().fitContent();
    updatePositionLines();
    addSessionMarkers();

    // Rebuild Tokyo cache only when the full candle history is rendered.
    buildTokyoRangeCache();

    const last=state.candles[state.candles.length-1];

    $("lastPrice").textContent=fmtPrice(last.close);
    $("lastUpdate").textContent=new Date(last.time*1000).toLocaleString();
  }

  function partsAt(date,zone){
    const p=new Intl.DateTimeFormat("en-GB",{
      timeZone:zone,year:"numeric",month:"2-digit",day:"2-digit",
      hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"
    }).formatToParts(date);

    return Object.fromEntries(p.map(x=>[x.type,x.value]));
  }

  function localTimeToUtc(dayDate,zone,hour,minute){
    const target=Date.UTC(
      dayDate.getUTCFullYear(),
      dayDate.getUTCMonth(),
      dayDate.getUTCDate(),
      hour,minute,0
    );

    let guess=target;

    for(let i=0;i<3;i++){
      const p=partsAt(new Date(guess),zone);
      const represented=Date.UTC(
        +p.year,+p.month-1,+p.day,+p.hour,+p.minute,+p.second
      );

      guess+=target-represented;
    }

    return Math.floor(guess/1000);
  }

  // Build once from historical candles; never scan candles while panning or zooming.
  function buildTokyoRangeCache(){
    tokyoRanges=[];

    if(!state.candles.length){
      renderTokyoRangeLines();
      return;
    }

    const candles=state.candles;
    const firstTime=candles[0].time;
    const lastTime=candles[candles.length-1].time;

    const lowerBound=target=>{
      let low=0,high=candles.length;

      while(low<high){
        const mid=(low+high)>>1;
        if(candles[mid].time<target)low=mid+1;
        else high=mid;
      }

      return low;
    };

    const firstDate=new Date(firstTime*1000-86400000);
    const lastDate=new Date(lastTime*1000+86400000);

    let day=Date.UTC(
      firstDate.getUTCFullYear(),
      firstDate.getUTCMonth(),
      firstDate.getUTCDate()
    );

    const lastDay=Date.UTC(
      lastDate.getUTCFullYear(),
      lastDate.getUTCMonth(),
      lastDate.getUTCDate()
    );

    for(;day<=lastDay;day+=86400000){
      const date=new Date(day);
      const nextDate=new Date(day+86400000);

      const start=localTimeToUtc(date,"Asia/Tokyo",9,0);
      const end=localTimeToUtc(date,"Asia/Tokyo",15,0);
      const nextStart=localTimeToUtc(nextDate,"Asia/Tokyo",9,0);

      if(end<=firstTime||start>lastTime)continue;

      const from=lowerBound(start);
      const to=lowerBound(end);

      if(from>=to||from>=candles.length)continue;

      let high=-Infinity;
      let low=Infinity;

      for(let i=from;i<to;i++){
        if(candles[i].high>high)high=candles[i].high;
        if(candles[i].low<low)low=candles[i].low;
      }

      if(!Number.isFinite(high)||!Number.isFinite(low))continue;

      tokyoRanges.push({
        start,
        end,
        nextStart,
        firstTime:candles[from].time,
        high,
        low
      });
    }

    renderTokyoRangeLines();
  }

  // Update the currently active Tokyo range from the live candle only.
  function updateActiveTokyoRange(candle){
    if(!tokyoRanges.length||!candle)return false;

    let low=0,high=tokyoRanges.length;

    while(low<high){
      const mid=(low+high)>>1;

      if(tokyoRanges[mid].start<=candle.time)low=mid+1;
      else high=mid;
    }

    const range=tokyoRanges[low-1];

    if(!range||candle.time<range.start||candle.time>=range.end)return false;

    let changed=false;

    if(candle.high>range.high){
      range.high=candle.high;
      changed=true;
    }

    if(candle.low<range.low){
      range.low=candle.low;
      changed=true;
    }

    return changed;
  }

  // Draw cached levels only. No candle-array mapping, slicing, or scanning here.
  function renderTokyoRangeLines(){
    if(!tokyoCtx)return;

    const width=chartEl.clientWidth;
    const height=chartEl.clientHeight;
    const dpr=window.devicePixelRatio||1;

    if(!width||!height)return;

    const pixelWidth=Math.round(width*dpr);
    const pixelHeight=Math.round(height*dpr);

    if(tokyoCanvas.width!==pixelWidth||tokyoCanvas.height!==pixelHeight){
      tokyoCanvas.width=pixelWidth;
      tokyoCanvas.height=pixelHeight;
      tokyoCanvas.style.width=width+"px";
      tokyoCanvas.style.height=height+"px";
    }

    tokyoCtx.setTransform(dpr,0,0,dpr,0,0);
    tokyoCtx.clearRect(0,0,width,height);

    if(!tokyoRanges.length)return;

    const plotWidth=chart.timeScale().width()||Math.max(0,width-60);

    tokyoCtx.lineWidth=1.5;
    tokyoCtx.setLineDash([]);

    for(const range of tokyoRanges){
      const startX=chart.timeScale().timeToCoordinate(range.firstTime);
      const endX=chart.timeScale().timeToCoordinate(range.nextStart);

      const x1=Number.isFinite(startX)?Math.max(0,startX):0;
      const x2=Number.isFinite(endX)?Math.min(plotWidth,endX):plotWidth;

      if(x2<=0||x1>=plotWidth||x2<=x1)continue;

      const highY=state.candleSeries.priceToCoordinate(range.high);
      const lowY=state.candleSeries.priceToCoordinate(range.low);

      if(Number.isFinite(highY)){
        tokyoCtx.beginPath();
        tokyoCtx.strokeStyle="#e4b34f";
        tokyoCtx.moveTo(x1,highY);
        tokyoCtx.lineTo(x2,highY);
        tokyoCtx.stroke();
      }

      if(Number.isFinite(lowY)){
        tokyoCtx.beginPath();
        tokyoCtx.strokeStyle="#55c7ff";
        tokyoCtx.moveTo(x1,lowY);
        tokyoCtx.lineTo(x2,lowY);
        tokyoCtx.stroke();
      }
    }
  }  // Session markers: keep only session start and end markers.
  function addSessionMarkers(){
    if(!state.candles.length)return;

    const first=state.candles[0].time;
    const last=state.candles[state.candles.length-1].time;

    const configs=[
      {zone:"Asia/Tokyo",start:[9,0],end:[15,0],label:"Tokyo",color:"#e4b34f"},
      {zone:"Europe/London",start:[8,0],end:[16,30],label:"London",color:"#4f9cf5"},
      {zone:"America/New_York",start:[9,30],end:[16,0],label:"New York",color:"#bb82ef"}
    ];

    const times=state.candles.map(c=>c.time);
    const markers=[];

    const findCandleIndex=target=>{
      let low=0;
      let high=times.length;

      while(low<high){
        const mid=(low+high)>>1;

        if(times[mid]<target)low=mid+1;
        else high=mid;
      }

      return low<times.length?low:-1;
    };

    for(
      let day=Math.floor(first/86400)*86400;
      day<=last+86400;
      day+=86400
    ){
      const date=new Date(day*1000);

      for(const cfg of configs){
        const sessionStart=localTimeToUtc(date,cfg.zone,...cfg.start);
        const sessionEnd=localTimeToUtc(date,cfg.zone,...cfg.end);

        if(sessionStart>=first&&sessionStart<=last){
          const startIndex=findCandleIndex(sessionStart);

          if(startIndex>=0){
            markers.push({
              time:times[startIndex],
              position:"belowBar",
              color:cfg.color,
              shape:"arrowUp",
              text:cfg.label
            });
          }
        }

        if(sessionEnd>=first&&sessionEnd<=last){
          const endIndex=findCandleIndex(sessionEnd);

          if(endIndex>=0){
            markers.push({
              time:times[endIndex],
              position:"aboveBar",
              color:cfg.color,
              shape:"arrowDown",
              text:cfg.label
            });
          }
        }
      }
    }

    const uniqueMarkers=new Map();

    markers.forEach(marker=>{
      const key=[
        marker.time,
        marker.position,
        marker.shape,
        marker.text||""
      ].join("|");

      if(!uniqueMarkers.has(key)){
        uniqueMarkers.set(key,marker);
      }
    });

    const finalMarkers=Array.from(uniqueMarkers.values())
      .sort((a,b)=>a.time-b.time);

    if(state.markers){
      state.markers.setMarkers(finalMarkers);
    }else{
      state.markers=LightweightCharts.createSeriesMarkers(
        state.candleSeries,
        finalMarkers
      );
    }
  }

  function connectLive(){
    if(state.socket){
      try{state.socket.close();}catch{}
    }

    clearInterval(state.pingTimer);
    clearTimeout(state.reconnectTimer);
    setStatus("در حال اتصال زنده به XT…");

    const ws=new WebSocket(WS_URL);
    state.socket=ws;

    ws.onopen=()=>{
      setStatus("اتصال زنده برقرار","connected");

      ws.send(JSON.stringify({
        method:"SUBSCRIBE",
        params:[`trade@${state.symbol}`],
        id:"xt-chart"
      }));

      state.pingTimer=setInterval(()=>{
        if(ws.readyState===WebSocket.OPEN)ws.send("ping");
      },20000);
    };

    ws.onmessage=event=>{
      if(event.data==="pong"||event.data==="ping")return;

      try{
        const msg=JSON.parse(event.data);
        const topic=String(msg.topic||msg.event||"");

        if(!topic.startsWith("trade@")&&topic!=="trade")return;

        const d=msg.data||{};
        const price=Number(d.p);
        const qty=Number(d.q||0);
        const time=secTime(d.t||Date.now());

        if(!Number.isFinite(price)||price<=0)return;

        updateLiveCandle(price,qty,time);

      }catch(e){
        console.debug("WS message skipped",e);
      }
    };

    ws.onerror=()=>setStatus("خطای اتصال زنده","error");

    ws.onclose=()=>{
      setStatus("اتصال قطع شد؛ تلاش مجدد…","error");
      clearInterval(state.pingTimer);
      state.reconnectTimer=setTimeout(connectLive,3000);
    };
  }

  function updateLiveCandle(price,qty,time){
    const interval=INTERVAL_MS[state.interval];
    const bucket=Math.floor(time*1000/interval)*interval/1000;

    let last=state.candles[state.candles.length-1];
    let isNewCandle=false;

    if(!last||bucket>last.time){
      isNewCandle=true;

      last={
        time:bucket,
        open:last?last.close:price,
        high:price,
        low:price,
        close:price,
        volume:0
      };

      state.candles.push(last);

    }else if(bucket<last.time){
      return;
    }

    last.high=Math.max(last.high,price);
    last.low=Math.min(last.low,price);
    last.close=price;
    last.volume+=qty;

    state.candleSeries.update({
      time:last.time,open:last.open,high:last.high,low:last.low,close:last.close
    });

    state.volumeSeries.update({
      time:last.time,
      value:last.volume,
      color:last.close>=last.open?"#20c99755":"#f0656555"
    });

    // Refresh markers only when a new candle opens.
    if(isNewCandle){
      addSessionMarkers();
    }

    // Update cached Tokyo high/low on each tick, but redraw only on candle change.
    const tokyoChanged=updateActiveTokyoRange(last);

    if(isNewCandle&&tokyoChanged){
      renderTokyoRangeLines();
    }    if($("emaToggle").checked){
      const k=2/(getEmaPeriod()+1);

      state.emaLast=state.emaLast==null
        ? price
        : price*k+state.emaLast*(1-k);

      state.emaSeries.update({
        time:last.time,
        value:state.emaLast
      });
    }

    // Incremental SMMA update.
    if($("smmaToggle").checked){
      const period=getSmmaPeriod();

      if(isNewCandle){
        state.smmaPrevious=state.smmaLast;
      }

      if(
        state.candles.length>=period &&
        Number.isFinite(state.smmaPrevious)
      ){
        state.smmaLast=(
          state.smmaPrevious*(period-1)+last.close
        )/period;

        state.smmaSeries.update({
          time:last.time,
          value:state.smmaLast
        });

      }else if(state.candles.length>=period){
        refreshSmma();
      }
    }

    $("lastPrice").textContent=fmtPrice(price);
    $("lastUpdate").textContent=new Date(time*1000).toLocaleTimeString();

    updatePositionLines();

    clearTimeout(state.cacheSaveTimer);
    state.cacheSaveTimer=setTimeout(()=>writeCache(state.candles),1200);
  }

  async function loadTicker(){
    try{
      const res=await fetch(API+"/q/ticker?symbol="+encodeURIComponent(state.symbol));
      if(!res.ok)throw new Error("Ticker HTTP "+res.status);

      const json=await res.json();
      const d=json.result||json.data||{};
      const last=Number(d.c);
      const open=Number(d.o);

      if(Number.isFinite(last))$("lastPrice").textContent=fmtPrice(last);

      if(Number.isFinite(last)&&Number.isFinite(open)&&open){
        const ch=(last-open)/open*100;
        $("change24h").textContent=(ch>=0?"+":"")+ch.toFixed(2)+"%";
        $("change24h").className=ch>=0?"up":"down";
      }

      if(Number.isFinite(+d.h))$("high24h").textContent=fmtPrice(+d.h);
      if(Number.isFinite(+d.l))$("low24h").textContent=fmtPrice(+d.l);

    }catch(e){
      console.warn("Ticker unavailable",e);
    }
  }

  function updatePositionLines(){
    const entry=Number($("entryInput").value);
    const stop=Number($("stopInput").value);
    const target=Number($("targetInput").value);

    for(const [key,value,color,title] of [
      ["entryLine",entry,"#e5e7eb","Entry"],
      ["stopLine",stop,"#f06565","Stop"],
      ["targetLine",target,"#20c997","Target"]
    ]){
      if(state[key]){
        state.candleSeries.removePriceLine(state[key]);
        state[key]=null;
      }

      if(Number.isFinite(value)&&value>0){
        state[key]=state.candleSeries.createPriceLine({
          price:value,
          color,
          lineWidth:2,
          lineStyle:LightweightCharts.LineStyle.Dashed,
          axisLabelVisible:true,
          title
        });
      }
    }

    if(entry>0&&stop>0&&target>0){
      const risk=Math.abs(entry-stop)/entry*100;
      const reward=Math.abs(target-entry)/entry*100;

      const valid=state.direction==="long"
        ? stop<entry&&target>entry
        : stop>entry&&target<entry;

      $("riskPct").textContent=risk.toFixed(2)+"%";
      $("rewardPct").textContent=reward.toFixed(2)+"%";
      $("rrValue").textContent=valid&&risk>0
        ? (reward/risk).toFixed(2)+"R"
        : "جهت نامعتبر";

    }else{
      $("riskPct").textContent="—";
      $("rewardPct").textContent="—";
      $("rrValue").textContent="—";
    }

    positionStopDragHandle();
    positionTargetDragHandle();
    renderFib();
  }

  function setDirection(direction){
    state.direction=direction;

    $("longBtn").classList.toggle("active",direction==="long");
    $("shortBtn").classList.toggle("active",direction==="short");

    updatePositionLines();
  }

  // Position defaults: stop distance 0.34% from entry and target at 3R.
  function measureAtPrice(entry, selectedCandleTime){
    const selectedTime=typeof selectedCandleTime==="number"
      ? Math.floor(selectedCandleTime)
      : selectedCandleTime && typeof selectedCandleTime==="object"
        ? Math.floor(Date.UTC(
            selectedCandleTime.year,
            selectedCandleTime.month-1,
            selectedCandleTime.day
          )/1000)
        : NaN;

    if(!Number.isFinite(selectedTime)){
      $("dataStatus").textContent="خطا: زمان کندل انتخاب‌شده دریافت نشد؛ دوباره روی خود کندل کلیک کن.";
      return false;
    }

    if(!state.candles.some(c=>Number(c.time)===selectedTime)){
      $("dataStatus").textContent="خطا: کندل انتخاب‌شده در تاریخچه پیدا نشد. پس از تکمیل تاریخچه دوباره تلاش کن.";
      return false;
    }

    if(!Number.isFinite(entry)||entry<=0){
      $("dataStatus").textContent="خطا: قیمت ورود معتبر نیست.";
      return false;
    }

    const isLong=state.direction==="long";
    const stop=entry*(isLong
      ? 1-POSITION_STOP_PERCENT/100
      : 1+POSITION_STOP_PERCENT/100);

    const riskDistance=Math.abs(entry-stop);
    const target=entry+(isLong?1:-1)*riskDistance*POSITION_RR;

    if(!Number.isFinite(stop)||stop<=0||!Number.isFinite(target)||target<=0){
      $("dataStatus").textContent="خطا: قیمت استاپ یا تارگت معتبر نیست.";
      return false;
    }

    $("entryInput").value=entry.toFixed(8);
    $("stopInput").value=stop.toFixed(8);
    $("targetInput").value=target.toFixed(8);

    updatePositionLines();

    const candleDate=new Date(selectedTime*1000).toLocaleString("fa-IR");
    $("dataStatus").textContent=
      `ورود روی کندل ${candleDate} · فاصله استاپ ${POSITION_STOP_PERCENT.toFixed(2)}٪ · تارگت ${POSITION_RR}R`;

    return true;
  }

  // Compound calculator: fixed RR 2.0, no exchange fees.
  const COMPOUND_KEY = "xt-chart-compound-v1";

  let compound = {
    initial:200,
    risk:3.5,
    rr:2,
    stop:1.01,
    fee:0,
    trades:[]
  };

  function money(value){
    return (value<0?"-":"")+"$"+Math.abs(value).toLocaleString("en-US",{
      minimumFractionDigits:2,
      maximumFractionDigits:2
    });
  }

  function readCompoundInputs(){
    const capital=Number($("compoundCapital").value);
    const risk=Number($("compoundRisk").value);
    const stop=Number($("compoundStop").value);

    return {
      initial:Number.isFinite(capital)&&capital>0?capital:200,
      risk:Number.isFinite(risk)?Math.max(0,Math.min(100,risk)):3.5,
      rr:2,
      stop:Number.isFinite(stop)&&stop>0?stop:1.01,
      fee:0
    };
  }  function saveCompound(){
    localStorage.setItem(COMPOUND_KEY,JSON.stringify(compound));
  }

  function loadCompound(){
    try{
      const saved=JSON.parse(localStorage.getItem(COMPOUND_KEY)||"null");

      if(saved&&Array.isArray(saved.trades)){
        compound={...compound,...saved,trades:saved.trades,rr:2,fee:0};
      }

    }catch(e){
      console.warn("Compound history could not be loaded",e);
    }

    $("compoundCapital").value=compound.initial;
    $("compoundRisk").value=compound.risk;
    $("compoundRR").value=2;
    $("compoundRR").disabled=true;
    $("compoundStop").value=compound.stop;
    $("compoundFee").value=0;
    $("compoundFee").disabled=true;

    renderCompound();
  }

  function compoundStats(){
    let equity=compound.initial;
    let peak=equity;
    let maxDD=0;
    let wins=0,losses=0;
    const rows=[];

    for(const trade of compound.trades){
      equity=trade.equityAfter;
      peak=Math.max(peak,equity);

      const dd=peak>0?(peak-equity)/peak*100:0;
      maxDD=Math.max(maxDD,dd);

      if(trade.outcome==="win")wins++;
      else losses++;

      rows.push({...trade,drawdown:dd});
    }

    return {
      equity,peak,maxDD,wins,losses,rows,
      pnl:equity-compound.initial,
      ret:compound.initial>0?(equity/compound.initial-1)*100:0
    };
  }

  function renderCompound(){
    const stats=compoundStats();
    const nextRisk=stats.equity*Math.max(0,compound.risk)/100;

    $("compoundEquity").textContent=money(stats.equity);
    $("compoundPnl").textContent=money(stats.pnl);
    $("compoundPnl").className=stats.pnl>=0?"positive-value":"negative-value";

    $("compoundReturn").textContent=stats.ret.toFixed(2)+"%";
    $("compoundReturn").className=stats.ret>=0?"positive-value":"negative-value";

    $("compoundDrawdown").textContent=stats.maxDD.toFixed(2)+"%";
    $("compoundNextRisk").textContent=money(nextRisk);

    $("compoundTradeCount").textContent=
      `${compound.trades.length.toLocaleString("fa-IR")} معامله ثبت شده · ${stats.wins} برد / ${stats.losses} باخت`;

    $("compoundCapital").disabled=compound.trades.length>0;
    $("compoundRR").value=2;
    $("compoundRR").disabled=true;
    $("compoundFee").value=0;
    $("compoundFee").disabled=true;

    const body=$("compoundRows");

    if(!stats.rows.length){
      body.innerHTML='<tr><td colspan="6" class="empty-row">هنوز معامله‌ای در محاسبه ثبت نشده است.</td></tr>';
      return;
    }

    body.innerHTML=stats.rows.slice().reverse().map(t=>
      `<tr>
        <td>${t.number}</td>
        <td class="${t.outcome==='win'?'positive-value':'negative-value'}">${t.outcome==='win'?'برد':'باخت'}</td>
        <td>${money(t.riskAmount)}</td>
        <td>${money(0)}</td>
        <td class="${t.pnl>=0?'positive-value':'negative-value'}">${money(t.pnl)}</td>
        <td>${money(t.equityAfter)}</td>
      </tr>`
    ).join("");
  }

  function addCompoundTrade(outcome){
    const params=readCompoundInputs();
    compound={...compound,...params,rr:2,fee:0};

    const previous=compound.trades.length
      ? compound.trades[compound.trades.length-1].equityAfter
      : compound.initial;

    if(previous<=0){
      alert("اکوییتی به صفر رسیده است؛ برای ادامه، محاسبه را ریست کن یا سرمایه اولیه جدید وارد کن.");
      return;
    }

    const riskAmount=previous*compound.risk/100;
    const notional=riskAmount/(compound.stop/100);
    const fees=0;

    const gross=outcome==="win"
      ? riskAmount*2
      : -riskAmount;

    const pnl=gross;
    const equityAfter=previous+pnl;

    const trade={
      number:compound.trades.length+1,
      outcome,
      riskAmount,
      notional,
      fees,
      gross,
      pnl,
      equityBefore:previous,
      equityAfter,
      riskPercent:compound.risk,
      rr:2,
      stopPercent:compound.stop,
      feePerSide:0,
      timestamp:Date.now()
    };

    compound.trades.push(trade);

    saveCompound();
    renderCompound();
  }

  function loadResultCounter(){
    try{
      const saved=JSON.parse(localStorage.getItem("xt-chart-results")||"{}");
      state.wins=Math.max(0,+saved.wins||0);
      state.losses=Math.max(0,+saved.losses||0);

    }catch{
      state.wins=0;
      state.losses=0;
    }

    renderResultCounter();
  }

  function renderResultCounter(){
    $("winsCount").textContent=state.wins;
    $("lossesCount").textContent=state.losses;
    $("totalCount").textContent=state.wins+state.losses;
  }

  function saveResultCounter(){
    localStorage.setItem("xt-chart-results",JSON.stringify({
      wins:state.wins,
      losses:state.losses
    }));

    renderResultCounter();
  }

  function updateSymbol(){
    state.symbol=$("symbolSelect").value;
    state.interval=$("intervalSelect").value;

    $("symbolTitle").textContent=state.symbol.toUpperCase().replace("_"," / ");
    $("chartSubtitle").textContent=`${state.symbol.toUpperCase()} · ${state.interval} · XT Futures`;

    state.candles=[];
    tokyoRanges=[];

    if(tokyoCtx){
      tokyoCtx.clearRect(0,0,tokyoCanvas.width,tokyoCanvas.height);
    }

    if(state.markers){
      state.markers.setMarkers([]);
    }

    state.candleSeries.setData([]);
    state.volumeSeries.setData([]);
    state.emaSeries.setData([]);
    state.emaLast=null;
    state.smmaSeries.setData([]);
    state.smmaLast=null;
    state.smmaPrevious=null;

    $("lastPrice").textContent="—";
    $("lastUpdate").textContent="—";
    $("change24h").textContent="—";
    $("high24h").textContent="—";
    $("low24h").textContent="—";

    updatePositionLines();
    clearFib();
    renderTokyoRangeLines();

    loadTicker();
    connectLive();
    loadOneYear();
  }

  $("symbolSelect").addEventListener("change",updateSymbol);
  $("intervalSelect").addEventListener("change",updateSymbol);
  $("loadYearBtn").addEventListener("click",loadOneYear);
  $("fitBtn").addEventListener("click",()=>chart.timeScale().fitContent());

  $("longBtn").addEventListener("click",()=>setDirection("long"));
  $("shortBtn").addEventListener("click",()=>setDirection("short"));

  ["entryInput","stopInput","targetInput"].forEach(id=>
    $(id).addEventListener("input",updatePositionLines)
  );

  $("emaToggle").addEventListener("change",refreshEma);
  $("emaPeriod").addEventListener("change",refreshEma);

  $("smmaToggle").addEventListener("change",refreshSmma);
  $("smmaPeriod").addEventListener("change",refreshSmma);

  $("longMeasureBtn").addEventListener("click",()=>{
    state.toolMode="long";

    setDirection("long");

    $("longMeasureBtn").classList.add("tool-active");
    $("shortMeasureBtn").classList.remove("tool-active");

    $("dataStatus").textContent="ابزار LONG فعال است؛ نقطه ورود را روی نمودار انتخاب کن.";
  });

  $("fibMeasureBtn").addEventListener("click",()=>{
    state.toolMode="fib";
    clearFib();

    $("fibMeasureBtn").classList.add("tool-active");
    $("longMeasureBtn").classList.remove("tool-active");
    $("shortMeasureBtn").classList.remove("tool-active");

    $("dataStatus").textContent="فیبوناچی فعال است؛ نقطه اول موج و سپس نقطه دوم موج را روی نمودار انتخاب کن.";
  });  $("shortMeasureBtn").addEventListener("click",()=>{
    state.toolMode="short";

    setDirection("short");

    $("shortMeasureBtn").classList.add("tool-active");
    $("longMeasureBtn").classList.remove("tool-active");

    $("dataStatus").textContent="ابزار SHORT فعال است؛ نقطه ورود را روی نمودار انتخاب کن.";
  });

  $("winBtn").addEventListener("click",()=>{
    state.wins++;
    saveResultCounter();
    addCompoundTrade("win");
  });

  $("lossBtn").addEventListener("click",()=>{
    state.losses++;
    saveResultCounter();
    addCompoundTrade("loss");
  });

  ["compoundCapital","compoundRisk","compoundStop"].forEach(id=>{
    $(id).addEventListener("change",()=>{
      compound={...compound,...readCompoundInputs(),rr:2,fee:0};
      saveCompound();
      renderCompound();
    });
  });

  $("resetCompoundBtn").addEventListener("click",()=>{
    if(!confirm("تمام معاملات ثبت‌شده در ماشین‌حساب سود مرکب پاک شوند؟ شمارنده برد و باخت جداگانه باقی می‌ماند."))return;

    compound.trades=[];
    compound={...compound,...readCompoundInputs(),rr:2,fee:0};

    saveCompound();
    renderCompound();
  });

  chart.subscribeClick(param=>{
    if(!state.toolMode)return;

    if(!param.point || param.time===undefined || param.time===null){
      $("dataStatus").textContent="روی خود کندل (بدنه یا سایه) کلیک کن؛ نقطه انتخاب‌شده زمان کندل ندارد.";
      return;
    }

    const price=state.candleSeries.coordinateToPrice(param.point.y);

    if(!Number.isFinite(price)||price<=0){
      $("dataStatus").textContent="قیمت ورود از محل کلیک قابل تشخیص نیست؛ دوباره روی نمودار کلیک کن.";
      return;
    }

    if(state.toolMode==="fib"){
      state.fibPoints.push({time:param.time,price});

      if(state.fibPoints.length===2){
        state.toolMode=null;
        $("fibMeasureBtn").classList.remove("tool-active");
        $("dataStatus").textContent="فیبوناچی رسم شد: سطوح ۰، ۰٫۳۸۲ و ۱. برای رسم مجدد ابزار فیبو را انتخاب کن.";
      }else{
        $("dataStatus").textContent="نقطه اول ثبت شد؛ نقطه دوم موج را انتخاب کن.";
      }

      renderFib();
      return;
    }

    const selectedDirection=state.toolMode;
    setDirection(selectedDirection);

    const success=measureAtPrice(price,param.time);

    if(!success)return;

    state.toolMode=null;

    $("longMeasureBtn").classList.remove("tool-active");
    $("shortMeasureBtn").classList.remove("tool-active");
  });

  loadCompound();
  loadResultCounter();
  updateSymbol();
})();