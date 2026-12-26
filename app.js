```javascript
  // بخش ۲ از ۴
  async function openDB(){
    return new Promise((resolve,reject)=>{
      const request=indexedDB.open("xt-futures-chart",1);
      request.onupgradeneeded=()=>{
        const db=request.result;
        if(!db.objectStoreNames.contains("candles")){
          db.createObjectStore("candles",{keyPath:"key"});
        }
      };
      request.onsuccess=()=>resolve(request.result);
      request.onerror=()=>reject(request.error);
    });
  }

  async function cacheCandles(){
    if(!state.db)return;
    const key=`xtchart:${state.symbol}:${state.interval}:1y`;
    return new Promise(resolve=>{
      const tx=state.db.transaction("candles","readwrite");
      tx.objectStore("candles").put({key,candles:state.candles,updated:Date.now()});
      tx.oncomplete=resolve;
      tx.onerror=resolve;
    });
  }

  async function readCache(){
    if(!state.db)return null;
    const key=`xtchart:${state.symbol}:${state.interval}:1y`;
    return new Promise(resolve=>{
      const tx=state.db.transaction("candles","readonly");
      const req=tx.objectStore("candles").get(key);
      req.onsuccess=()=>resolve(req.result?.candles||null);
      req.onerror=()=>resolve(null);
    });
  }

  async function fetchKlines(startTime,endTime){
    const url=new URL(API+"/q/kline");
    url.searchParams.set("symbol",state.symbol);
    url.searchParams.set("interval",state.interval);
    if(startTime)url.searchParams.set("from",String(startTime));
    if(endTime)url.searchParams.set("to",String(endTime));

    const response=await fetch(url.toString());
    if(!response.ok)throw new Error(`HTTP ${response.status}`);
    const json=await response.json();

    const rows=Array.isArray(json)?json:
      json?.result?.data||json?.result?.list||json?.data||json?.list||[];

    if(!Array.isArray(rows))throw new Error("Invalid kline response");

    return rows.map(normalizeKline)
      .filter(c=>c.time&&Number.isFinite(c.open)&&Number.isFinite(c.high)&&
        Number.isFinite(c.low)&&Number.isFinite(c.close))
      .sort((a,b)=>a.time-b.time);
  }

  async function loadYear(){
    if(state.loading)return;
    state.loading=true;
    showLoading(true);
    setStatus("در حال دریافت اطلاعات...","loading");

    try{
      const cached=await readCache();
      if(cached?.length){
        state.candles=cached;
        renderCandles();
      }

      const now=Math.floor(Date.now()/1000);
      const yearAgo=now-365*24*60*60;
      const interval=INTERVAL_MS[state.interval]/1000;
      const chunkSeconds=30*24*60*60;
      const all=[];

      for(let from=yearAgo;from<now;from+=chunkSeconds){
        const to=Math.min(from+chunkSeconds,now);
        const part=await fetchKlines(from,to);
        all.push(...part);
      }

      const unique=new Map();
      all.forEach(c=>unique.set(c.time,c));
      state.candles=[...unique.values()].sort((a,b)=>a.time-b.time);

      if(!state.candles.length)throw new Error("No candle data");

      await cacheCandles();
      renderCandles();
      setStatus("متصل · اطلاعات به‌روز شد","connected");
    }catch(error){
      console.error("Load history error:",error);
      if(!state.candles.length){
        setStatus("خطا در دریافت اطلاعات","error");
      }else{
        setStatus("اطلاعات ذخیره‌شده نمایش داده می‌شود","warning");
      }
    }finally{
      state.loading=false;
      showLoading(false);
    }
  }

  function calculateEMA(candles,period=20){
    if(candles.length<period)return [];
    const multiplier=2/(period+1);
    let ema=candles.slice(0,period).reduce((sum,c)=>sum+c.close,0)/period;
    const result=[];
    for(let i=period-1;i<candles.length;i++){
      if(i===period-1){
        result.push({time:candles[i].time,value:ema});
      }else{
        ema=(candles[i].close-ema)*multiplier+ema;
        result.push({time:candles[i].time,value:ema});
      }
    }
    return result;
  }

  function calculateSMMA(candles,period=20){
    if(candles.length<period)return [];
    let smma=candles.slice(0,period).reduce((sum,c)=>sum+c.close,0)/period;
    const result=[{time:candles[period-1].time,value:smma}];
    for(let i=period;i<candles.length;i++){
      smma=(smma*(period-1)+candles[i].close)/period;
      result.push({time:candles[i].time,value:smma});
    }
    return result;
  }

  function updateIndicators(){
    const ema=calculateEMA(state.candles);
    const smma=calculateSMMA(state.candles);
    state.emaSeries.setData(ema);
    state.smmaSeries.setData(smma);
    state.emaLast=ema.at(-1)?.value??null;
    state.smmaLast=smma.at(-1)?.value??null;
  }

  function renderCandles(){
    if(!state.candles.length)return;

    state.candleSeries.setData(state.candles.map(c=>({
      time:c.time,open:c.open,high:c.high,low:c.low,close:c.close
    })));

    state.volumeSeries.setData(state.candles.map(c=>({
      time:c.time,value:c.volume,
      color:c.close>=c.open?"rgba(32,201,151,.35)":"rgba(240,101,101,.35)"
    })));

    updateIndicators();
    addSessionMarkers();
    chart.timeScale().fitContent();
    updatePositionLines();
    renderFib();
  }

  function addSessionMarkers(){
    if(!state.candles.length)return;

    const markers=[];
    const seen=new Set();

    state.candles.forEach(c=>{
      const date=new Date(c.time*1000);
      const utcHour=date.getUTCHours();
      const utcMinute=date.getUTCMinutes();
      const minuteOfDay=utcHour*60+utcMinute;

      // Session start/end markers only; no session high/low horizontal lines.
      const sessions=[
        {name:"Tokyo",start:0,end:9*60},
        {name:"London",start:8*60,end:17*60},
        {name:"New York",start:13*60,end:22*60}
      ];

      sessions.forEach(session=>{
        const startKey=`${date.toISOString().slice(0,10)}-${session.name}-start`;
        const endKey=`${date.toISOString().slice(0,10)}-${session.name}-end`;

        if(minuteOfDay===session.start&&!seen.has(startKey)){
          seen.add(startKey);
          markers.push({
            time:c.time,position:"belowBar",color:"#55c7ff",
            shape:"arrowUp",text:session.name+" شروع"
          });
        }

        if(minuteOfDay===session.end&&!seen.has(endKey)){
          seen.add(endKey);
          markers.push({
            time:c.time,position:"aboveBar",color:"#f5c451",
            shape:"arrowDown",text:session.name+" پایان"
          });
        }
      });
    });

    markers.sort((a,b)=>a.time-b.time);
    state.candleSeries.setMarkers(markers);
  }

  function updatePositionLines(){
    const entry=Number($("entryInput").value);
    const stop=Number($("stopInput").value);
    const target=Number($("targetInput").value);

    if(state.entryLine){
      state.candleSeries.removePriceLine(state.entryLine);
      state.entryLine=null;
    }
    if(state.stopLine){
      state.candleSeries.removePriceLine(state.stopLine);
      state.stopLine=null;
    }
    if(state.targetLine){
      state.candleSeries.removePriceLine(state.targetLine);
      state.targetLine=null;
    }

    if(!Number.isFinite(entry)||entry<=0){
      positionStopDragHandle();
      positionTargetDragHandle();
      return;
    }

    state.entryLine=state.candleSeries.createPriceLine({
      price:entry,color:"#55c7ff",lineWidth:2,lineStyle:LightweightCharts.LineStyle.Solid,
      axisLabelVisible:true,title:"ENTRY"
    });

    if(Number.isFinite(stop)&&stop>0){
      state.stopLine=state.candleSeries.createPriceLine({
        price:stop,color:"#f06565",lineWidth:2,lineStyle:LightweightCharts.LineStyle.Solid,
        axisLabelVisible:true,title:"STOP"
      });
    }

    if(Number.isFinite(target)&&target>0){
      state.targetLine=state.candleSeries.createPriceLine({
        price:target,color:"#20c997",lineWidth:2,lineStyle:LightweightCharts.LineStyle.Solid,
        axisLabelVisible:true,title:"TARGET"
      });
    }

    positionStopDragHandle();
    positionTargetDragHandle();
  }

  function calculatePosition(){
    const entry=Number($("entryInput").value);
    const stop=Number($("stopInput").value);
    const target=Number($("targetInput").value);
    const balance=Number($("balanceInput")?.value||200);
    const riskPercent=Number($("riskInput")?.value||3.5);

    if(!Number.isFinite(entry)||entry<=0||
       !Number.isFinite(stop)||stop<=0||
       !Number.isFinite(target)||target<=0||
       !Number.isFinite(balance)||balance<=0){
      $("positionResult").textContent="اطلاعات ورود، استاپ و موجودی را بررسی کن.";
      return;
    }

    const distance=Math.abs(entry-stop);
    const stopPercent=distance/entry*100;
    const targetPercent=Math.abs(target-entry)/entry*100;
    const rr=distance>0?Math.abs(target-entry)/distance:0;
    const riskAmount=balance*riskPercent/100;
    const quantity=distance>0?riskAmount/distance:0;
    const notional=quantity*entry;
    const leverage=balance>0?notional/balance:0;
    const profit=quantity*Math.abs(target-entry);

    $("positionResult").innerHTML=`
      <div class="result-grid">
        <div><span>فاصله استاپ</span><strong>${stopPercent.toFixed(3)}%</strong></div>
        <div><span>فاصله تارگت</span><strong>${targetPercent.toFixed(3)}%</strong></div>
        <div><span>ریسک دلاری</span><strong>$${riskAmount.toFixed(2)}</strong></div>
        <div><span>سود احتمالی</span><strong>$${profit.toFixed(2)}</strong></div>
        <div><span>حجم پوزیشن</span><strong>$${notional.toFixed(2)}</strong></div>
        <div><span>اهرم تقریبی</span><strong>${leverage.toFixed(2)}x</strong></div>
        <div><span>ریسک به ریوارد</span><strong>${rr.toFixed(2)}R</strong></div>
      </div>`;
  }  function extractRows(json) {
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

    const controller=new AbortController();    const timeout=setTimeout(()=>controller.abort(),20000);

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

  // Session markers: keep only session start and end markers.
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
  }  function connectLive(){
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

    if($("emaToggle").checked){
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
      const valid=Number.isFinite(value)&&value>0;
      const previous=state[key+"Value"];

      if(valid&&previous===value&&state[key])continue;
      if(!valid&& !state[key])continue;

      if(state[key]){
        state.candleSeries.removePriceLine(state[key]);
        state[key]=null;
      }

      state[key+"Value"]=valid?value:null;
      if(valid){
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
  }

  function setDirection(direction){
    state.direction=direction;

    $("longBtn").classList.toggle("active",direction==="long");
    $("shortBtn").classList.toggle("active",direction==="short");

    updatePositionLines();
  }

  // Position defaults: stop distance 0.804% from entry and target at 2.2R.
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

    const isLong=state.direction==="long";    const stop=entry*(isLong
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
      `ورود روی کندل ${candleDate} · فاصله استاپ ${POSITION_STOP_PERCENT.toFixed(3)}٪ · تارگت ${POSITION_RR}R`;

    return true;
  }

  // Compound calculator: fixed RR 2.0, no exchange fees.
  const COMPOUND_KEY = "xt-chart-compound-v1";

  let compound = {    initial:200,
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
  }

  function saveCompound(){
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