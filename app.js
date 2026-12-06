
(() => {
  "use strict";

  const API = "https://fapi.xt.com/future/market/v1/public";
  const WS_URL = "wss://fstream.xt.com/ws/market";

  const INTERVAL_MS = {
    "1m": 60000,
    "5m": 300000,
    "15m": 900000,
    "30m": 1800000,
    "1h": 3600000,
    "4h": 14400000,
    "1d": 86400000
  };

  const $ = id => document.getElementById(id);

  const state = {
    symbol: "btc_usdt",
    interval: "5m",
    candles: [],
    direction: "long",
    socket: null,
    reconnectTimer: null,
    pingTimer: null,
    candleSeries: null,
    volumeSeries: null,
    entryLine: null,
    stopLine: null,
    targetLine: null,
    markers: null,
    cache: null,
    loading: false
  };

  const chartEl = $("chart");

  const chart = LightweightCharts.createChart(chartEl, {
    layout: {
      background: { type: "solid", color: "#111c2e" },
      textColor: "#aab8ca",
      fontFamily: "Inter, sans-serif"
    },
    grid: {
      vertLines: { color: "#1e2b40" },
      horzLines: { color: "#1e2b40" }
    },
    rightPriceScale: {
      borderColor: "#34445b"
    },
    timeScale: {
      borderColor: "#34445b",
      timeVisible: true,
      secondsVisible: false
    },
    crosshair: {
      mode: LightweightCharts.CrosshairMode.Normal
    },
    localization: {
      locale: "en-US"
    }
  });

  state.candleSeries = chart.addSeries(
    LightweightCharts.CandlestickSeries,
    {
      upColor: "#20c997",
      downColor: "#f06565",
      borderUpColor: "#20c997",
      borderDownColor: "#f06565",
      wickUpColor: "#20c997",
      wickDownColor: "#f06565"
    }
  );

  state.volumeSeries = chart.addSeries(
    LightweightCharts.HistogramSeries,
    {
      priceFormat: { type: "volume" },
      priceScaleId: "volume",
      lastValueVisible: false,
      priceLineVisible: false
    }
  );

  chart.priceScale("volume").applyOptions({
    scaleMargins: {
      top: 0.82,
      bottom: 0
    },
    visible: false
  });

  new ResizeObserver(() => {
    chart.applyOptions({
      width: chartEl.clientWidth,
      height: chartEl.clientHeight
    });
  }).observe(chartEl);

  function setStatus(message, kind = "") {
    $("connectionText").textContent = message;
    $("connectionDot").parentElement.className =
      "connection " + kind;
  }

  function showLoading(show) {
    $("loadingOverlay").classList.toggle("hidden", !show);
    $("loadYearBtn").disabled = show;
  }

  function fmtPrice(value) {
    if (!Number.isFinite(value)) return "—";

    return value.toLocaleString("en-US", {
      maximumFractionDigits: value < 1 ? 6 : 2
    });
  }

  function secTime(raw) {
    const n = Number(raw);

    if (!Number.isFinite(n)) return 0;

    return n > 1e12
      ? Math.floor(n / 1000)
      : Math.floor(n);
  }

  function normalizeKline(row) {
    if (Array.isArray(row)) {
      return {
        time: secTime(row[0]),
        open: Number(row[1]),
        high: Number(row[2]),
        low: Number(row[3]),
        close: Number(row[4]),
        volume: Number(row[5]) || 0
      };
    }

    return {
      time: secTime(row.t ?? row.time ?? row.timestamp),
      open: Number(row.o),
      high: Number(row.h),
      low: Number(row.l),
      close: Number(row.c),
      volume: Number(row.a ?? row.volume ?? 0)
    };
  }

  function extractRows(json) {
    const result = json?.result ?? json?.data ?? json;

    if (Array.isArray(result)) return result;
    if (Array.isArray(result?.items)) return result.items;
    if (Array.isArray(result?.list)) return result.list;
    if (Array.isArray(result?.data)) return result.data;

    return [];
  }

  // درخواست GET بدون Content-Type ارسال می‌شود
  // تا از ایجاد درخواست preflight غیرضروری جلوگیری شود.

  async function fetchKlines(
    symbol,
    interval,
    endMs,
    limit = 1500
  ) {
    const url = new URL(API + "/q/kline");

    url.searchParams.set("symbol", symbol);
    url.searchParams.set("interval", interval);
    url.searchParams.set("endTime", String(endMs));
    url.searchParams.set("limit", String(limit));

    const controller = new AbortController();

    const timeoutId = setTimeout(() => {
      controller.abort();
    }, 20000);

    try {
      const response = await fetch(url.toString(), {
        method: "GET",
        signal: controller.signal,
        mode: "cors"
      });

      const rawText = await response.text();

      if (!response.ok) {
        throw new Error(
          "XT HTTP " +
          response.status +
          ": " +
          rawText.slice(0, 180)
        );
      }

      let json;

      try {
        json = JSON.parse(rawText);
      } catch {
        throw new Error(
          "پاسخ تاریخچه JSON معتبر نیست: " +
          rawText.slice(0, 120)
        );
      }

      if (
        json.returnCode !== undefined &&
        Number(json.returnCode) !== 0
      ) {
        throw new Error(
          json.error?.msg ||
          json.msgInfo ||
          json.error?.code ||
          "XT API خطا برگرداند"
        );
      }

      const rows = extractRows(json);

      if (!rows.length && json.error?.msg) {
        throw new Error(json.error.msg);
      }

      return rows
        .map(normalizeKline)
        .filter(c =>
          c.time > 0 &&
          [
            c.open,
            c.high,
            c.low,
            c.close
          ].every(Number.isFinite)
        );

    } catch (error) {
      if (error.name === "AbortError") {
        throw new Error(
          "پاسخ API کندل‌ها در ۲۰ ثانیه نرسید."
        );
      }

      if (error instanceof TypeError) {
        throw new Error(
          "مرورگر نتوانست به API کندل XT دسترسی پیدا کند (شبکه یا CORS)."
        );
      }

      throw error;

    } finally {
      clearTimeout(timeoutId);
    }
  }

  function cacheKey() {
    return `xtchart:${state.symbol}:${state.interval}:1y`;
  }

  async function openCache() {
    if (state.cache) return state.cache;

    state.cache = await new Promise((resolve, reject) => {
      const request = indexedDB.open("XTChartCache", 1);

      request.onupgradeneeded = () => {
        if (
          !request.result.objectStoreNames.contains("candles")
        ) {
          request.result.createObjectStore("candles");
        }
      };

      request.onsuccess = () => {
        resolve(request.result);
      };

      request.onerror = () => {
        reject(request.error);
      };
    });

    return state.cache;
  }

  async function readCache() {
    try {
      const db = await openCache();

      return await new Promise(resolve => {
        const request = db
          .transaction("candles")
          .objectStore("candles")
          .get(cacheKey());

        request.onsuccess = () => {
          resolve(request.result || []);
        };

        request.onerror = () => {
          resolve([]);
        };
      });

    } catch {
      return [];
    }
  }

  async function writeCache(rows) {
    try {
      const db = await openCache();

      await new Promise(resolve => {
        const transaction = db.transaction(
          "candles",
          "readwrite"
        );

        transaction
          .objectStore("candles")
          .put(rows, cacheKey());

        transaction.oncomplete = resolve;
        transaction.onerror = resolve;
      });

    } catch (error) {
      console.warn("Cache unavailable:", error);
    }
  }

  function mergeCandles(oldRows, newRows) {
    const map = new Map(
      oldRows.map(c => [c.time, c])
    );

    for (const candle of newRows) {
      map.set(candle.time, candle);
    }

    return [...map.values()].sort(
      (a, b) => a.time - b.time
    );
  }

  async function loadOneYear() {
    if (state.loading) return;

    state.loading = true;
    showLoading(true);

    $("dataStatus").textContent =
      "در حال دریافت تاریخچه یک‌ساله…";

    try {
      const cached = await readCache();

      if (cached.length) {
        state.candles = cached;
        renderCandles();

        $("dataStatus").textContent =
          `${cached.length.toLocaleString()} کندل ذخیره‌شده؛ در حال به‌روزرسانی…`;
      }

      const startMs =
        Date.now() - 365 * 24 * 60 * 60 * 1000;

      const intervalMs = INTERVAL_MS[state.interval];

      let endMs = Date.now();
      let collected = [];
      let page = 0;
      let previousOldest = Infinity;

      const expectedPages = Math.ceil(
        (365 * 24 * 60 * 60 * 1000) /
        (intervalMs * 1500)
      );

      const maxPages = Math.min(
        expectedPages + 4,
        500
      );

      while (endMs > startMs && page < maxPages) {
        const batch = await fetchKlines(
          state.symbol,
          state.interval,
          endMs,
          1500
        );

        if (!batch.length) break;

        const sorted = batch.sort(
          (a, b) => a.time - b.time
        );

        const oldestMs = sorted[0].time * 1000;

        if (oldestMs >= previousOldest) {
          throw new Error(
            "صفحه‌بندی تاریخچه پیشرفت نکرد؛ زمان کندل‌ها تکراری است."
          );
        }

        previousOldest = oldestMs;

        collected = mergeCandles(
          collected,
          sorted
        );

        $("dataStatus").textContent =
          `دریافت تاریخچه: ${collected.length.toLocaleString()} کندل · صفحه ${page + 1}`;

        if (
          oldestMs <= startMs ||
          batch.length < 1500
        ) {
          break;
        }

        // صفحه بعدی از قدیمی‌ترین کندل صفحه قبلی شروع می‌شود.
        endMs = oldestMs - 1;
        page += 1;

        await new Promise(resolve => {
          setTimeout(resolve, 250);
        });
      }

      const merged = mergeCandles(
        cached,
        collected
      ).filter(
        c => c.time >= Math.floor(startMs / 1000)
      );

      if (!merged.length) {
        throw new Error(
          "XT برای این نماد و تایم‌فریم هیچ کندلی برنگرداند."
        );
      }

      state.candles = merged;

      await writeCache(state.candles);

      renderCandles();

      const firstDate = new Date(
        state.candles[0].time * 1000
      ).toLocaleDateString();

      const lastDate = new Date(
        state.candles[state.candles.length - 1].time * 1000
      ).toLocaleDateString();

      $("dataStatus").textContent =
        `${state.candles.length.toLocaleString()} کندل · ${firstDate} تا ${lastDate}`;

      setStatus(
        "اتصال زنده برقرار · تاریخچه دریافت شد",
        "connected"
      );

    } catch (error) {
      console.error("XT history error:", error);

      $("dataStatus").textContent =
        "خطا در دریافت: " + error.message;

      if (!state.candles.length) {
        setStatus(
          "خطا در دریافت تاریخچه",
          "error"
        );
      }

    } finally {
      state.loading = false;
      showLoading(false);
    }
  }

  function renderCandles() {
    if (!state.candles.length) return;

    state.candleSeries.setData(
      state.candles.map(
        ({ time, open, high, low, close }) => ({
          time,
          open,
          high,
          low,
          close
        })
      )
    );

    state.volumeSeries.setData(
      state.candles.map(c => ({
        time: c.time,
        value: c.volume,
        color:
          c.close >= c.open
            ? "#20c99755"
            : "#f0656555"
      }))
    );

    chart.timeScale().fitContent();

    updatePositionLines();
    addSessionMarkers();

    const last =
      state.candles[state.candles.length - 1];

    $("lastPrice").textContent =
      fmtPrice(last.close);

    $("lastUpdate").textContent =
      new Date(last.time * 1000).toLocaleString();
  }

  function partsAt(date, zone) {
    const parts = new Intl.DateTimeFormat(
      "en-GB",
      {
        timeZone: zone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23"
      }
    ).formatToParts(date);

    return Object.fromEntries(
      parts.map(part => [
        part.type,
        part.value
      ])
    );
  }

  function localTimeToUtc(
    dayDate,
    zone,
    hour,
    minute
  ) {
    const year = dayDate.getUTCFullYear();
    const month = dayDate.getUTCMonth() + 1;
    const day = dayDate.getUTCDate();

    const target = Date.UTC(
      year,
      month - 1,
      day,
      hour,
      minute,
      0
    );

    let guess = target;

    for (let i = 0; i < 3; i++) {
      const p = partsAt(
        new Date(guess),
        zone
      );

      const represented = Date.UTC(
        Number(p.year),
        Number(p.month) - 1,
        Number(p.day),
        Number(p.hour),
        Number(p.minute),
        Number(p.second)
      );

      guess += target - represented;
    }

    return Math.floor(guess / 1000);
  }

  function addSessionMarkers() {
    if (!state.candles.length) return;

    const first = state.candles[0].time;
    const last =
      state.candles[state.candles.length - 1].time;

    const configs = [
      {
        zone: "Asia/Tokyo",
        start: [9, 0],
        end: [15, 0],
        label: "Tokyo",
        color: "#e4b34f"
      },
      {
        zone: "Europe/London",
        start: [8, 0],
        end: [16, 30],
        label: "London",
        color: "#4f9cf5"
      },
      {
        zone: "America/New_York",
        start: [9, 30],
        end: [16, 0],
        label: "New York",
        color: "#bb82ef"
      }
    ];

    const times = state.candles.map(
      c => c.time
    );

    const findCandle = target => {
      let low = 0;
      let high = times.length - 1;

      while (low < high) {
        const mid = (low + high) >> 1;

        if (times[mid] < target) {
          low = mid + 1;
        } else {
          high = mid;
        }
      }

      return times[low];
    };

    const markers = [];

    const dayStart =
      Math.floor(first / 86400) * 86400;

    for (
      let day = dayStart;
      day <= last + 86400;
      day += 86400
    ) {
      const date = new Date(day * 1000);

      for (const config of configs) {
        for (const [kind, hour, minute] of [
          ["start", ...config.start],
          ["end", ...config.end]
        ]) {
          const timestamp = localTimeToUtc(
            date,
            config.zone,
            hour,
            minute
          );

          if (
            timestamp >= first &&
            timestamp <= last
          ) {
            markers.push({
              time: findCandle(timestamp),
              position:
                kind === "start"
                  ? "belowBar"
                  : "aboveBar",
              color: config.color,
              shape:
                kind === "start"
                  ? "arrowUp"
                  : "arrowDown",
              text: config.label + " " + kind
            });
          }
        }
      }
    }

    markers.sort(
      (a, b) => a.time - b.time
    );

    if (state.markers) {
      state.markers.setMarkers(markers);
    } else {
      state.markers =
        LightweightCharts.createSeriesMarkers(
          state.candleSeries,
          markers
        );
    }
  }

  function connectLive() {
    if (state.socket) {
      try {
        state.socket.close();
      } catch {}
    }

    clearInterval(state.pingTimer);
    clearTimeout(state.reconnectTimer);

    setStatus("در حال اتصال زنده به XT…");

    const socket = new WebSocket(WS_URL);

    state.socket = socket;

    socket.onopen = () => {
      setStatus(
        "اتصال زنده برقرار",
        "connected"
      );

      socket.send(JSON.stringify({
        method: "SUBSCRIBE",
        params: [
          `trade@${state.symbol}`
        ],
        id: "xt-chart"
      }));

      state.pingTimer = setInterval(() => {
        if (
          socket.readyState === WebSocket.OPEN
        ) {
          socket.send("ping");
        }
      }, 20000);
    };

    socket.onmessage = event => {
      if (
        event.data === "pong" ||
        event.data === "ping"
      ) {
        return;
      }

      try {
        const message = JSON.parse(event.data);

        const topic = String(
          message.topic || message.event || ""
        );

        if (
          !topic.startsWith("trade@") &&
          topic !== "trade"
        ) {
          return;
        }

        const data = message.data || {};

        const price = Number(data.p);
        const quantity = Number(data.q || 0);
        const time = secTime(
          data.t || Date.now()
        );

        if (
          !Number.isFinite(price) ||
          price <= 0
        ) {
          return;
        }

        updateLiveCandle(
          price,
          quantity,
          time
        );

      } catch (error) {
        console.debug(
          "WebSocket message skipped:",
          error
        );
      }
    };

    socket.onerror = () => {
      setStatus(
        "خطای اتصال زنده",
        "error"
      );
    };

    socket.onclose = () => {
      setStatus(
        "اتصال قطع شد؛ تلاش مجدد…",
        "error"
      );

      clearInterval(state.pingTimer);

      state.reconnectTimer = setTimeout(
        connectLive,
        3000
      );
    };
  }

  function updateLiveCandle(
    price,
    quantity,
    time
  ) {
    const interval =
      INTERVAL_MS[state.interval];

    const bucket =
      Math.floor(
        (time * 1000) / interval
      ) * interval / 1000;

    let last =
      state.candles[state.candles.length - 1];

    if (!last || bucket > last.time) {
      const previous = last;

      last = {
        time: bucket,
        open: previous ? previous.close : price,
        high: price,
        low: price,
        close: price,
        volume: 0
      };

      state.candles.push(last);

    } else if (bucket < last.time) {
      return;
    }

    last.high = Math.max(
      last.high,
      price
    );

    last.low = Math.min(
      last.low,
      price
    );

    last.close = price;
    last.volume += quantity;

    state.candleSeries.update({
      time: last.time,
      open: last.open,
      high: last.high,
      low: last.low,
      close: last.close
    });

    state.volumeSeries.update({
      time: last.time,
      value: last.volume,
      color:
        last.close >= last.open
          ? "#20c99755"
          : "#f0656555"
    });

    $("lastPrice").textContent =
      fmtPrice(price);

    $("lastUpdate").textContent =
      new Date(time * 1000).toLocaleTimeString();

    updatePositionLines();
  }

  async function loadTicker() {
    try {
      const url =
        API +
        "/q/ticker?symbol=" +
        encodeURIComponent(state.symbol);

      const response = await fetch(url);

      if (!response.ok) {
        throw new Error(
          "Ticker HTTP " + response.status
        );
      }

      const json = await response.json();

      const data =
        json.result || json.data || {};

      const last = Number(data.c);
      const open = Number(data.o);

      if (Number.isFinite(last)) {
        $("lastPrice").textContent =
          fmtPrice(last);
      }

      if (
        Number.isFinite(last) &&
        Number.isFinite(open) &&
        open
      ) {
        const change =
          ((last - open) / open) * 100;

        $("change24h").textContent =
          (change >= 0 ? "+" : "") +
          change.toFixed(2) +
          "%";

        $("change24h").className =
          change >= 0 ? "up" : "down";
      }

      if (Number.isFinite(Number(data.h))) {
        $("high24h").textContent =
          fmtPrice(Number(data.h));
      }

      if (Number.isFinite(Number(data.l))) {
        $("low24h").textContent =
          fmtPrice(Number(data.l));
      }

    } catch (error) {
      console.warn(
        "Ticker unavailable:",
        error
      );
    }
  }

  function updatePositionLines() {
    const entry =
      Number($("entryInput").value);

    const stop =
      Number($("stopInput").value);

    const target =
      Number($("targetInput").value);

    const levels = [
      [
        "entryLine",
        entry,
        "#e5e7eb",
        "Entry"
      ],
      [
        "stopLine",
        stop,
        "#f06565",
        "Stop"
      ],
      [
        "targetLine",
        target,
        "#20c997",
        "Target"
      ]
    ];

    for (const [
      key,
      value,
      color,
      title
    ] of levels) {
      if (state[key]) {
        state.candleSeries.removePriceLine(
          state[key]
        );

        state[key] = null;
      }

      if (
        Number.isFinite(value) &&
        value > 0
      ) {
        state[key] =
          state.candleSeries.createPriceLine({
            price: value,
            color,
            lineWidth: 2,
            lineStyle:
              LightweightCharts.LineStyle.Dashed,
            axisLabelVisible: true,
            title
          });
      }
    }

    if (
      entry > 0 &&
      stop > 0 &&
      target > 0
    ) {
      const risk =
        Math.abs(entry - stop) /
        entry * 100;

      const reward =
        Math.abs(target - entry) /
        entry * 100;

      const valid =
        state.direction === "long"
          ? stop < entry && target > entry
          : stop > entry && target < entry;

      $("riskPct").textContent =
        risk.toFixed(2) + "%";

      $("rewardPct").textContent =
        reward.toFixed(2) + "%";

      $("rrValue").textContent =
        valid && risk > 0
          ? (reward / risk).toFixed(2) + "R"
          : "جهت نامعتبر";

    } else {
      $("riskPct").textContent = "—";
      $("rewardPct").textContent = "—";
      $("rrValue").textContent = "—";
    }
  }

  function setDirection(direction) {
    state.direction = direction;

    $("longBtn").classList.toggle(
      "active",
      direction === "long"
    );

    $("shortBtn").classList.toggle(
      "active",
      direction === "short"
    );

    updatePositionLines();
  }

  function updateSymbol() {
    state.symbol = $("symbolSelect").value;
    state.interval = $("intervalSelect").value;

    $("symbolTitle").textContent =
      state.symbol.toUpperCase().replace(
        "_",
        " / "
      );

    $("chartSubtitle").textContent =
      `${state.symbol.toUpperCase()} · ${state.interval} · XT Futures`;

    state.candles = [];
    state.markers = null;

    state.candleSeries.setData([]);
    state.volumeSeries.setData([]);

    $("lastPrice").textContent = "—";
    $("lastUpdate").textContent = "—";
    $("change24h").textContent = "—";
    $("high24h").textContent = "—";
    $("low24h").textContent = "—";

    loadTicker();
    connectLive();
    loadOneYear();
  }

  $("symbolSelect").addEventListener(
    "change",
    updateSymbol
  );

  $("intervalSelect").addEventListener(
    "change",
    updateSymbol
  );

  $("loadYearBtn").addEventListener(
    "click",
    loadOneYear
  );

  $("fitBtn").addEventListener(
    "click",
    () => chart.timeScale().fitContent()
  );

  $("longBtn").addEventListener(
    "click",
    () => setDirection("long")
  );

  $("shortBtn").addEventListener(
    "click",
    () => setDirection("short")
  );

  [
    "entryInput",
    "stopInput",
    "targetInput"
  ].forEach(id => {
    $(id).addEventListener(
      "input",
      updatePositionLines
    );
  });

  chart.subscribeClick(parameter => {
    if (!parameter.point) return;

    const price =
      state.candleSeries.coordinateToPrice(
        parameter.point.y
      );

    if (!Number.isFinite(price)) return;

    if (!$("entryInput").value) {
      $("entryInput").value =
        price.toFixed(6);

    } else if (!$("stopInput").value) {
      $("stopInput").value =
        price.toFixed(6);

    } else {
      $("targetInput").value =
        price.toFixed(6);
    }

    updatePositionLines();
  });

  loadTicker();
  connectLive();
  loadOneYear();

})();
