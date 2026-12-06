(() => {
  "use strict";

  const API = "https://xt-chart-proxy.arman8256.workers.dev/future/market/v1/public";
  const WS_URL = "wss://fstream.xt.com/ws/market";
  const INTERVAL_MS = {"1m":60000,"5m":300000,"15m":900000,"30m":1800000,"1h":3600000,"4h":14400000,"1d":86400000};
  const $ = id => document.getElementById(id);

  const state = {
    symbol:"btc_usdt", interval:"5m", candles:[], direction:"long", socket:null,
    reconnectTimer:null, pingTimer:null, candleSeries:null, volumeSeries:null,
    emaSeries:null, emaLast:null, entryLine:null, stopLine:null, targetLine:null,
    markers:null, db:null, loading:false, toolMode:null, wins:0, losses:0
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

  chart.priceScale("volume").applyOptions({scaleMargins:{top:0.82,bottom:0},visible:false});

  new ResizeObserver(() => chart.applyOptions({
    width:chartEl.clientWidth,
    height:chartEl.clientHeight
  })).observe(chartEl);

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
    const n=Number(raw);
    if(!Number.isFinite(n)) return 0;
    return n>1e12?Math.floor(n/1000):Math.floor(n);
  }

  function normalizeKline(row) {
    if(Array.isArray(row)) {
      return {
        time:secTime(row[0]),
        open:+row[1],
        high:+row[2],
        low:+row[3],
        close:+row[4],
        volume:+row[5]||0
      };
    }

    return {
      time:secTime(row.t??row.time??row.timestamp),
      open:+row.o,
      high:+row.h,
      low:+row.l,
      close:+row.c,
      volume:+(row.a??row.volume??0)
    };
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
      const response=await fetch(url,{
        signal:controller.signal,
        mode:"cors"
      });

      const body=await response.text();

      if(!response.ok) {
        throw new Error("XT HTTP "+response.status+": "+body.slice(0,160));
      }

      let json;

      try {
        json=JSON.parse(body);
      } catch {
        throw new Error("پاسخ تاریخچه JSON معتبر نیست.");
      }

      if(json.returnCode!==undefined && Number(json.returnCode)!==0) {
        throw new Error(json.msgInfo||json.error?.msg||"XT API خطا برگرداند");
      }

      return extractRows(json)
        .map(normalizeKline)
        .filter(c=>c.time>0 && [c.open,c.high,c.low,c.close].every(Number.isFinite));

    } catch(e) {
      if(e.name==="AbortError") {
        throw new Error("پاسخ API کندل‌ها در ۲۰ ثانیه نرسید.");
      }

      if(e instanceof TypeError) {
        throw new Error("اتصال به API کندل XT برقرار نشد؛ شبکه یا CORS را بررسی کن.");
      }

      throw e;

    } finally {
      clearTimeout(timeout);
    }
  }

  function cacheKey() {
    return `xtchart:${state.symbol}:${state.interval}:1y`;
  }

  function openDB() {
    if(state.db) return Promise.resolve(state.db);

    return new Promise((resolve,reject)=>{
      const req=indexedDB.open("XTChartCache",1);

      req.onupgradeneeded=()=>{
        if(!req.result.objectStoreNames.contains("candles")) {
          req.result.createObjectStore("candles");
        }
      };

      req.onsuccess=()=>{
        state.db=req.result;
        resolve(state.db);
      };

      req.onerror=()=>reject(req.error);
    });
  }

  async function readCache() {
    try {
      const db=await openDB();

      return await new Promise(resolve=>{
        const req=db.transaction("candles")
          .objectStore("candles")
          .get(cacheKey());

        req.onsuccess=()=>resolve(Array.isArray(req.result)?req.result:[]);
        req.onerror=()=>resolve([]);
      });

    } catch(e) {
      console.warn("IndexedDB read failed",e);
      return [];
    }
  }

  async function writeCache(rows) {
    try {
      const db=await openDB();

      await new Promise(resolve=>{
        const tx=db.transaction("candles","readwrite");

        tx.objectStore("candles").put(rows,cacheKey());

        tx.oncomplete=resolve;
        tx.onerror=resolve;
        tx.onabort=resolve;
      });

    } catch(e) {
      console.warn("IndexedDB write failed",e);
    }
  }

  function mergeCandles(a,b) {
    const map=new Map(a.map(c=>[c.time,c]));

    for(const c of b) map.set(c.time,c);

    return [...map.values()].sort((x,y)=>x.time-y.time);
  }

  async function loadOneYear() {
    if(state.loading) return;

    state.loading=true;
    showLoading(true);

    try {
      let rows=await readCache();

      const yearStart=Math.floor((Date.now()-365*86400000)/1000);
      const step=INTERVAL_MS[state.interval];

      const maxPages=Math.min(
        Math.ceil(365*86400000/(step*1500))+8,
        500
      );

      rows=rows.filter(c=>c.time>=yearStart)
        .sort((a,b)=>a.time-b.time);

      if(rows.length) {
        state.candles=rows;
        renderCandles();

        $("dataStatus").textContent=
          `${rows.length.toLocaleString()} کندل از حافظه مرورگر؛ در حال بررسی داده‌های جدید…`;
      } else {
        $("dataStatus").textContent="دریافت اولیه تاریخچه یک‌ساله از XT…";
      }

      const cachedNewest=rows.length?rows[rows.length-1].time:0;

      let endMs=Date.now();
      let page=0;
      let oldestSeen=Infinity;

      while(page<maxPages) {
        const batch=await fetchKlines(
          state.symbol,
          state.interval,
          endMs,
          1500
        );

        if(!batch.length) break;

        const sorted=batch.sort((a,b)=>a.time-b.time);
        const oldest=sorted[0].time;

        if(oldest>=oldestSeen) break;

        oldestSeen=oldest;

        rows=mergeCandles(rows,sorted)
          .filter(c=>c.time>=yearStart);

        state.candles=rows;

        await writeCache(rows);

        $("dataStatus").textContent=
          `به‌روزرسانی تاریخچه: ${rows.length.toLocaleString()} کندل · صفحه ${page+1}`;

        if(
          (cachedNewest && oldest<=cachedNewest) ||
          oldest<=yearStart ||
          batch.length<1500
        ) break;

        endMs=oldest*1000-1;
        page++;

        await new Promise(r=>setTimeout(r,180));
      }

      page=0;

      while(
        rows.length &&
        rows[0].time>yearStart &&
        page<maxPages
      ) {
        endMs=rows[0].time*1000-1;

        const batch=await fetchKlines(
          state.symbol,
          state.interval,
          endMs,
          1500
        );

        if(!batch.length) break;

        const sorted=batch.sort((a,b)=>a.time-b.time);
        const oldest=sorted[0].time;

        rows=mergeCandles(rows,sorted)
          .filter(c=>c.time>=yearStart);

        state.candles=rows;

        await writeCache(rows);

        $("dataStatus").textContent=
          `تکمیل تاریخچه: ${rows.length.toLocaleString()} کندل · صفحه ${page+1}`;

        if(oldest<=yearStart || batch.length<1500) break;

        page++;

        await new Promise(r=>setTimeout(r,180));
      }

      if(!rows.length) {
        throw new Error("XT هیچ کندلی برنگرداند.");
      }

      state.candles=rows;

      await writeCache(rows);
      renderCandles();

      const first=new Date(rows[0].time*1000).toLocaleDateString();
      const last=new Date(rows[rows.length-1].time*1000).toLocaleDateString();

      $("dataStatus").textContent=
        `${rows.length.toLocaleString()} کندل ذخیره‌شده · ${first} تا ${last}`;

      setStatus("اتصال زنده برقرار · تاریخچه ذخیره شده","connected");

    } catch(e) {
      console.error("History error",e);

      $("dataStatus").textContent="خطا در دریافت: "+e.message;

      if(!state.candles.length) {
        setStatus("خطا در دریافت تاریخچه","error");
      }

    } finally {
      state.loading=false;
      showLoading(false);
    }
  }

  function getEmaPeriod() {
    return Math.max(
      2,
      Math.min(500,Math.floor(Number($("emaPeriod").value)||20))
    );
  }

  function refreshEma() {
    if(!$("emaToggle").checked || !state.candles.length) {
      state.emaSeries.setData([]);
      state.emaLast=null;
      state.emaSeries.applyOptions({visible:false});
      return;
    }

    const period=getEmaPeriod();
    const k=2/(period+1);

    let ema=state.candles[0].close;

    const points=state.candles.map(c=>{
      ema=c.close*k+ema*(1-k);
      return {time:c.time,value:ema};
    });

    state.emaLast=ema;

    state.emaSeries.applyOptions({
      visible:true,
      title:"EMA "+period
    });

    state.emaSeries.setData(points);
  }

  function renderCandles() {
    if(!state.candles.length) return;

    state.candleSeries.setData(
      state.candles.map(c=>({
        time:c.time,
        open:c.open,
        high:c.high,
        low:c.low,
        close:c.close
      }))
    );

    state.volumeSeries.setData(
      state.candles.map(c=>({
        time:c.time,
        value:c.volume,
        color:c.close>=c.open?"#20c99755":"#f0656555"
      }))
    );

    refreshEma();

    chart.timeScale().fitContent();

    updatePositionLines();
    addSessionMarkers();

    const last=state.candles[state.candles.length-1];

    $("lastPrice").textContent=fmtPrice(last.close);
    $("lastUpdate").textContent=new Date(last.time*1000).toLocaleString();
  }

  function partsAt(date,zone) {
    const p=new Intl.DateTimeFormat("en-GB",{
      timeZone:zone,
      year:"numeric",
      month:"2-digit",
      day:"2-digit",
      hour:"2-digit",
      minute:"2-digit",
      second:"2-digit",
      hourCycle:"h23"
    }).formatToParts(date);

    return Object.fromEntries(p.map(x=>[x.type,x.value]));
  }

  function localTimeToUtc(dayDate,zone,hour,minute) {
    const target=Date.UTC(
      dayDate.getUTCFullYear(),
      dayDate.getUTCMonth(),
      dayDate.getUTCDate(),
      hour,
      minute,
      0
    );

    let guess=target;

    for(let i=0;i<3;i++) {
      const p=partsAt(new Date(guess),zone);

      const represented=Date.UTC(
        +p.year,+p.month-1,+p.day,
        +p.hour,+p.minute,+p.second
      );

      guess+=target-represented;
    }

    return Math.floor(guess/1000);
  }

  function addSessionMarkers() {
    if(!state.candles.length) return;

    const first=state.candles[0].time;
    const last=state.candles[state.candles.length-1].time;

    const configs=[
      {zone:"Asia/Tokyo",start:[9,0],end:[15,0],label:"Tokyo",color:"#e4b34f"},
      {zone:"Europe/London",start:[8,0],end:[16,30],label:"London",color:"#4f9cf5"},
      {zone:"America/New_York",start:[9,30],end:[16,0],label:"New York",color:"#bb82ef"}
    ];

    const times=state.candles.map(c=>c.time);
    const markers=[];

    const findCandle=t=>{
      let lo=0,hi=times.length-1;

      while(lo<hi) {
        const mid=(lo+hi)>>1;

        if(times[mid]<t) lo=mid+1;
        else hi=mid;
      }

      return times[lo];
    };

    for(
      let day=Math.floor(first/86400)*86400;
      day<=last+86400;
      day+=86400
    ) {
      const date=new Date(day*1000);

      for(const cfg of configs) {
        for(const [kind,h,m] of [
          ["start",...cfg.start],
          ["end",...cfg.end]
        ]) {
          const t=localTimeToUtc(date,cfg.zone,h,m);

          if(t>=first&&t<=last) {
            markers.push({
              time:findCandle(t),
              position:kind==="start"?"belowBar":"aboveBar",
              color:cfg.color,
              shape:kind==="start"?"arrowUp":"arrowDown",
              text:cfg.label+" "+kind
            });
          }
        }
      }
    }

    markers.sort((a,b)=>a.time-b.time);

    if(state.markers) {
      state.markers.setMarkers(markers);
    } else {
      state.markers=LightweightCharts.createSeriesMarkers(
        state.candleSeries,
        markers
      );
    }
  }

  function connectLive() {
    if(state.socket) {
      try {
        state.socket.close();
      } catch {}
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
        if(ws.readyState===WebSocket.OPEN) {
          ws.send("ping");
        }
      },20000);
    };

    ws.onmessage=event=>{
      if(event.data==="pong"||event.data==="ping") return;

      try {
        const msg=JSON.parse(event.data);
        const topic=String(msg.topic||msg.event||"");

        if(!topic.startsWith("trade@")&&topic!=="trade") return;

        const d=msg.data||{};

        const price=Number(d.p);
        const qty=Number(d.q||0);
        const time=secTime(d.t||Date.now());

        if(!Number.isFinite(price)||price<=0) return;

        updateLiveCandle(price,qty,time);

      } catch(e) {
        console.debug("WS message skipped",e);
      }
    };

    ws.onerror=()=>{
      setStatus("خطای اتصال زنده","error");
    };

    ws.onclose=()=>{
      setStatus("اتصال قطع شد؛ تلاش مجدد…","error");

      clearInterval(state.pingTimer);

      state.reconnectTimer=setTimeout(connectLive,3000);
    };
  }

  function updateLiveCandle(price,qty,time) {
    const interval=INTERVAL_MS[state.interval];

    const bucket=Math.floor(time*1000/interval)*interval/1000;

    let last=state.candles[state.candles.length-1];

    if(!last||bucket>last.time) {
      last={
        time:bucket,
        open:last?last.close:price,
        high:price,
        low:price,
        close:price,
        volume:0
      };

      state.candles.push(last);

    } else if(bucket<last.time) {
      return;
    }

    last.high=Math.max(last.high,price);
    last.low=Math.min(last.low,price);
    last.close=price;
    last.volume+=qty;

    state.candleSeries.update({
      time:last.time,
      open:last.open,
      high:last.high,
      low:last.low,
      close:last.close
    });

    state.volumeSeries.update({
      time:last.time,
      value:last.volume,
      color:last.close>=last.open?"#20c99755":"#f0656555"
    });

    if($("emaToggle").checked) {
      const k=2/(getEmaPeriod()+1);

      state.emaLast=state.emaLast==null
        ?price
        :price*k+state.emaLast*(1-k);

      state.emaSeries.update({
        time:last.time,
        value:state.emaLast
      });
    }

    $("lastPrice").textContent=fmtPrice(price);
    $("lastUpdate").textContent=new Date(time*1000).toLocaleTimeString();

    updatePositionLines();

    clearTimeout(state.cacheSaveTimer);

    state.cacheSaveTimer=setTimeout(()=>{
      writeCache(state.candles);
    },1200);
  }

  async function loadTicker() {
    try {
      const res=await fetch(
        API+"/q/ticker?symbol="+encodeURIComponent(state.symbol)
      );

      if(!res.ok) throw new Error("Ticker HTTP "+res.status);

      const json=await res.json();
      const d=json.result||json.data||{};

      const last=Number(d.c);
      const open=Number(d.o);

      if(Number.isFinite(last)) {
        $("lastPrice").textContent=fmtPrice(last);
      }

      if(Number.isFinite(last)&&Number.isFinite(open)&&open) {
        const ch=(last-open)/open*100;

        $("change24h").textContent=
          (ch>=0?"+":"")+ch.toFixed(2)+"%";

        $("change24h").className=ch>=0?"up":"down";
      }

      if(Number.isFinite(+d.h)) {
        $("high24h").textContent=fmtPrice(+d.h);
      }

      if(Number.isFinite(+d.l)) {
        $("low24h").textContent=fmtPrice(+d.l);
      }

    } catch(e) {
      console.warn("Ticker unavailable",e);
    }
  }

  function updatePositionLines() {
    const entry=Number($("entryInput").value);
    const stop=Number($("stopInput").value);
    const target=Number($("targetInput").value);

    for(const [key,value,color,title] of [
      ["entryLine",entry,"#e5e7eb","Entry"],
      ["stopLine",stop,"#f06565","Stop"],
      ["targetLine",target,"#20c997","Target"]
    ]) {
      if(state[key]) {
        state.candleSeries.removePriceLine(state[key]);
        state[key]=null;
      }

      if(Number.isFinite(value)&&value>0) {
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

    if(entry>0&&stop>0&&target>0) {
      const risk=Math.abs(entry-stop)/entry*100;
      const reward=Math.abs(target-entry)/entry*100;

      const valid=state.direction==="long"
        ?stop<entry&&target>entry
        :stop>entry&&target<entry;

      $("riskPct").textContent=risk.toFixed(2)+"%";
      $("rewardPct").textContent=reward.toFixed(2)+"%";

      $("rrValue").textContent=
        valid&&risk>0?(reward/risk).toFixed(2)+"R":"جهت نامعتبر";

    } else {
      $("riskPct").textContent="—";
      $("rewardPct").textContent="—";
      $("rrValue").textContent="—";
    }
  }

  function setDirection(direction) {
    state.direction=direction;

    $("longBtn").classList.toggle("active",direction==="long");
    $("shortBtn").classList.toggle("active",direction==="short");

    updatePositionLines();
  }

  function measureAtPrice(entry) {
    const stopPct=Math.max(
      .01,
      Number($("stopPercent").value)||1.01
    );

    const targetR=Math.max(
      .1,
      Number($("targetMultiple").value)||2
    );

    const stopDistance=entry*stopPct/100;
    const targetDistance=stopDistance*targetR;

    const isLong=state.direction==="long";

    $("entryInput").value=entry.toFixed(8);

    $("stopInput").value=(
      entry+(isLong?-stopDistance:stopDistance)
    ).toFixed(8);

    $("targetInput").value=(
      entry+(isLong?targetDistance:-targetDistance)
    ).toFixed(8);

    updatePositionLines();
  }

  function loadResultCounter() {
    try {
      const saved=JSON.parse(
        localStorage.getItem("xt-chart-results")||"{}"
      );

      state.wins=Math.max(0,+saved.wins||0);
      state.losses=Math.max(0,+saved.losses||0);

    } catch {
      state.wins=0;
      state.losses=0;
    }

    renderResultCounter();
  }

  function renderResultCounter() {
    $("winsCount").textContent=state.wins;
    $("lossesCount").textContent=state.losses;
    $("totalCount").textContent=state.wins+state.losses;
  }

  function saveResultCounter() {
    localStorage.setItem(
      "xt-chart-results",
      JSON.stringify({
        wins:state.wins,
        losses:state.losses
      })
    );

    renderResultCounter();
  }

  function updateSymbol() {
    state.symbol=$("symbolSelect").value;
    state.interval=$("intervalSelect").value;

    $("symbolTitle").textContent=
      state.symbol.toUpperCase().replace("_"," / ");

    $("chartSubtitle").textContent=
      `${state.symbol.toUpperCase()} · ${state.interval} · XT Futures`;

    state.candles=[];
    state.markers=null;

    state.candleSeries.setData([]);
    state.volumeSeries.setData([]);
    state.emaSeries.setData([]);

    state.emaLast=null;

    $("lastPrice").textContent="—";
    $("lastUpdate").textContent="—";
    $("change24h").textContent="—";
    $("high24h").textContent="—";
    $("low24h").textContent="—";

    loadTicker();
    connectLive();
    loadOneYear();
  }

  $("symbolSelect").addEventListener("change",updateSymbol);
  $("intervalSelect").addEventListener("change",updateSymbol);

  $("loadYearBtn").addEventListener("click",loadOneYear);

  $("fitBtn").addEventListener("click",()=>{
    chart.timeScale().fitContent();
  });

  $("longBtn").addEventListener("click",()=>{
    setDirection("long");
  });

  $("shortBtn").addEventListener("click",()=>{
    setDirection("short");
  });

  ["entryInput","stopInput","targetInput"].forEach(id=>{
    $(id).addEventListener("input",updatePositionLines);
  });

  $("emaToggle").addEventListener("change",refreshEma);
  $("emaPeriod").addEventListener("change",refreshEma);

  $("longMeasureBtn").addEventListener("click",()=>{
    state.toolMode="long";

    setDirection("long");

    $("longMeasureBtn").classList.add("tool-active");
    $("shortMeasureBtn").classList.remove("tool-active");

    $("dataStatus").textContent=
      "ابزار LONG فعال است؛ نقطه ورود را روی نمودار انتخاب کن.";
  });

  $("shortMeasureBtn").addEventListener("click",()=>{
    state.toolMode="short";

    setDirection("short");

    $("shortMeasureBtn").classList.add("tool-active");
    $("longMeasureBtn").classList.remove("tool-active");

    $("dataStatus").textContent=
      "ابزار SHORT فعال است؛ نقطه ورود را روی نمودار انتخاب کن.";
  });

  $("stopPercent").addEventListener("change",()=>{
    if($("entryInput").value) {
      measureAtPrice(Number($("entryInput").value));
    }
  });

  $("targetMultiple").addEventListener("change",()=>{
    if($("entryInput").value) {
      measureAtPrice(Number($("entryInput").value));
    }
  });

  $("winBtn").addEventListener("click",()=>{
    state.wins++;
    saveResultCounter();
  });

  $("lossBtn").addEventListener("click",()=>{
    state.losses++;
    saveResultCounter();
  });

  chart.subscribeClick(param=>{
    if(!param.point||!state.toolMode) return;

    const price=state.candleSeries.coordinateToPrice(param.point.y);

    if(!Number.isFinite(price)||price<=0) return;

    setDirection(state.toolMode);
    measureAtPrice(price);

    state.toolMode=null;

    $("longMeasureBtn").classList.remove("tool-active");
    $("shortMeasureBtn").classList.remove("tool-active");
  });

  loadResultCounter();
  loadTicker();
  connectLive();
  loadOneYear();

})();