/* 极夜坐标 · Polar Night Atlas 2027 — application logic */
(function () {
  'use strict';

  const DATA = window.TRIP_DATA;
  if (!DATA) {
    const loader = document.getElementById('mapLoader');
    if (loader) loader.innerHTML = '<p>行程数据加载失败，请刷新页面重试。</p>';
    return;
  }

  const { meta, places, dayPlaceIds, days, checklist, daylight, costs, addresses, phrases, links } = DATA;
  const dayById = Object.fromEntries(days.map((d) => [d.id, d]));
  const placeList = Object.values(places);
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  const esc = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const icon = (name, extraClass) => `<svg class="icon${extraClass ? ' ' + extraClass : ''}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;

  const STORE_PREFIX = 'polar-night-2027:';
  const store = {
    get(key, fallback) {
      try {
        const raw = localStorage.getItem(STORE_PREFIX + key);
        return raw == null ? fallback : JSON.parse(raw);
      } catch (err) { return fallback; }
    },
    set(key, value) {
      try { localStorage.setItem(STORE_PREFIX + key, JSON.stringify(value)); } catch (err) { /* private mode / quota */ }
    }
  };

  const todayMoscow = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const todayDay = days.find((d) => d.date === todayMoscow) || null;

  function defaultDayId() {
    if (todayDay) return todayDay.id;
    if (todayMoscow < meta.start) return 'd1';
    return 'd5';
  }

  function tripCountdown() {
    if (todayMoscow < meta.start) {
      const diff = Math.round((Date.parse(meta.start + 'T00:00:00+03:00') - Date.parse(todayMoscow + 'T00:00:00+03:00')) / 86400000);
      return { text: `距出发 ${diff} 天`, live: false };
    }
    if (todayDay) return { text: `行程中 · 第 ${todayDay.num} 天`, live: true };
    return { text: '极夜回放 · 2027', live: false };
  }

  const state = {
    view: 'map',
    activeDay: defaultDayId(),
    selectedPlaceId: null,
    selectedStopId: null,
    renderedMapDay: null,
    initialized: false,
    visited: new Set(store.get('visited', [])),
    checks: store.get('checks', {}),
    custom: Array.isArray(store.get('custom', [])) ? store.get('custom', []) : [],
    customDone: store.get('customDone', {}),
    live: { weather: {}, kp: null, loaded: false, failed: false, busy: false },
    deferredPrompt: null,
    pendingSelect: null,
    pendingScroll: null,
    pendingScrollDay: null,
    lastFocused: null,
    checksResetArmed: false,
    checksResetTimer: null,
    map: null,
    mapReady: false,
    clusterLayer: null,
    routeLayer: null,
    tileLayer: null,
    geoLabelLayer: null,
    geoLabelsVisible: false,
    markerById: new Map(),
    tileErrors: 0,
    offlineToastShown: false
  };

  /* ======================================================================
     Small utilities
     ====================================================================== */
  function formatDateDot(dateStr) {
    return dateStr ? dateStr.replace(/-/g, '.') : '';
  }

  function countVisited(day) {
    return day.stops.reduce((n, s) => n + (state.visited.has(s.id) ? 1 : 0), 0);
  }

  function totalStops() {
    return days.reduce((n, d) => n + d.stops.length, 0);
  }

  function uniqueMapPlaces(includeOptional) {
    const seen = [];
    const ids = Object.values(dayPlaceIds).flat();
    for (const id of ids) {
      if (seen.includes(id)) continue;
      const p = places[id];
      if (!p) continue;
      if (!includeOptional && p.optional) continue;
      seen.push(id);
    }
    return seen;
  }

  function getStopForPlace(placeId, dayId) {
    const day = dayById[dayId];
    if (!day) return null;
    return day.stops.find((s) => s.place === placeId) || null;
  }

  function findStopForPlaceAnyDay(placeId) {
    for (const day of days) {
      const stop = day.stops.find((s) => s.place === placeId);
      if (stop) return { day, stop };
    }
    return null;
  }

  function placeSeq(placeId, dayId) {
    const list = dayPlaceIds[dayId] || [];
    const idx = list.indexOf(placeId);
    return idx >= 0 ? idx + 1 : 99;
  }

  function dayPlaces(dayId, includeOptional) {
    return (dayPlaceIds[dayId] || [])
      .map((id) => places[id])
      .filter((p) => p && (includeOptional || !p.optional))
      .sort((a, b) => placeSeq(a.id, dayId) - placeSeq(b.id, dayId));
  }

  function haversine(a, b) {
    const R = 6371000;
    const toRad = (x) => (x * Math.PI) / 180;
    const dLat = toRad(b[0] - a[0]);
    const dLng = toRad(b[1] - a[1]);
    const lat1 = toRad(a[0]);
    const lat2 = toRad(b[0]);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  function dayDistanceMeters(dayId) {
    const routes = window.TRIP_ROUTES || {};
    const segs = routes[dayId];
    if (Array.isArray(segs) && segs.length) {
      return segs.filter((s) => !s.optional).reduce((sum, s) => sum + (Number(s.distance_m) || 0), 0);
    }
    const pts = dayPlaces(dayId, false);
    let total = 0;
    for (let i = 1; i < pts.length; i++) total += haversine(pts[i - 1].coords, pts[i].coords);
    return total;
  }

  function formatDistance(meters) {
    if (!meters || meters <= 0) return '—';
    if (meters >= 100000) return `${Math.round(meters / 1000)} km`;
    if (meters >= 10000) return `${(meters / 1000).toFixed(0)} km`;
    if (meters >= 1000) return `${(meters / 1000).toFixed(1)} km`;
    return `${Math.round(meters)} m`;
  }

  function dayDistanceLabel(dayId) {
    const meters = dayDistanceMeters(dayId);
    return meters > 0 ? formatDistance(meters) : '自由安排';
  }

  function totalDistanceLabel() {
    return formatDistance(days.reduce((sum, d) => sum + dayDistanceMeters(d.id), 0));
  }

  function formatCoords(coords) {
    return `${coords[0].toFixed(5)}°N, ${coords[1].toFixed(5)}°E`;
  }

  function yandexSearchUrl(place) {
    return 'https://yandex.ru/maps/?text=' + encodeURIComponent(place.navQuery || place.name);
  }

  function googleMapsUrl(place) {
    return 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(`${place.coords[0]},${place.coords[1]}`);
  }

  function tagHTML(tag, extraClass) {
    return `<span class="tag${extraClass ? ' ' + extraClass : ''}">${esc(tag)}</span>`;
  }

  function tagsHTML(tags) {
    return (tags || []).map((t) => tagHTML(t)).join('');
  }

  function showToast(message) {
    const el = $('#toast');
    if (!el) return;
    el.textContent = message;
    el.classList.add('is-visible');
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => el.classList.remove('is-visible'), 2400);
  }

  async function copyText(text, label) {
    let ok = false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch (err) { ok = false; }
    if (!ok) {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand('copy');
        ta.remove();
      } catch (err) { ok = false; }
    }
    showToast(ok ? `已复制${label ? '：' + label : ''}` : '复制失败，请长按文字手动复制');
  }

  function scrollToSection(id, behavior) {
    const target = document.getElementById(id);
    if (!target) return;
    if (state.view === 'tips' || state.view === 'itinerary') {
      target.scrollIntoView({ behavior: behavior || 'smooth', block: 'start' });
    }
  }

  /* ======================================================================
     Routing
     ====================================================================== */
  function parseHash() {
    const raw = location.hash.replace(/^#\/?/, '');
    const parts = raw.split('/').filter(Boolean);
    const view = ['map', 'itinerary', 'tips', 'checklist'].includes(parts[0]) ? parts[0] : 'map';
    let day = null;
    if (parts[1] === 'all' || dayById[parts[1]]) day = parts[1];
    return { view, day, raw };
  }

  function go(view, opts) {
    opts = opts || {};
    if (view === 'map') {
      const day = opts.day && (opts.day === 'all' || dayById[opts.day]) ? opts.day : (state.activeDay || defaultDayId());
      const hash = '#map/' + day;
      if (location.hash === hash) applyRoute();
      else location.hash = hash;
      return;
    }
    if (opts.scrollTo) state.pendingScroll = { view: view, selector: opts.scrollTo };
    if (opts.scrollToDay) state.pendingScrollDay = opts.scrollToDay;
    const hash = '#' + view;
    if (location.hash === hash) applyRoute();
    else location.hash = hash;
  }

  function applyRoute() {
    const route = parseHash();
    const prevView = state.view;
    state.view = route.view;
    if (route.view === 'map') {
      const desired = route.day || state.activeDay || defaultDayId();
      state.activeDay = desired;
    }
    updateViewVisibility(route.view, prevView);
    if (route.view === 'map') {
      const dayChanged = state.renderedMapDay !== state.activeDay;
      if (dayChanged || !state.initialized) {
        activateDay(state.activeDay, { animate: state.initialized });
      } else {
        onMapViewShown();
      }
      if (state.pendingSelect) {
        const sel = state.pendingSelect;
        state.pendingSelect = null;
        if (sel.day && state.activeDay !== sel.day) {
          state.pendingSelect = sel;
          go('map', { day: sel.day });
          return;
        }
        if (state.renderedMapDay === state.activeDay) {
          requestAnimationFrame(() => selectPlace(sel.place, { from: 'pending' }));
        }
      }
    } else {
      if (state.pendingScrollDay) {
        const dayId = state.pendingScrollDay;
        state.pendingScrollDay = null;
        requestAnimationFrame(() => {
          const el = document.getElementById('it-' + dayId);
          if (el) el.scrollIntoView({ behavior: 'auto', block: 'start' });
        });
      }
      if (state.pendingScroll) {
        const pending = state.pendingScroll;
        state.pendingScroll = null;
        if (pending.view === route.view && pending.selector) {
          requestAnimationFrame(() => setTimeout(() => scrollToSection(pending.selector, 'smooth'), 60));
        }
      }
    }
    state.initialized = true;
  }

  function updateViewVisibility(view, prevView) {
    const map = { map: 'view-map', itinerary: 'view-itinerary', tips: 'view-tips', checklist: 'view-checklist' };
    Object.keys(map).forEach((key) => {
      const el = document.getElementById(map[key]);
      if (el) el.hidden = key !== view;
    });
    const app = $('#app');
    if (app) app.dataset.view = view;
    $$('.topnav__item').forEach((btn) => {
      const active = btn.dataset.nav === view;
      btn.classList.toggle('is-active', active);
      if (active) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });
    if (view !== 'map' && state.selectedPlaceId) closePlaceCard({ silent: true });
    if (view !== prevView) {
      const scrollEl = document.querySelector('#view-' + view + ' .scroll-page');
      if (scrollEl) scrollEl.scrollTop = 0;
    }
    if (view === 'map') onMapViewShown();
  }

  function onMapViewShown() {
    if (!state.map) return;
    requestAnimationFrame(() => {
      if (state.map) state.map.invalidateSize({ animate: false });
    });
  }

  /* ======================================================================
     Static shell UI: countdown, network pill
     ====================================================================== */
  function renderShell() {
    const cd = tripCountdown();
    const top = $('#topbarCount');
    const hero = $('#heroCount');
    if (top) top.textContent = cd.text;
    if (hero) {
      hero.textContent = cd.text;
      hero.classList.toggle('is-live', cd.live);
    }
  }

  function updateNetworkUI(announce) {
    const online = navigator.onLine;
    const pill = $('#netPill');
    const label = $('#netLabel');
    const offline = $('#mapOffline');
    if (pill) pill.classList.toggle('is-offline', !online);
    if (label) label.textContent = online ? '离线可用' : '离线模式';
    if (pill) pill.title = online ? '网站已缓存，可离线查看行程与预载地图' : '当前离线：行程、清单与预载地图仍可使用';
    if (offline) offline.hidden = online;
    if (announce) {
      if (online) showToast('已恢复在线：天气与实时极光信息可用');
      else showToast('已进入离线模式：地图与行程仍可查看');
    }
    if (!online) {
      updateWeatherUI();
    }
  }

  /* ======================================================================
     Day tabs + sidebar + mobile sheet
     ====================================================================== */
  function dayTabsHTML() {
    const allActive = state.activeDay === 'all';
    const all = `<button type="button" class="day-tab day-tab--all${allActive ? ' is-active' : ''}" data-day="all" role="tab" aria-selected="${allActive}" style="--dc:#e8fbf5;--dc-rgb:232,251,245"><span class="day-tab__label">总览</span><span class="day-tab__date">5天</span></button>`;
    const rest = days.map((d) => {
      const active = state.activeDay === d.id;
      return `<button type="button" class="day-tab${active ? ' is-active' : ''}" data-day="${d.id}" role="tab" aria-selected="${active}" style="--dc:${d.color};--dc-rgb:${d.colorRgb}"><span class="day-tab__label">${d.label}</span><span class="day-tab__date">${d.shortDate}</span>${todayDay && todayDay.id === d.id ? '<span class="day-tab__today" aria-hidden="true"></span>' : ''}</button>`;
    }).join('');
    return all + rest;
  }

  function mapTabsHTML() {
    const allActive = state.activeDay === 'all';
    const all = `<button type="button" class="map-tab map-tab--all${allActive ? ' is-active' : ''}" data-day="all" aria-pressed="${allActive}"><span>总览</span></button>`;
    const rest = days.map((d) => {
      const active = state.activeDay === d.id;
      return `<button type="button" class="map-tab${active ? ' is-active' : ''}" data-day="${d.id}" aria-pressed="${active}" style="--dc:${d.color};--dc-rgb:${d.colorRgb}"><span class="map-tab__dot" aria-hidden="true"></span><span>${d.label}</span><small>${d.shortDate}</small></button>`;
    }).join('');
    return all + rest;
  }

  function renderDayTabs() {
    const s = $('#dayTabsSidebar');
    const m = $('#dayTabsMobile');
    if (s) s.innerHTML = dayTabsHTML();
    if (m) m.innerHTML = mapTabsHTML();
  }

  function alertIcon(level) {
    return level === 'danger' || level === 'warn' ? 'warning' : 'info';
  }

  function alertDetailsHTML(alert, opts) {
    opts = opts || {};
    const open = opts.open ? ' open' : '';
    return `<details class="alert alert--${alert.level}"${open}><summary>${icon(alertIcon(alert.level))}<span>${esc(alert.title)}</span></summary><div class="alert__body"><p>${esc(alert.text)}</p></div></details>`;
  }

  function alertStaticHTML(alert) {
    return `<div class="alert alert--${alert.level} alert--static">${icon(alertIcon(alert.level))}<div><b>${esc(alert.title)}</b>：${esc(alert.text)}</div></div>`;
  }

  function stopHTML(stop, day, index, opts) {
    opts = opts || {};
    const done = state.visited.has(stop.id);
    const place = stop.place ? places[stop.place] : null;
    const tags = [
      place ? tagHTML(stop.place === 'station' ? '地图点位' : '地图定位', 'tag--day') : tagHTML('无固定点位'),
      ...(stop.tags || []).map((t) => tagHTML(t))
    ].join('');
    const warn = stop.warn ? `<span class="stop__warn">${icon('warning')}${esc(stop.warn)}</span>` : '';
    const expandable = !place;
    const more = expandable
      ? `<div class="stop__more"><p>${esc(stop.desc || '')}</p>${(stop.tips && stop.tips.length) ? `<ul>${stop.tips.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>` : ''}</div>`
      : '';
    return `<article class="stop${done ? ' is-done' : ''}" data-stop-id="${esc(stop.id)}" style="--i:${Math.min(index, 7)}">
      <div class="stop__rail" aria-hidden="true">
        <span class="stop__time">${esc(stop.start)}</span>
        <span class="stop__end">${esc(stop.end || '')}</span>
        <span class="stop__dot"></span>
      </div>
      <div class="stop__card" role="button" tabindex="0" aria-expanded="${expandable ? 'false' : 'true'}" data-stop-card="${esc(stop.id)}" aria-label="${expandable ? '展开' : '在地图中查看'}：${esc(stop.title)}">
        <h3 class="stop__title">${esc(stop.title)}</h3>
        <button type="button" class="stop__check${done ? ' is-done' : ''}" role="checkbox" aria-checked="${done}" aria-label="标记「${esc(stop.title)}」为已打卡" data-check-stop="${esc(stop.id)}">${icon('check')}</button>
        <p class="stop__lead">${esc(stop.lead || '')}</p>
        ${warn}
        <div class="stop__tags">${tags}</div>
        ${more}
      </div>
    </article>`;
  }

  function timelineHTML(day, opts) {
    opts = opts || {};
    return `<div class="timeline" role="list" aria-label="${esc(day.label)} 时间线">${day.stops.map((s, i) => stopHTML(s, day, i, opts)).join('')}</div>
      <div class="timeline-end">END OF DAY · ${day.label}</div>`;
  }

  function dayHeadHTML(day) {
    const visited = countVisited(day);
    const total = day.stops.length;
    const pct = Math.round((visited / total) * 100);
    const isToday = todayDay && todayDay.id === day.id;
    const dist = dayDistanceLabel(day.id);
    return `<div class="day-head">
      <div class="day-head__top">
        <div class="day-head__id">
          <span class="day-chip">${day.label} · ${day.shortDate}</span>
          <span class="day-date">${formatDateDot(day.date)} · ${day.weekday}</span>
          ${isToday ? '<span class="today-badge">今天</span>' : ''}
        </div>
        <span class="day-progress"><span>已打卡</span> <b data-progress-count="${day.id}">${visited}</b>/${total}</span>
      </div>
      <h2 class="day-title">${esc(day.title)}</h2>
      <p class="day-sub">${esc(day.subtitle)}</p>
      <div class="day-facts">
        <span class="fact">${icon('pin')}<span><strong>${esc(day.stay)}</strong></span></span>
        <span class="fact">${icon('moon')}<span>${esc(day.twilight)}</span></span>
        ${dist === '自由安排'
          ? `<span class="fact">${icon('compass')}<span><strong>自由安排</strong> · 仅打枪</span></span>`
          : `<span class="fact">${icon('route')}<span>路线约 <strong>${dist}</strong></span></span>`}
      </div>
      <div class="day-progressbar" aria-hidden="true"><i data-progress-bar="${day.id}" style="--p:${pct}%"></i></div>
      <div class="weather-row" data-weather-day="${day.id}"><span class="weather-skeleton">天气加载中</span></div>
    </div>`;
  }

  function dayPanelHTML(day) {
    const alerts = (day.alerts || []).map((a, i) => alertDetailsHTML(a, { open: i === 0 })).join('');
    return `${dayHeadHTML(day)}
      ${alerts ? `<div class="alerts" aria-label="当日提醒">${alerts}</div>` : ''}
      ${timelineHTML(day)}
      <p class="sidebar-note">${icon('info')}<span>点击行程卡片可在地图上定位；右上角圆圈可标记已打卡，进度保存在本机。</span></p>`;
  }

  function overviewHTML(opts) {
    opts = opts || {};
    const placeCount = uniqueMapPlaces(false).length;
    const stopCount = totalStops();
    const dayButtons = days.map((d) => {
      const visited = countVisited(d);
      return `<button type="button" class="overview-day" data-goto-day="${d.id}" style="--dc:${d.color};--dc-rgb:${d.colorRgb}">
        <span class="overview-day__bar" aria-hidden="true"></span>
        <span class="overview-day__num" aria-hidden="true">${String(d.num).padStart(2, '0')}</span>
        <span class="overview-day__text"><span class="overview-day__title">${esc(d.title)} <span style="font-weight:500;color:var(--muted);font-size:10px">· ${visited}/${d.stops.length}</span></span><span class="overview-day__sub">${d.shortDate} ${d.weekday} · ${esc(d.routeLabel)}</span></span>
        <span class="overview-day__arrow" aria-hidden="true">${icon('arrow-right')}</span>
      </button>`;
    }).join('');
    return `<div class="overview">
      <p class="eyebrow overview__eyebrow"><span class="eyebrow__line"></span>5 DAYS · 4 NIGHTS</p>
      <h2>五天四夜，沿极夜走一个环线</h2>
      <p class="overview__lead">先看核对，再看风景。这份行程把大部分时间留给了巴伦支海与希比内；D5 包车是否直达基洛夫斯克、11:30 打枪的接送与结束时间，最值得先确认。点击任意一天进入当日路线。</p>
      <div class="overview__stats">
        <div class="overview-stat"><b>5</b><span>天 · 4 夜</span></div>
        <div class="overview-stat"><b>${placeCount}</b><span>个地图点位</span></div>
        <div class="overview-stat"><b>${CRITICAL_CHECKS.length}</b><span>项行前核对</span></div>
      </div>
      <div class="overview-warn">${icon('warning')}<div>最需要先核对：<b>D5 包车只回摩尔曼斯克还是直达基洛夫斯克</b>，以及 <b>11:30 打枪的接送与结束时间</b>。<button type="button" data-open-tips="critical">查看 ${CRITICAL_CHECKS.length} 项核对 →</button></div></div>
      <div class="overview-days">${dayButtons}</div>
      <p class="overview-note">全程路线约 ${totalDistanceLabel()}（含 D5 包车回程与基洛夫斯克段），共 ${stopCount} 个行程节点。地图按天着色；「总览」会同时显示五天路线。</p>
    </div>`;
  }

  function renderSidebar() {
    const panel = $('#sidebarPanel');
    if (!panel) return;
    if (state.activeDay === 'all') {
      panel.innerHTML = overviewHTML({ mobile: false });
    } else {
      panel.innerHTML = dayPanelHTML(dayById[state.activeDay]);
    }
  }

  function mobileHeadHTML(day) {
    if (!day) {
      return `<div class="sheet-head__row">
        <div>
          <div class="sheet-head__id"><span class="day-chip" style="--dc:#e8fbf5;--dc-rgb:232,251,245">5 DAYS</span><span class="day-date">2027.01.01 — 01.05</span></div>
          <h2 class="sheet-head__title">五日总览</h2>
          <p class="sheet-head__sub">摩尔曼斯克 → 捷里别尔卡 → 基洛夫斯克</p>
        </div>
        <div class="sheet-head__actions"><button type="button" class="sheet-open-btn" data-open-tips="critical">先核对 ${icon('arrow-up-right')}</button></div>
      </div>`;
    }
    const visited = countVisited(day);
    const total = day.stops.length;
    const pct = Math.round((visited / total) * 100);
    const isToday = todayDay && todayDay.id === day.id;
    return `<div class="sheet-head__row">
      <div>
        <div class="sheet-head__id"><span class="day-chip">${day.label} · ${day.shortDate}</span>${isToday ? '<span class="today-badge">今天</span>' : ''}<span class="day-date">${day.weekday}</span></div>
        <h2 class="sheet-head__title">${esc(day.title)}</h2>
        <p class="sheet-head__sub">${esc(day.routeLabel)} · ${esc(day.stay)}</p>
      </div>
      <div class="sheet-head__actions"><button type="button" class="sheet-open-btn" data-open-itinerary="${day.id}">行程页 ${icon('arrow-up-right')}</button></div>
    </div>
    <div class="sheet-head__meta">
      <span>已打卡 <b data-progress-count="${day.id}">${visited}</b>/${total}</span>
      <span class="sheet-head__progress"><i data-progress-bar="${day.id}" style="--p:${pct}%"></i></span>
      <span>${esc(day.twilight)}</span>
    </div>
    <div class="weather-row" data-weather-day="${day.id}"></div>`;
  }

  function renderMobileSheet() {
    const head = $('#mobileSheetHead');
    const scroll = $('#mobileSheetScroll');
    if (!head || !scroll) return;
    if (state.activeDay === 'all') {
      head.innerHTML = mobileHeadHTML(null);
      scroll.innerHTML = overviewHTML({ mobile: true });
    } else {
      const day = dayById[state.activeDay];
      head.innerHTML = mobileHeadHTML(day);
      const firstAlert = day.alerts && day.alerts[0];
      const sheetAlert = firstAlert
        ? `<button type="button" class="sheet-alert sheet-alert--${firstAlert.level}" data-open-tips="critical">${icon(alertIcon(firstAlert.level))}<span>${esc(firstAlert.title)}</span>${day.alerts.length > 1 ? `<em>+${day.alerts.length - 1}</em>` : ''}${icon('arrow-right')}</button>`
        : '';
      scroll.innerHTML = sheetAlert + timelineHTML(day, { mobile: true });
    }
    scroll.scrollTop = 0;
  }

  function updateProgressUI() {
    for (const day of days) {
      const visited = countVisited(day);
      const total = day.stops.length;
      const pct = Math.round((visited / total) * 100);
      $$(`[data-progress-count="${day.id}"]`).forEach((el) => { el.textContent = String(visited); });
      $$(`[data-progress-bar="${day.id}"]`).forEach((el) => {
        if (el.tagName.toLowerCase() === 'i') {
          if (el.closest('.day-progressbar') || el.closest('.sheet-head__progress')) el.style.setProperty('--p', pct + '%');
        }
      });
    }
    $$('.stop[data-stop-id]').forEach((stopEl) => {
      const id = stopEl.dataset.stopId;
      const done = state.visited.has(id);
      stopEl.classList.toggle('is-done', done);
      const btn = stopEl.querySelector('[data-check-stop]');
      if (btn) {
        btn.classList.toggle('is-done', done);
        btn.setAttribute('aria-checked', String(done));
      }
    });
    // Overview day counters update on next render; patch live if visible
    $$('.overview-day').forEach((el) => {
      const id = el.dataset.gotoDay;
      const day = dayById[id];
      if (!day) return;
      const titleSpan = el.querySelector('.overview-day__title span');
      if (titleSpan) titleSpan.textContent = `· ${countVisited(day)}/${day.stops.length}`;
    });
    updateChecklistNavBadge();
  }

  function toggleVisited(stopId) {
    const stop = days.flatMap((d) => d.stops).find((s) => s.id === stopId);
    if (!stop) return;
    if (state.visited.has(stopId)) {
      state.visited.delete(stopId);
      showToast(`已取消打卡：${stop.title}`);
    } else {
      state.visited.add(stopId);
      const day = days.find((d) => d.stops.includes(stop));
      const total = day ? day.stops.length : 0;
      if (day && countVisited(day) === total) showToast(`D${day.num} 全部打卡完成，太棒了！`);
      else showToast(`已打卡：${stop.title}`);
    }
    store.set('visited', Array.from(state.visited));
    updateProgressUI();
  }

  function updateStopSelection() {
    $$('.stop__card.is-selected').forEach((el) => el.classList.remove('is-selected'));
    if (!state.selectedStopId) return;
    $$(`.stop[data-stop-id="${state.selectedStopId}"] .stop__card`).forEach((el) => el.classList.add('is-selected'));
  }

  function handleStopActivate(stopId, cardEl) {
    const stop = days.flatMap((d) => d.stops).find((s) => s.id === stopId);
    if (!stop) return;
    if (stop.place) {
      selectPlace(stop.place, { stopId: stop.id, from: 'timeline' });
    } else {
      const article = cardEl.closest('.stop');
      if (!article) return;
      const expanded = article.classList.toggle('is-expanded');
      cardEl.setAttribute('aria-expanded', String(expanded));
    }
  }

  function bindStopContainer(container) {
    if (!container) return;
    container.addEventListener('click', (e) => {
      const check = e.target.closest('[data-check-stop]');
      if (check && container.contains(check)) {
        e.stopPropagation();
        toggleVisited(check.dataset.checkStop);
        return;
      }
      const card = e.target.closest('[data-stop-card]');
      if (card && container.contains(card)) {
        handleStopActivate(card.dataset.stopCard, card);
      }
    });
    container.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const card = e.target.closest('[data-stop-card]');
      if (!card || !container.contains(card)) return;
      if (e.target.closest('[data-check-stop]')) return;
      e.preventDefault();
      handleStopActivate(card.dataset.stopCard, card);
    });
  }

  /* ======================================================================
     Map
     ====================================================================== */
  const REGION_LABELS = [
    { coords: [69.48, 36.65], en: 'BARENTS SEA', cn: '巴伦支海' },
    { coords: [68.62, 34.92], en: 'KOLA PENINSULA', cn: '科拉半岛' },
    { coords: [67.55, 32.9], en: 'KHIBINY', cn: '希比内山脉' }
  ];

  function getManifestSet() {
    const manifest = window.TRIP_TILE_MANIFEST;
    if (manifest && Array.isArray(manifest.tiles)) return new Set(manifest.tiles);
    return new Set();
  }

  function tileUrlFor(coords, manifestSet) {
    const key = `${coords.z}/${coords.x}/${coords.y}`;
    if (manifestSet.has(key)) return `tiles/${key}.png`;
    // Yandex core-renderer uses an EPSG:3395 grid, so it must not be mixed with the
    // re-projected local tiles via standard Leaflet XYZ fallbacks. Uncovered areas
    // stay as a dark, transparent canvas instead of showing misaligned tiles.
    return 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  }

  function initMap() {
    const mapEl = $('#map');
    const loader = $('#mapLoader');
    if (!mapEl) return;
    if (!window.L || !window.L.map) {
      if (loader) loader.innerHTML = `<div class="loader-orbit"><span></span><i></i></div><p>地图库未加载</p><small>行程、清单与行前贴士仍可使用</small>`;
      return;
    }
    try {
      const manifestSet = getManifestSet();
      const BaseLayer = L.TileLayer.extend({
        getTileUrl(coords) { return tileUrlFor(coords, manifestSet); }
      });
      state.map = L.map(mapEl, {
        zoomControl: false,
        attributionControl: true,
        minZoom: 6,
        maxZoom: 17,
        zoomSnap: 0.25,
        zoomDelta: 1,
        wheelPxPerZoomLevel: 100,
        maxBounds: [[67.3, 32.2], [69.6, 36.2]],
        maxBoundsViscosity: 0.85,
        worldCopyJump: false,
        preferCanvas: false
      });
      const map = state.map;
      map.attributionControl.setPrefix(false);
      map.setView([68.55, 34.2], 7, { animate: false });

      const offlineCount = manifestSet.size;
      const attribution = '&copy; <a href="https://yandex.ru/maps/" target="_blank" rel="noopener">Яндекс Карты</a>' + (offlineCount ? ` · 离线预载 ${offlineCount} 张` : '') + ' · 仅作行程参考';
      state.tileLayer = new BaseLayer('', {
        minZoom: 6,
        minNativeZoom: 8,
        maxZoom: 17,
        maxNativeZoom: 15,
        tileSize: 256,
        attribution: attribution,
        updateWhenIdle: true,
        keepBuffer: 2,
        errorTileUrl: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
      }).addTo(map);
      state.tileLayer.on('tileerror', () => {
        state.tileErrors += 1;
        if (!navigator.onLine && !state.offlineToastShown) {
          state.offlineToastShown = true;
          showToast('离线：该区域底图未预载，路线与点位仍可查看');
        }
      });
      state.tileLayer.on('load', () => { if (loader) setTimeout(() => loader.classList.add('is-hidden'), 260); });

      // Subtle geographic context: graticule + region labels (overview only)
      const graticule = [
        [[68, 32.5], [68, 35.8]], [[69, 32.5], [69, 35.8]],
        [[67.35, 33], [69.4, 33]], [[67.35, 35], [69.4, 35]]
      ];
      graticule.forEach((pts) => {
        L.polyline(pts, { color: '#c6e4de', weight: 1, opacity: 0.15, dashArray: '2 10', interactive: false }).addTo(map);
      });
      const labelPane = map.createPane('geoLabelPane');
      labelPane.style.zIndex = '430';
      labelPane.style.pointerEvents = 'none';
      state.geoLabelLayer = L.layerGroup();
      REGION_LABELS.forEach((l) => {
        const marker = L.marker(l.coords, {
          pane: 'geoLabelPane', interactive: false, keyboard: false,
          icon: L.divIcon({ className: '', html: `<div class="geo-label"><strong>${esc(l.en)}</strong><span>${esc(l.cn)}</span></div>`, iconSize: [230, 44], iconAnchor: [115, 22] })
        });
        state.geoLabelLayer.addLayer(marker);
      });
      map.on('zoomend', updateGeoLabelsVisibility);
      updateGeoLabelsVisibility();

      state.routeLayer = L.layerGroup().addTo(map);
      const clusterOptions = {
        showCoverageOnHover: false,
        maxClusterRadius: function (zoom) { return zoom >= 14 ? 34 : 46; },
        spiderfyOnMaxZoom: true,
        disableClusteringAtZoom: 17,
        zoomToBoundsOnClick: true,
        spiderfyDistanceMultiplier: 1.35,
        removeOutsideVisibleBounds: true,
        animate: true,
        animateAddingMarkers: false,
        spiderLegPolylineOptions: { weight: 1.5, color: '#b9ded8', opacity: 0.5, dashArray: '2 5' },
        iconCreateFunction: clusterIcon
      };
      state.clusterLayer = (window.L && L.markerClusterGroup) ? L.markerClusterGroup(clusterOptions) : L.layerGroup();
      state.clusterLayer.addTo(map);

      map.on('click', () => { if (state.selectedPlaceId) closePlaceCard(); });
      map.whenReady(() => {
        state.mapReady = true;
        if (loader) setTimeout(() => loader.classList.add('is-hidden'), 520);
        onMapViewShown();
      });
      setTimeout(() => { if (loader) loader.classList.add('is-hidden'); }, 5000);
    } catch (err) {
      console.error('Map init failed', err);
      if (loader) loader.innerHTML = `<div class="loader-orbit"><span></span><i></i></div><p>地图暂时无法加载</p><small>行程、清单与行前贴士仍可使用</small>`;
      state.map = null;
    }
  }

  function updateGeoLabelsVisibility() {
    if (!state.map || !state.geoLabelLayer) return;
    const show = state.map.getZoom() <= 8.75;
    if (show === state.geoLabelsVisible) return;
    state.geoLabelsVisible = show;
    if (show) state.geoLabelLayer.addTo(state.map);
    else state.geoLabelLayer.removeFrom(state.map);
  }

  function clusterIcon(cluster) {
    const children = cluster.getAllChildMarkers();
    const daysSet = new Set(children.map((m) => m.options && m.options.trip ? m.options.trip.displayDay : '').filter(Boolean));
    let dc = '#e8fbf5';
    let rgb = '232,251,245';
    if (daysSet.size === 1) {
      const d = dayById[Array.from(daysSet)[0]];
      if (d) { dc = d.color; rgb = d.colorRgb; }
    } else if (state.activeDay !== 'all' && dayById[state.activeDay]) {
      dc = dayById[state.activeDay].color;
      rgb = dayById[state.activeDay].colorRgb;
    }
    const count = cluster.getChildCount();
    const size = count < 10 ? 40 : count < 24 ? 46 : 52;
    return L.divIcon({
      html: `<div class="cluster" style="--dc:${dc};--dc-rgb:${rgb}"><span>${count}</span></div>`,
      className: 'trip-cluster-icon',
      iconSize: [size, size],
      iconAnchor: [size / 2, size / 2]
    });
  }

  function markerTrip(place) {
    const displayDay = state.activeDay === 'all' ? place.day : state.activeDay;
    const day = dayById[displayDay] || dayById[place.day];
    const list = dayPlaceIds[displayDay] || [];
    const seq = place.optional ? '★' : (list.indexOf(place.id) >= 0 ? list.indexOf(place.id) + 1 : place.order);
    return { place, placeId: place.id, displayDay, color: day.color, rgb: day.colorRgb, seq };
  }

  function createPlaceIcon(trip) {
    const active = state.selectedPlaceId === trip.placeId;
    const approx = trip.place.precision !== 'exact';
    const optional = !!trip.place.optional;
    const cls = ['marker', approx ? 'is-approx' : '', optional ? 'is-optional' : '', active ? 'is-active' : ''].filter(Boolean).join(' ');
    return L.divIcon({
      className: 'trip-marker-wrap',
      html: `<div class="${cls}" style="--dc:${trip.color};--dc-rgb:${trip.rgb}"><span class="marker__num">${esc(trip.seq)}</span></div>`,
      iconSize: [34, 34],
      iconAnchor: [17, 17]
    });
  }

  function visiblePlaceIds() {
    if (state.activeDay === 'all') return uniqueMapPlaces(false);
    return (dayPlaceIds[state.activeDay] || []).slice();
  }

  function renderMarkers() {
    if (!state.clusterLayer) return;
    state.clusterLayer.clearLayers();
    state.markerById.clear();
    const markers = [];
    for (const id of visiblePlaceIds()) {
      const place = places[id];
      if (!place) continue;
      const trip = markerTrip(place);
      const marker = L.marker(place.coords, {
        icon: createPlaceIcon(trip),
        keyboard: true,
        title: place.name,
        trip: trip,
        riseOnHover: true
      });
      marker.bindTooltip(`${place.short}${place.optional ? ' · 可选' : ''}${place.precision !== 'exact' ? ' · 位置示意' : ''}`, {
        direction: 'top', offset: [0, -18], className: 'trip-tooltip', opacity: 1
      });
      marker.on('click', (e) => {
        if (e && e.originalEvent) L.DomEvent.stopPropagation(e.originalEvent);
        selectPlace(place.id, { from: 'marker' });
      });
      markers.push(marker);
      state.markerById.set(id, marker);
    }
    if (markers.length) state.clusterLayer.addLayers(markers);
  }

  function fallbackRoute(dayId) {
    const pts = dayPlaces(dayId, false).map((p) => p.coords);
    return pts.length >= 2 ? [{ mode: 'drive', coordinates: pts, fallback: true }] : [];
  }

  function drawRoutes() {
    if (!state.routeLayer) return;
    state.routeLayer.clearLayers();
    const dayIds = state.activeDay === 'all' ? days.map((d) => d.id) : [state.activeDay];
    const allMode = state.activeDay === 'all';
    const routes = window.TRIP_ROUTES || {};
    for (const dayId of dayIds) {
      const day = dayById[dayId];
      if (!day) continue;
      let segs = Array.isArray(routes[dayId]) && routes[dayId].length ? routes[dayId] : fallbackRoute(dayId);
      for (const seg of segs) {
        if (seg.optional && allMode) continue;
        if (!Array.isArray(seg.coordinates) || seg.coordinates.length < 2) continue;
        const isOptional = !!seg.optional;
        const isWalk = seg.mode === 'walk';
        const isBus = seg.mode === 'bus';
        const weight = isBus ? 4.6 : isWalk ? 3.1 : 4.1;
        const dashArray = isBus ? '9 9' : isWalk ? '1 7' : undefined;
        const opacity = allMode ? (isOptional ? 0.15 : 0.62) : (isOptional ? 0.35 : 0.92);
        const glow = L.polyline(seg.coordinates, {
          color: day.color, weight: weight + 6, opacity: allMode ? 0.08 : 0.12,
          lineCap: 'round', lineJoin: 'round', interactive: false, className: 'route-glow'
        });
        const line = L.polyline(seg.coordinates, {
          color: day.color, weight: weight, opacity: opacity,
          lineCap: 'round', lineJoin: 'round', interactive: false,
          dashArray: dashArray,
          className: `route-line route-line--${seg.mode || 'drive'}${isOptional ? ' route-line--optional' : ''}${seg.fallback ? ' route-line--fallback' : ''}`
        });
        state.routeLayer.addLayer(glow);
        state.routeLayer.addLayer(line);
      }
    }
  }

  function dayBounds(dayId) {
    let pts;
    if (state.activeDay === 'all') {
      pts = uniqueMapPlaces(false).map((id) => places[id].coords);
    } else {
      pts = dayPlaces(dayId, false).map((p) => p.coords);
      // Keep the closed Alyosha memorial visible as geographic context on D1,
      // while the far-south entrance stele stays optional and off the fit.
      if (dayId === 'd1' && places.alyosha) pts.push(places.alyosha.coords);
    }
    const bounds = L.latLngBounds(pts);
    return bounds.isValid() ? bounds : null;
  }

  function fitToDay(animate) {
    if (!state.map) return;
    if (state.activeDay !== 'all') {
      const routes = (window.TRIP_ROUTES || {})[state.activeDay] || [];
      const day = dayById[state.activeDay];
      if (!routes.length && day && Array.isArray(day.center)) {
        state.map.flyTo(day.center, day.zoom || 12.5, { duration: animate === false ? 0 : 0.75 });
        return;
      }
    }
    const bounds = dayBounds(state.activeDay);
    if (!bounds) return;
    const mobile = window.matchMedia('(max-width: 900px)').matches;
    const padTopLeft = mobile ? [30, 62] : [96, 86];
    const padBottomRight = mobile ? [30, 34] : [84, 70];
    const maxZoom = state.activeDay === 'all' ? 8 : (state.activeDay === 'd1' ? 13.7 : (state.activeDay === 'd4' ? 14.5 : 13.4));
    state.map.fitBounds(bounds, {
      paddingTopLeft: padTopLeft,
      paddingBottomRight: padBottomRight,
      maxZoom: maxZoom,
      animate: animate !== false,
      duration: 0.75
    });
  }

  function renderMapHead() {
    const head = $('#mapHead');
    const legend = $('#mapLegend');
    if (!head || !legend) return;
    const stage = $('#mapStage');
    if (state.activeDay === 'all') {
      if (stage) { stage.style.setProperty('--dc', '#e8fbf5'); stage.style.setProperty('--dc-rgb', '232,251,245'); }
      head.innerHTML = `<div class="map-head__row"><span class="map-head__day">5-DAY OVERVIEW</span><span class="map-head__date">2027.01.01 — 01.05</span></div><h2 class="map-head__title">五天四夜 · 极夜环线</h2><p class="map-head__sub">摩尔曼斯克 → 捷里别尔卡 → 基洛夫斯克</p>`;
      legend.innerHTML = days.map((d) => `<span class="legend-item"><span class="legend-dot" style="--dc:${d.color}"></span>${d.label} ${d.shortDate}</span>`).join('');
      return;
    }
    const day = dayById[state.activeDay];
    if (!day) return;
    if (stage) { stage.style.setProperty('--dc', day.color); stage.style.setProperty('--dc-rgb', day.colorRgb); }
    const routeSummary = day.routeLabel;
    head.innerHTML = `<div class="map-head__row"><span class="map-head__day">${day.label} · ${day.shortDate}</span><span class="map-head__date">${day.weekday}${todayDay && todayDay.id === day.id ? ' · 今天' : ''}</span></div><h2 class="map-head__title">${esc(day.title)}</h2><p class="map-head__sub">${esc(routeSummary)} · ${esc(day.stay)}</p>`;
    const routes = (window.TRIP_ROUTES || {})[state.activeDay] || [];
    const modes = new Set(routes.map((s) => s.mode === 'walk' ? 'walk' : s.mode === 'bus' ? 'bus' : 'drive'));
    let items = '';
    if (!routes.length) {
      items = `<span class="legend-item">${icon('info')}本日无固定路线 · 打枪地点以旅行社通知为准</span>`;
    } else {
      if (modes.has('drive')) items += `<span class="legend-item"><span class="legend-line"></span>行车</span>`;
      if (modes.has('walk')) items += `<span class="legend-item"><span class="legend-line legend-line--walk"></span>步行</span>`;
      if (modes.has('bus')) items += `<span class="legend-item"><span class="legend-line legend-line--bus"></span>${state.activeDay === 'd3' ? '241 路' : '巴士'}</span>`;
      const hasApprox = visiblePlaceIds().some((id) => places[id] && places[id].precision !== 'exact');
      if (hasApprox) items += `<span class="legend-item"><span class="legend-approx"></span>位置示意</span>`;
      if (routes.some((s) => s.optional)) items += `<span class="legend-item"><span class="legend-line legend-line--bus" style="opacity:.45"></span>备选返程</span>`;
    }
    legend.innerHTML = items;
  }

  function renderMapForDay(opts) {
    opts = opts || {};
    if (!state.map) return;
    renderMapHead();
    drawRoutes();
    renderMarkers();
    updateGeoLabelsVisibility();
    if (opts.fit !== false) fitToDay(opts.animate !== false);
  }

  function activateDay(dayId, opts) {
    opts = opts || {};
    if (dayId !== 'all' && !dayById[dayId]) dayId = 'd1';
    state.activeDay = dayId;
    state.renderedMapDay = dayId;
    const app = $('#app');
    if (app) app.dataset.day = dayId;
    if (state.selectedPlaceId) closePlaceCard({ silent: true });
    renderDayTabs();
    renderSidebar();
    renderMobileSheet();
    renderMapForDay({ fit: true, animate: opts.animate !== false });
    const panel = $('#sidebarPanel');
    if (panel) panel.scrollTop = 0;
    updateWeatherUI();
  }

  function updateMarkerIcons(prevId, nextId) {
    const ids = [prevId, nextId].filter(Boolean);
    for (const id of Array.from(new Set(ids))) {
      const marker = state.markerById.get(id);
      if (marker && marker.options && marker.options.trip) {
        marker.setIcon(createPlaceIcon(marker.options.trip));
      }
    }
  }

  function getAdjacentPlaces(placeId, dayId) {
    const list = dayPlaces(dayId, false);
    let idx = list.findIndex((p) => p.id === placeId);
    if (idx < 0) return { prev: null, next: null, index: -1, total: list.length };
    return { prev: list[idx - 1] || null, next: list[idx + 1] || null, index: idx, total: list.length };
  }

  function renderPlaceCard(opts) {
    const card = $('#placeCard');
    const backdrop = $('#placeBackdrop');
    if (!card || !state.selectedPlaceId) return;
    const place = places[state.selectedPlaceId];
    if (!place) return;
    const dayId = state.activeDay === 'all' ? place.day : state.activeDay;
    const day = dayById[dayId] || dayById[place.day];
    const dayStopsForPlace = (day.stops || []).filter((s) => s.place === place.id);
    const stop = (opts && opts.stopId)
      ? days.flatMap((d) => d.stops).find((s) => s.id === opts.stopId)
      : (dayStopsForPlace[0] || null);
    const timeFor = (s) => `${s.start}${s.end && s.end !== '夜间' ? '–' + s.end : (s.end ? ' ' + s.end : '')}`;
    const timeLabel = stop
      ? (opts && opts.stopId ? timeFor(stop) : dayStopsForPlace.map(timeFor).join(' / '))
      : '路线节点';
    const adjacent = getAdjacentPlaces(place.id, dayId);
    const precisionNote = place.precision === 'exact' ? '坐标精确定位' : '位置为片区 / 坐标附近示意，出发前请以预约单或现场为准';
    const alert = place.alert ? `<div class="place-card__alert">${icon('warning')}<span>${esc(place.alert)}</span></div>` : '';
    card.style.setProperty('--dc', day.color);
    card.style.setProperty('--dc-rgb', day.colorRgb);
    card.innerHTML = `
      <div class="place-card__top">
        <div class="place-card__id">
          <span class="day-chip">${day.label}${place.optional ? ' · 可选' : ''}</span>
          <span class="place-card__time">${esc(timeLabel)}</span>
        </div>
        <button type="button" class="place-card__close" data-close-place aria-label="关闭地点详情">${icon('close')}</button>
      </div>
      <h2 class="place-card__title">${esc(place.name)}</h2>
      <p class="place-card__ru">${esc(place.ru)}</p>
      <div class="place-card__tags">${tagsHTML(place.tags)}</div>
      ${alert}
      <p class="place-card__intro">${esc(place.intro)}</p>
      <div class="place-card__section">
        <div class="place-card__label">${icon('sparkles')}现场小贴士</div>
        <ul class="place-card__tips">${(place.tips || []).map((t) => `<li>${esc(t)}</li>`).join('')}</ul>
      </div>
      <div class="place-card__coords">
        <span>${formatCoords(place.coords)}<small>${esc(precisionNote)}</small></span>
        <button type="button" class="copy-mini" data-copy-coords="${esc(place.id)}" aria-label="复制坐标">${icon('copy')}复制</button>
      </div>
      <div class="place-card__actions">
        <a class="btn btn--primary" href="${yandexSearchUrl(place)}" target="_blank" rel="noopener">${icon('navigation')}Yandex 地图</a>
        <a class="btn btn--ghost" href="${googleMapsUrl(place)}" target="_blank" rel="noopener">${icon('globe')}Google 地图</a>
      </div>
      <div class="place-card__nav">
        <button type="button" data-place-nav="prev" ${adjacent.prev ? '' : 'disabled'}>${icon('arrow-left')}上一站${adjacent.prev ? `<span style="color:var(--muted);font-weight:500"> · ${esc(adjacent.prev.short)}</span>` : ''}</button>
        <span>${adjacent.index >= 0 ? `${String(adjacent.index + 1).padStart(2, '0')} / ${String(adjacent.total).padStart(2, '0')}` : '—'}</span>
        <button type="button" data-place-nav="next" ${adjacent.next ? '' : 'disabled'}>${adjacent.next ? `<span style="color:var(--muted);font-weight:500">${esc(adjacent.next.short)} · </span>` : ''}下一站${icon('arrow-right')}</button>
      </div>`;
    card.hidden = false;
    // Keep the map visible above the sheet on mobile; tapping the map closes the card.
    if (backdrop) backdrop.hidden = true;
    card.scrollTop = 0;
    updateStopSelection();
    updateMarkerIcons(opts && opts.prevId, place.id);
    focusPlaceOnMap(place);
  }

  function selectPlace(placeId, opts) {
    opts = opts || {};
    const place = places[placeId];
    if (!place) return;
    if (state.view !== 'map') return;
    const prevId = state.selectedPlaceId;
    state.selectedPlaceId = placeId;
    const dayId = state.activeDay === 'all' ? place.day : state.activeDay;
    let stopId = opts.stopId || null;
    if (!stopId) {
      const stop = getStopForPlace(placeId, dayId);
      stopId = stop ? stop.id : null;
    }
    state.selectedStopId = stopId;
    if (opts.from === 'timeline' || opts.from === 'pending') state.lastFocused = document.activeElement;
    renderPlaceCard({ stopId: stopId, prevId: prevId });
    if (opts.from === 'marker') updateStopSelection();
  }

  function closePlaceCard(opts) {
    opts = opts || {};
    const card = $('#placeCard');
    const backdrop = $('#placeBackdrop');
    const prevId = state.selectedPlaceId;
    state.selectedPlaceId = null;
    state.selectedStopId = null;
    if (card) { card.hidden = true; card.innerHTML = ''; }
    if (backdrop) backdrop.hidden = true;
    updateMarkerIcons(prevId, null);
    updateStopSelection();
    if (!opts.silent && state.lastFocused && typeof state.lastFocused.focus === 'function') {
      try { state.lastFocused.focus({ preventScroll: true }); } catch (err) { /* ignore */ }
    }
  }

  function focusPlaceOnMap(place) {
    if (!state.map) return;
    const map = state.map;
    const mapRect = map.getContainer().getBoundingClientRect();
    const mobile = window.matchMedia('(max-width: 900px)').matches;
    const card = $('#placeCard');
    const cardRect = card && !card.hidden ? card.getBoundingClientRect() : null;
    const currentZoom = map.getZoom();
    // Respect the zoom levels covered by the preloaded tile set for each location.
    const zoomCaps = {
      'entrance-sign': 12.5, 'bolshoy-vudyavr': 13.5,
      'dragon-eggs': 14.5, 'ice-floating': 14.5, 'teriberka-stop': 14.5
    };
    const preferredZoom = zoomCaps[place.id] || 15;
    const targetZoom = Math.min(15, Math.max(currentZoom, preferredZoom));
    let targetXRel = mapRect.width / 2;
    let targetYRel = mapRect.height / 2;
    if (mobile) {
      const visibleBottom = cardRect ? Math.min(mapRect.bottom, cardRect.top) : mapRect.bottom;
      const visibleHeight = Math.max(40, visibleBottom - mapRect.top);
      targetYRel = Math.max(34, visibleHeight * 0.52);
      targetXRel = mapRect.width / 2;
      if (visibleHeight < 70) targetYRel = 34;
    } else if (cardRect) {
      const usableWidth = Math.max(220, mapRect.width - cardRect.width - 24);
      targetXRel = usableWidth / 2;
      targetYRel = mapRect.height / 2;
    }
    const P = map.project(L.latLng(place.coords), targetZoom);
    const center = map.unproject(P.add([mapRect.width / 2 - targetXRel, mapRect.height / 2 - targetYRel]), targetZoom);
    map.flyTo(center, targetZoom, { duration: mobile ? 0.75 : 0.65, easeLinearity: 0.25 });
  }

  /* ======================================================================
     Place card events
     ====================================================================== */
  function bindPlaceCard() {
    const card = $('#placeCard');
    const backdrop = $('#placeBackdrop');
    if (card) {
      card.addEventListener('click', (e) => {
        if (e.target.closest('[data-close-place]')) { closePlaceCard(); return; }
        const copy = e.target.closest('[data-copy-coords]');
        if (copy) {
          const place = places[copy.dataset.copyCoords];
          if (place) copyText(formatCoords(place.coords), '坐标');
          return;
        }
        const nav = e.target.closest('[data-place-nav]');
        if (nav) {
          const place = places[state.selectedPlaceId];
          if (!place) return;
          const dayId = state.activeDay === 'all' ? place.day : state.activeDay;
          const adjacent = getAdjacentPlaces(place.id, dayId);
          const target = nav.dataset.placeNav === 'prev' ? adjacent.prev : adjacent.next;
          if (target) selectPlace(target.id, { from: 'nav' });
        }
      });
    }
    if (backdrop) backdrop.addEventListener('click', () => closePlaceCard());
  }

  /* ======================================================================
     Live data: weather + KP
     ====================================================================== */
  function weatherMeta(code) {
    const c = Number(code);
    if (c === 0 || c === 1) return { label: c === 0 ? '晴朗' : '大致晴朗', icon: 'moon' };
    if (c === 2) return { label: '局部多云', icon: 'cloud' };
    if (c === 3) return { label: '阴天', icon: 'cloud' };
    if (c === 45 || c === 48) return { label: '雾', icon: 'fog' };
    if (c >= 51 && c <= 67) return { label: '雨 / 冻雨', icon: 'rain' };
    if ((c >= 71 && c <= 77) || c === 85 || c === 86) return { label: '降雪', icon: 'snow' };
    if (c >= 80 && c <= 82) return { label: '阵雨', icon: 'rain' };
    if (c >= 95) return { label: '雷暴', icon: 'rain' };
    return { label: '多云', icon: 'cloud' };
  }

  function kpLabel(kp) {
    if (kp >= 6) return '强 · 值得盯云量';
    if (kp >= 5) return '磁暴级 · 很可能可见';
    if (kp >= 4) return '活跃 · 值得出门';
    if (kp >= 3) return '较弱 · 高纬可能可见';
    return '平静 · 仍可碰碰运气';
  }

  async function fetchWithTimeout(url, ms) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    try {
      const res = await fetch(url, { signal: ctrl.signal, cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res;
    } finally {
      clearTimeout(timer);
    }
  }

  async function loadLiveData() {
    if (state.live.busy) return;
    if (!navigator.onLine) { updateWeatherUI(); return; }
    state.live.busy = true;
    state.live.failed = false;
    const pointEntries = Object.entries(meta.weatherPoints || {});
    const weatherTasks = pointEntries.map(async ([key, pt]) => {
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${pt.lat}&longitude=${pt.lon}&daily=temperature_2m_max,temperature_2m_min,cloud_cover_mean,wind_speed_10m_max,weather_code&timezone=Europe%2FMoscow&start_date=${meta.start}&end_date=${meta.end}`;
      const res = await fetchWithTimeout(url, 8000);
      const json = await res.json();
      if (json && json.daily && Array.isArray(json.daily.time)) {
        json.daily.time.forEach((date, i) => {
          state.live.weather[`${key}|${date}`] = {
            tmax: json.daily.temperature_2m_max ? json.daily.temperature_2m_max[i] : null,
            tmin: json.daily.temperature_2m_min ? json.daily.temperature_2m_min[i] : null,
            cloud: json.daily.cloud_cover_mean ? json.daily.cloud_cover_mean[i] : null,
            wind: json.daily.wind_speed_10m_max ? json.daily.wind_speed_10m_max[i] : null,
            code: json.daily.weather_code ? json.daily.weather_code[i] : null
          };
        });
      }
    });
    const kpTask = (async () => {
      const res = await fetchWithTimeout('https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json', 6500);
      const arr = await res.json();
      if (Array.isArray(arr) && arr.length) {
        const last = arr[arr.length - 1];
        const v = last && (last.Kp != null ? last.Kp : (Array.isArray(last) ? last[1] : null));
        if (v != null && !Number.isNaN(Number(v))) state.live.kp = { value: Number(v), time: last.time_tag || '' };
      }
    })();
    const results = await Promise.allSettled([...weatherTasks, kpTask]);
    const weatherResults = results.slice(0, weatherTasks.length);
    if (weatherResults.length && weatherResults.every((r) => r.status === 'rejected')) state.live.failed = true;
    state.live.loaded = true;
    state.live.busy = false;
    updateWeatherUI();
  }

  function kpPillHTML(extraClass) {
    if (!state.live.kp) return '';
    const kp = state.live.kp.value;
    return `<span class="weather-pill weather-pill--kp${kp >= 4 ? ' is-warm' : ''}${extraClass ? ' ' + extraClass : ''}">${icon('sparkles')}当前 KP <b>${kp.toFixed(1)}</b></span>`;
  }

  function updateWeatherUI() {
    const online = navigator.onLine;
    const hasAnyWeather = Object.keys(state.live.weather).length > 0;
    $$('[data-weather-day]').forEach((el) => {
      const day = dayById[el.dataset.weatherDay];
      if (!day) return;
      if (!online) {
        el.innerHTML = `<span class="weather-pill weather-pill--muted">${icon('info')}离线 · 天气暂不可用</span>`;
        return;
      }
      const w = state.live.weather[`${day.weatherKey}|${day.date}`];
      if (!w) {
        el.innerHTML = state.live.loaded ? `<span class="weather-pill weather-pill--muted">${icon('info')}天气暂不可用</span>` : `<span class="weather-skeleton">天气加载中</span>`;
        return;
      }
      const metaW = weatherMeta(w.code);
      const tmax = w.tmax != null ? Math.round(w.tmax) : '—';
      const tmin = w.tmin != null ? Math.round(w.tmin) : '—';
      const cloud = w.cloud != null ? Math.round(w.cloud) : '—';
      const windMs = w.wind != null ? Math.round(w.wind / 3.6) : '—';
      el.innerHTML = `<span class="weather-pill">${icon(metaW.icon)}<span><b>${tmin}° ~ ${tmax}°C</b> · ${esc(metaW.label)}</span></span><span class="weather-pill">${icon('cloud')}云量 <b>${cloud}%</b></span><span class="weather-pill">${icon('wind')}风 <b>${windMs} m/s</b></span>${kpPillHTML()}`;
    });
    const kpEl = $('#kpLive');
    if (kpEl) {
      if (!online && !state.live.kp) {
        kpEl.className = 'weather-pill weather-pill--kp';
        kpEl.innerHTML = `${icon('sparkles')}离线 · KP 暂不可用`;
      } else if (state.live.kp) {
        const kp = state.live.kp.value;
        kpEl.className = 'weather-pill weather-pill--kp' + (kp >= 4 ? ' is-warm' : '');
        kpEl.innerHTML = `${icon('sparkles')}当前 KP <b>${kp.toFixed(1)}</b> · ${esc(kpLabel(kp))}`;
      } else if (state.live.loaded) {
        kpEl.className = 'weather-pill weather-pill--kp';
        kpEl.innerHTML = `${icon('sparkles')}KP 暂不可用`;
      } else {
        kpEl.className = 'weather-pill weather-pill--kp';
        kpEl.innerHTML = `${icon('sparkles')}KP 加载中`;
      }
    }
    const liveNote = $('#liveNote');
    if (liveNote) {
      liveNote.textContent = !online
        ? '当前离线：天气与 KP 需要网络；行程与离线地图仍可使用。'
        : (state.live.failed && !hasAnyWeather ? '实时天气接口暂不可用，请以当地预报为准。' : '天气来自 Open-Meteo，KP 来自 NOAA SWPC；仅作行前参考，以当地预报为准。');
    }
  }

  /* ======================================================================
     Itinerary page
     ====================================================================== */
  function fullStopHTML(stop, day) {
    const place = stop.place ? places[stop.place] : null;
    return `<div class="itinerary-stop${place ? ' itinerary-stop--place' : ''}" data-stop-id="${esc(stop.id)}">
      <div class="itinerary-stop__time"><b>${esc(stop.start)}</b><span>${esc(stop.end && stop.end !== '夜间' ? '至 ' + stop.end : (stop.end || ''))}</span></div>
      <div class="itinerary-stop__card">
        <div class="itinerary-stop__head">
          <h3 class="itinerary-stop__title">${esc(stop.title)}</h3>
          ${stop.warn ? `<span class="stop__warn">${icon('warning')}${esc(stop.warn)}</span>` : ''}
        </div>
        <p class="itinerary-stop__lead">${esc(stop.lead || '')}</p>
        ${stop.desc ? `<p class="itinerary-stop__desc">${esc(stop.desc)}</p>` : ''}
        ${(stop.tips && stop.tips.length) ? `<ul class="itinerary-stop__tips">${stop.tips.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>` : ''}
        <div class="itinerary-stop__foot">
          <div class="itinerary-stop__tags">${tagsHTML(stop.tags)}</div>
          ${place ? `<button type="button" class="itinerary-stop__map" data-open-place="${esc(place.id)}" data-day="${day.id}">${icon('pin')} 地图定位 ${icon('arrow-up-right')}</button>` : ''}
        </div>
      </div>
    </div>`;
  }

  function plansHTML(day) {
    if (!day.plans || !day.plans.length) return '';
    return `<div class="it-day__plans">
      <div class="plan-head">${icon('route')}D5 三种走法 · 出发前选一个</div>
      <div class="plan-grid">${day.plans.map((p) => `<div class="plan-card plan-card--${p.id}" style="--dc:${day.color};--dc-rgb:${day.colorRgb}"><span class="plan-card__label">${esc(p.label)}</span><h4 class="plan-card__title">${esc(p.title)}</h4><p class="plan-card__text">${esc(p.text)}</p></div>`).join('')}</div>
    </div>`;
  }

  function siteFooterHTML() {
    return `<footer class="site-footer">
      <div>
        <div class="site-footer__brand"><span class="brand__mark" aria-hidden="true"><svg viewBox="0 0 32 32"><use href="#i-logo"></use></svg></span>极夜坐标 · Polar Night Atlas 2027</div>
        <div style="margin-top:6px">A personal field guide for Murmansk, Teriberka &amp; Khibiny.</div>
      </div>
      <div class="site-footer__meta"><b>信息整理于 2026-12-29。</b> 地图点位、营业时间、班次与价格请以预约单、官方渠道及现场为准；极光与天气为实时参考，不构成保证。底图 © <a href="https://yandex.ru/maps/" target="_blank" rel="noopener">Яндекс Карты</a>；天气 Open-Meteo；KP NOAA SWPC。</div>
    </footer>`;
  }

  function buildItinerary() {
    const page = $('#itineraryPage');
    if (!page) return;
    const placeCount = uniqueMapPlaces(false).length;
    const nav = days.map((d) => `<button type="button" class="it-pill" data-scroll-day="${d.id}" style="--dc:${d.color};--dc-rgb:${d.colorRgb}"><i aria-hidden="true"></i>${d.label} · ${d.shortDate} ${esc(d.title)}</button>`).join('');
    const sections = days.map((d) => `
      <section class="it-day" id="it-${d.id}" style="--dc:${d.color};--dc-rgb:${d.colorRgb}" aria-labelledby="it-title-${d.id}">
        <aside class="it-day__side">
          <span class="it-day__num" aria-hidden="true">${String(d.num).padStart(2, '0')}</span>
          <p class="it-day__date">${d.label} · ${formatDateDot(d.date)} · ${d.weekday}${todayDay && todayDay.id === d.id ? ' · 今天' : ''}</p>
          <h2 class="it-day__title" id="it-title-${d.id}">${esc(d.title)}</h2>
          <p class="it-day__intro">${esc(d.intro)}</p>
          <dl class="it-day__facts">
            <div class="it-fact"><dt>住宿</dt><dd>${esc(d.stay)}</dd></div>
            <div class="it-fact"><dt>区域</dt><dd>${esc(d.routeLabel)}</dd></div>
            <div class="it-fact"><dt>暮光</dt><dd>${esc(d.twilight)}</dd></div>
            <div class="it-fact"><dt>路线</dt><dd>${dayDistanceLabel(d.id) === '自由安排' ? '自由安排（仅打枪）' : '约 ' + dayDistanceLabel(d.id)}</dd></div>
          </dl>
          <button type="button" class="it-day__map-btn" data-goto-day="${d.id}">${icon('map')} 在地图中查看 ${icon('arrow-right')}</button>
        </aside>
        <div class="it-day__body">
          ${(d.alerts && d.alerts.length) ? `<div class="alerts">${d.alerts.map(alertStaticHTML).join('')}</div>` : ''}
          ${plansHTML(d)}
          <div class="itinerary-timeline">${d.stops.map((s) => fullStopHTML(s, d)).join('')}</div>
        </div>
      </section>`).join('');
    page.innerHTML = `
      <div class="page-wrap page-hero">
        <p class="eyebrow"><span class="eyebrow__line"></span>THE FIVE-DAY ROUTE · 2027</p>
        <div class="page-hero__en">Five days in the polar night</div>
        <h1>五天，从极夜走到雪线 <em>2027</em></h1>
        <p class="page-hero__lead">先看核对，再看风景。D1 已按阿廖沙封闭公告改为远观；D2 只保留 11:30 的室外打枪；D5 改为包车回程。每一站都标出需确认的细节，点「地图定位」可直接回到地图上的对应点位。</p>
        <div class="page-hero__meta">
          <span class="hero-chip">${icon('calendar')}<b>5 天 4 夜</b> · 2027.01.01 — 01.05</span>
          <span class="hero-chip">${icon('pin')}<b>${placeCount}</b> 个地图点位</span>
          <span class="hero-chip">${icon('checklist')}<b>${CRITICAL_CHECKS.length}</b> 项行前核对</span>
          <span class="hero-chip">${icon('moon')}全程 <b>${totalStops()}</b> 个行程节点</span>
        </div>
        <div class="hero-actions">
          <button type="button" class="btn btn--primary" data-goto-day="d1">${icon('map')} 打开互动地图</button>
          <button type="button" class="btn btn--ghost" data-open-tips="critical">${icon('compass')} 先看 ${CRITICAL_CHECKS.length} 项核对</button>
        </div>
      </div>
      <nav class="itinerary-nav" aria-label="按天跳转"><div class="itinerary-nav__inner">${nav}</div></nav>
      <div class="page-wrap itinerary-shell">
        ${sections}
        ${siteFooterHTML()}
      </div>`;
  }

  /* ======================================================================
     Tips page
     ====================================================================== */
  const CRITICAL_CHECKS = [
    {
      id: 'charter', priority: 'high', tag: '高优先级 · 今天问司机', no: '01',
      title: 'D5 包车：只回摩尔曼斯克，还是直达基洛夫斯克？',
      text: '包车已经替代 241 返程，时间更灵活。但从摩尔曼斯克到基洛夫斯克还有约 200 km / 3–3.5 小时车程；大木头日场约 09:00–18:50、夜场 20:00–22:50，18:50–20:00 缆车停运。',
      action: '问清司机：接车时间与地点、是否直达基洛夫斯克、行李空间与价格。直达约 5.5–6h（约 18:00–18:30 到），可赶 20:00–22:50 夜场；只到摩尔曼斯克（约 15:00 到）则需再转包车 / 火车+公交，约 18:30 到。建议住基洛夫斯克，D6 再滑日场或返程；不想赶就选 Plan C 不滑雪。'
    },
    {
      id: 'shooting', priority: 'high', tag: '高优先级 · 出发前确认', no: '02',
      title: 'D2 打枪 11:30 开始：确认接送与结束时间',
      text: '1 月 2 日现在只有这一项固定活动，11:30 开始。原表时长 1.5 小时，但结束时间、接送方式、是否含午餐与弹药都要以旅行社确认为准。',
      action: '确认：几点在酒店 / 集合点接（提前 10–15 分钟等）、体验多久、是否含弹药 / 枪型 / 耳罩 / 护目镜、结束后送回哪里、是否含午餐。把接送联系人电话与车牌截图保存；现场听从教练指令。'
    },
    {
      id: 'alyosha', priority: 'mid', tag: '已确认 · 行程已调整', no: '03',
      title: '阿廖沙封闭至 2028 年 10 月',
      text: '2026 年春起大修，道路管制至 2028-10-02，工程持续到 2028 年 10 月；围挡内不能进入，2027 年初会被脚手架包裹。',
      action: '不要安排入内或白跑上山。D1 已改为从列宁号 / морской вокзал 一带海滨远眺；想换角度可打车去西岸 Абрам-Мыс 观景台。'
    },
    {
      id: 'passport', priority: 'mid', tag: '中优先级 · 先线上办', no: '04',
      title: '极光护照：先在线付款，再去 ТИЦ 领取',
      text: '正式名称 Паспорт Полярника，1,900₽（本州居民 1,400₽）。流程：官网填表 → 上传 3×4 cm 竖版白底照（≥900×1200、≤3MB）→ 在线刷卡 → 到 ТИЦ 领取；不邮寄、只限本人、不需要护照原件。',
      action: 'ТИЦ：пр. Ленина 82，ДЦ «Арктика» 1 层，每日 09:00–17:00（含节假日）。建议出发前 1–2 天先提交；D1 14:30–16:00 去领取。护照本身无印章，室外盖章点是否有人值守不确定，别押在盖章上。'
    },
    {
      id: 'dragon', priority: 'mid', tag: '中优先级 · 提前办许可', no: '05',
      title: '龙蛋沙滩：先办自然公园许可',
      text: '«Териберка» 自然公园含龙蛋、Батарейский 瀑布等。外国人 1,000₽/人/天（俄公民 500₽）；必须提前在 oopt-murman.ru 办许可（填日期/车牌、QR 付款、邮件收证，最长 30 天）。园内禁止私家车，车停步道入口，步行约 15–20 分钟。',
      action: '出发前办好许可并截图 QR；风雪/风暴时公园可关闭、公路可封，留缓冲日。从 45 号码头车程约 3–5 分钟 + 步行 15–20 分钟；不要走到浪线/薄冰，2026-11 曾发生浪卷游客事故。'
    },
    {
      id: 'landmarks', priority: 'mid', tag: '中优先级 · 别走错', no: '06',
      title: '没有步行可达的“北极圈地标”',
      text: '真正的北极圈在摩尔曼斯克以南约 300 km（М-18 边界）。南入口 «Мурманск» 尖碑距火车站约 8.4 km 直线 / 约 10 km 车程，碑文 68°58′N / 33°03′O 是科拉湾 / 港口坐标，不是北极圈标志；69°N 在 «Ждущая» 旁，也没有已确认的永久标志。',
      action: 'D1 10:20 改为步行到 ТИЦ 咨询取暖（约 8–10 分钟）；若执意看南入口尖碑，请打车 15–20 分钟或去机场顺路停 10 分钟；不要把它排进步行段。'
    }
  ];
  function tipsTOC() {
    return [
      ['tips-critical', '先核对这 6 件事'],
      ['tips-aurora', '极夜、极光与天气'],
      ['tips-transport', '交通与 241 路'],
      ['tips-passport', '极光护照与盖章'],
      ['tips-driver', '给司机看 & 俄语'],
      ['tips-safety', '安全与应急'],
      ['tips-costs', '费用速查'],
      ['tips-offline', '离线与安装'],
      ['tips-links', '实用链接']
    ];
  }

  function buildTips() {
    const page = $('#tipsPage');
    if (!page) return;
    const toc = tipsTOC().map(([id, label], i) => `<button type="button" data-scroll-target="${id}"${i === 0 ? ' class="is-active"' : ''}>${label}</button>`).join('');
    const criticalHTML = CRITICAL_CHECKS.map((c) => `<article class="critical-card critical-card--${c.priority}">
      <div class="critical-card__top"><span class="critical-card__no" aria-hidden="true">${c.no}</span><span class="priority priority--${c.priority}">${esc(c.tag)}</span></div>
      <h3 class="critical-card__title">${esc(c.title)}</h3>
      <p class="critical-card__text">${esc(c.text)}</p>
      <div class="critical-card__action">${icon('check')}<span><b>要做的核对：</b>${esc(c.action)}</span></div>
    </article>`).join('');
    const daylightRows = daylight.map((d) => `<tr><td>${esc(d.city)}<br><span style="color:var(--faint);font-weight:400;font-size:10px">${esc(d.lat)}</span></td><td><span class="state-pill ${d.state === '极夜' ? 'state-pill--night' : 'state-pill--dusk'}">${esc(d.state)}</span></td><td style="white-space:nowrap">${esc(d.window)}</td><td>${esc(d.note)}</td></tr>`).join('');
    const kpCards = [
      { cls: 'low', v: '2–3', text: '高纬地区可能可见，尤其在捷里这种低光污染的地方；肉眼也许只是淡淡一条，相机更容易拍到。云量比 KP 更关键。' },
      { cls: 'mid', v: '4–5', text: '活跃。若云量低、风不大，值得穿暖出门；避开酒店灯光，找开阔、安全的空地。' },
      { cls: 'high', v: '6+', text: '磁暴级，很可能出现强烈极光。但也别只看 KP：阴天、暴雪或强风时，留在室内更安全。' }
    ].map((k) => `<div class="kp-card kp-card--${k.cls}"><div class="kp-card__value"><b>${k.v}</b><span>KP 区间</span></div><p>${k.text}</p></div>`).join('');
    const costRows = costs.map((c) => `<tr><td>${esc(c.item)}</td><td style="white-space:nowrap;color:var(--ink);font-weight:600">${esc(c.amount)}</td><td>${esc(c.note)}</td></tr>`).join('');
    const addressHTML = addresses.map((a) => `<div class="address-card">
      <div><p class="address-card__label">${esc(a.label)}</p><p class="address-card__ru">${esc(a.ru)}</p><p class="address-card__note">${esc(a.note)}</p></div>
      <button type="button" class="copy-btn" data-copy="${esc(a.ru)}" data-copy-label="${esc(a.label)}">${icon('copy')}复制</button>
    </div>`).join('');
    const phraseHTML = phrases.map((p) => `<div class="phrase-row"><span>${esc(p.cn)}</span><b lang="ru">${esc(p.ru)}</b></div>`).join('');
    const linksHTML = links.map((l) => `<a class="link-card" href="${esc(l.url)}" target="_blank" rel="noopener"><span><span class="link-card__label">${esc(l.label)}</span><span class="link-card__note">${esc(l.note)}</span></span>${icon('arrow-up-right')}</a>`).join('');

    page.innerHTML = `
      <div class="page-wrap page-hero">
        <p class="eyebrow"><span class="eyebrow__line"></span>FIELD NOTES · BEFORE YOU GO</p>
        <div class="page-hero__en">Read this before the snow</div>
        <h1>出发前，先把不确定性<br>关掉 <em>6</em> 件事</h1>
        <p class="page-hero__lead">D2 现在只有 11:30 的打枪；D5 改为包车回程，但「只回摩尔曼斯克还是直达基洛夫斯克」会直接影响当晚能否滑夜场。其余是阿廖沙封闭、极光护照线上办理、龙蛋许可与地标位置——不用焦虑，按下面的顺序一个个核对即可。</p>
        <div class="page-hero__meta">
          <span class="hero-chip">${icon('calendar')}<b>2027.01.01 — 01.05</b></span>
          <span class="hero-chip">${icon('clock')}莫斯科时间 <b>UTC+3</b></span>
          <span class="hero-chip">${icon('thermo')}极夜 · 约 <b>-10°C 至 -25°C</b></span>
          <span class="hero-chip">${icon('warning')}以预约单与现场为准</span>
        </div>
      </div>
      <div class="page-wrap tips-layout">
        <aside class="tips-toc" aria-label="本页目录"><p class="tips-toc__title">ON THIS PAGE</p>${toc}</aside>
        <div class="tips-content">
          <section class="tip-section" id="tips-critical">
            <div class="tip-section__head"><span class="tip-section__num" aria-hidden="true">01</span><h2>先核对这 6 件事</h2></div>
            <p class="tip-section__lead">前两件直接决定 D2 与 D5 的体验：打枪的接送与时长、包车是否直达基洛夫斯克；后四件是容易在现场踩坑的细节。建议今天先给旅行社/包车司机/酒店发消息，把不确定的都落成文字。</p>
            <div class="critical-grid">${criticalHTML}</div>
          </section>

          <section class="tip-section" id="tips-aurora">
            <div class="tip-section__head"><span class="tip-section__num" aria-hidden="true">02</span><h2>极夜、极光与天气</h2></div>
            <p class="tip-section__lead">1 月上旬的摩尔曼斯克（极夜 12/2–1/10）与捷里别尔卡（11/30–1/12）太阳不升起，只有中午几小时的微弱暮光；基洛夫斯克 12/30 已见太阳，1/1–1/5 白天约 1 小时，但有照明夜场。不要把「白天」当作可以长时间户外的理由，真正决定体感的是风与湿度。</p>
            <div class="live-strip"><span class="weather-pill weather-pill--kp" id="kpLive">${icon('sparkles')}KP 加载中</span><a class="live-link" href="https://www.swpc.noaa.gov/products/aurora-30-minute-forecast" target="_blank" rel="noopener">NOAA 极光预报 ${icon('arrow-up-right')}</a><a class="live-link" href="https://www.spaceweatherlive.com/en/auroral-activity/aurora-forecast.html" target="_blank" rel="noopener">云量 / 实况 ${icon('arrow-up-right')}</a></div>
            <p class="fineprint" id="liveNote">天气来自 Open-Meteo，KP 来自 NOAA SWPC；仅作行前参考，以当地预报为准。</p>
            <div class="tip-sub">每日暮光窗口</div>
            <div class="table-wrap"><table class="data-table"><thead><tr><th>地点</th><th>状态</th><th>微光窗口</th><th>怎么安排</th></tr></thead><tbody>${daylightRows}</tbody></table></div>
            <div class="tip-sub">KP 指数怎么读</div>
            <div class="kp-scale">${kpCards}</div>
            <div class="split-grid" style="margin-top:12px">
              <div class="info-card">
                <h3 class="info-card__title">${icon('cloud')}出门前看三件事</h3>
                <p><b>云量</b>：比 KP 更重要。云量高于 70% 时，极光再强也难看见。<br><b>风</b>：海边体感会低很多；风速大时把户外停留砍半。<br><b>KP</b>：3 以上就可以抱期待，4–5 更值得出门；但不要只看数字。</p>
                <p>页面顶部的「天气加载中」会变成当日温度、云量与风速；离线时显示暂不可用。</p>
              </div>
              <div class="info-card info-card--warm">
                <h3 class="info-card__title">${icon('sparkles')}等极光的规矩</h3>
                <p>单次户外不超过 30–40 分钟，回屋取暖、喝热饮；不要独自走到没有灯、没有同伴的海边。给眼睛 15–20 分钟暗适应，用红光头灯。</p>
                <p>相机/手机电池贴身保温；长曝光前先拍一张确认参数。肉眼看到的是灰白带，相机里才更绿，这很正常。</p>
              </div>
            </div>
          </section>

          <section class="tip-section" id="tips-transport">
            <div class="tip-section__head"><span class="tip-section__num" aria-hidden="true">03</span><h2>交通、接送与 241 路</h2></div>
            <p class="tip-section__lead">这趟行程的交通分三类：D3 的 241Э 长途公交、D5 的包车回程、以及市区打车/项目接送。公交靠「不迟到」和「提前买票」，包车靠提前确认「是否直达基洛夫斯克」。</p>
            <div class="split-grid">
              <div class="info-card info-card--accent">
                <h3 class="info-card__title">${icon('bus')}D3 241Э 速查</h3>
                <p><b>去程</b>：D3 08:00 从摩尔曼斯克火车站广场发车，约 11:10 到捷里别尔卡（Лодейное 约 11:20）；07:30–07:50 候车，车不等人。冬季时刻约 3h10，不是 5 小时。</p>
                <p><b>1/1 停运、1/2 起逐步恢复；D3（1/3）务必电话确认：+7 (8152) 45-48-84</b>（每日 08:30–20:00）。D5 改为包车回程，不乘 241 返程；票价约 776–780₽/单程（2027-01-31 前有效）。</p>
              </div>
              <div class="info-card">
                <h3 class="info-card__title">${icon('bus')}D3 上车点与买票</h3>
                <p>241Э 在摩尔曼斯克火车站广场发车。捷里别尔卡有两个停靠点：老村 «Териберка»（Мурманская улица 一带）与 «Териберка – Лодейное»（Лодейное 终点，近 45 号码头）。</p>
                <p><b>住 45 号码头请在 Лодейное 下车</b>；汽车站售票处或司机处买票，线上通常只能买去程。地图的 Лодейное 站只是片区参考点，以票面/司机为准。</p>
              </div>
              <div class="info-card info-card--warm">
                <h3 class="info-card__title">${icon('navigation')}D5 包车回程</h3>
                <p>包车已替代 241 返程，不受班次限制。请确认：几点到 Лодейное 住宿接、行李空间、<b>只回摩尔曼斯克还是直达基洛夫斯克</b>。若只到市区（约 2.5–3h，约 15:00 到），再往基洛夫斯克还有约 <b>200 km / 3–3.5h</b>。</p>
                <p>若同一辆车直达基洛夫斯克：约 5.5–6h，18:00–18:30 到，可从容赶 20:00–22:50 夜场。<b>建议住基洛夫斯克，D6 再滑日场或返程</b>；不想赶就选 Plan C 不滑雪。</p>
              </div>
              <div class="info-card">
                <h3 class="info-card__title">${icon('ski')}基洛夫斯克与雪场</h3>
                <p>基洛夫斯克站是<b>货运站、无客运</b>；火车通常到 <b>阿帕季特（Апатиты）</b> 再转公交 131（约 40 分钟）或打车约 30 分钟。1/5 周二没有 «Лыжная стрела»（仅周六去、周日回）。</p>
                <p>大木头北坡日场约 <b>09:00–18:50</b>、夜场 <b>20:00–22:50</b>（天气允许），18:50–20:00 缆车停运。雪票、雪具、教练另付，1/1–1/5 属高峰；参考日票线上约 3,900₽ / 现场 4,900₽、夜场约 1,900₽，以官网为准。</p>
              </div>
              <div class="info-card">
                <h3 class="info-card__title">${icon('navigation')}市区打车与捷里用车</h3>
                <p>俄罗斯本地常用 <b>Yandex Go / Yandex Maps</b>。阿廖沙已封闭，不再安排上山；灯塔、列宁号、南入口尖碑之间建议打车，港口/湖边风大，提前叫车。</p>
                <p>捷里四点位和司机谈「打包价 + 等候 + 回程」；住宿在 Лодейное，到老村约 2.5–3 km，冬季打车约 5–10 分钟。当地信号不稳定，记下司机电话或让酒店帮忙叫车。</p>
              </div>
            </div>
          </section>

          <section class="tip-section" id="tips-passport">
            <div class="tip-section__head"><span class="tip-section__num" aria-hidden="true">04</span><h2>极光护照与盖章</h2></div>
            <p class="tip-section__lead">极光护照是这趟旅程的仪式感，不是任务清单。把主办理点安排在 D1 下午，其他盖章点当作顺路惊喜，不要为了盖章折返。</p>
            <div class="split-grid">
              <div class="info-card info-card--accent">
                <h3 class="info-card__title">${icon('passport')}办理地点与时间</h3>
                <p><b>正式名称</b>：Паспорт Полярника（极光护照 / 北极探险者护照）。<br><b>领取地点</b>：摩尔曼斯克州旅游信息中心 ТИЦ，пр. Ленина 82，ДЦ «Арктика» 1 层。<br><b>时间</b>：每日 09:00–17:00（含周末与节假日）；捷里 ТИЦ 在 Дом культуры（ул. 1-я Пятилетка），周五–周日 09:00–17:00。</p>
                <p>官网：<a class="live-link" href="https://passport.murmansk.travel/" target="_blank" rel="noopener">passport.murmansk.travel ${icon('arrow-up-right')}</a></p>
              </div>
              <div class="info-card">
                <h3 class="info-card__title">${icon('mail')}材料、费用与盖章</h3>
                <p><b>流程</b>：官网填表（姓名、父称、生日、出生地）→ 上传 <b>3×4 cm 竖版白底照</b>（≥900×1200、≤3MB、JPG/PNG）→ 在线付 <b>1,900₽</b>（本州居民 1,400₽）→ 到 ТИЦ 领取。不邮寄、只限本人；<b>不需要护照原件</b>，带护照备用。</p>
                <p><b>盖章</b>：护照本身没有印章；ТИЦ 的 «На Севере» 长期可盖，捷里/基洛夫斯克等合作点可能要看自然公园/希比内照片，节假日可能休息，不要当作保证。</p>
              </div>
              <div class="info-card">
                <h3 class="info-card__title">${icon('food')}最北麦当劳现状</h3>
                <p>原「世界最北麦当劳」在 Ленинградская ул., 20/3（ТЦ «Волна»）。2022 年后品牌已改为俄版快餐 <b>«Вкусно — и точка»</b>，旧招牌与「世界最北」黄铜牌已撤；店内是否有坐标牌以现场为准。</p>
                <p>从火车站步行约 4 分钟，适合作为简餐和第一站打卡，不必抱太高期待。</p>
              </div>
              <div class="info-card info-card--warm">
                <h3 class="info-card__title">${icon('info')}新年假期提醒</h3>
                <p>1 月 1–10 日是俄罗斯新年假期（1/11 恢复工作）。餐厅、邮局、商场与盖章点的营业时间可能缩短或临时调整；241/241Э 在 1/1 停运、1/2 起逐步恢复，1/3 起绝大多数恢复。出门前在地图上看营业状态，或让酒店帮忙打电话确认。</p>
                <p>中央邮局 183038（пр. Ленина, 82а）是俄邮政在摩尔曼斯克州的“最北分局”，不是世界最北邮局；可寄明信片、买邮票、盖纪念戳。</p>
              </div>
            </div>
          </section>

          <section class="tip-section" id="tips-driver">
            <div class="tip-section__head"><span class="tip-section__num" aria-hidden="true">05</span><h2>给司机看 &amp; 备用俄语</h2></div>
            <p class="tip-section__lead">把俄文地址直接给司机看，比拼音和英文更可靠；点「复制」后可以粘贴到 Yandex Maps 或聊天窗口。</p>
            <div class="tip-sub">直接给司机看</div>
            <div class="address-grid">${addressHTML}</div>
            <div class="tip-sub">备用俄语</div>
            <div class="phrase-grid">${phraseHTML}</div>
          </section>

          <section class="tip-section" id="tips-safety">
            <div class="tip-section__head"><span class="tip-section__num" aria-hidden="true">06</span><h2>安全、应急与保险</h2></div>
            <p class="tip-section__lead">极夜的美建立在「准备充分」上。把紧急号码离线保存，把酒店地址和同伴电话写在纸上；任何项目如果安全员说取消，就取消。</p>
            <div class="emergency-grid">
              <a class="emergency-card" href="tel:112"><b>112</b><span>统一紧急救援</span><small>手机可直接拨打；说明位置与人数</small></a>
              <a class="emergency-card" href="tel:102"><b>102</b><span>警察</span><small>证件丢失、纠纷、被盗</small></a>
              <a class="emergency-card" href="tel:103"><b>103</b><span>急救</span><small>冻伤、受伤、失温</small></a>
              <a class="emergency-card" href="tel:101"><b>101</b><span>消防</span><small>火警与救援</small></a>
            </div>
            <div class="tip-sub">极寒与海边安全</div>
            <div class="split-grid">
              <div class="info-card">
                <h3 class="info-card__title">${icon('thermo')}冻伤信号</h3>
                <p>手指/脚趾/耳朵/鼻尖麻木、发白、发硬，或皮肤发红刺痛，都是危险信号。立刻进室内，用温水（不是热水）缓慢复温，不要用雪搓、不要直接烤火；严重时拨打 103。</p>
                <p>不要喝酒御寒；酒精会加速散热。暖宝宝不要直接贴在皮肤上。</p>
              </div>
              <div class="info-card">
                <h3 class="info-card__title">${icon('waves')}海边与冰面</h3>
                <p>不要走到浪线、薄冰或未开放的冰面；不要攀爬废弃船体、覆冰岩石；风雪天不要靠近悬崖边缘。浮冰漂浮严格听从安全员指令，有心血管疾病、孕期等情况先咨询医生。</p>
                <p>进 «Териберка» 自然公园前先在线办许可；强烈风暴时公园可关闭、公路可封。2026-11 龙蛋曾发生浪卷游客事故；海况差时项目取消是常态，把补拍沉船/秋千/王座作为替代方案就好。</p>
              </div>
              <div class="info-card">
                <h3 class="info-card__title">${icon('moon')}夜间与独行</h3>
                <p>极夜期间不要独自去海边、野外或没有灯的地方。看极光结伴出行，告知同伴去向，保持手机电量；带头灯（红光模式）与哨子。</p>
                <p>回程提前叫车，记下车牌/司机电话；捷里当地信号弱，别把回程押在「到了再叫车」。</p>
              </div>
              <div class="info-card info-card--warm">
                <h3 class="info-card__title">${icon('phone')}保险与联系人</h3>
                <p>出发前把保险救援电话、酒店前台电话、包车/向导电话截图并离线保存；确认保险是否覆盖滑雪、打枪与浮冰项目。</p>
                <p>丢失护照先报警（102）并联系使领馆；保留报警单与护照复印件。</p>
              </div>
            </div>
          </section>

          <section class="tip-section" id="tips-costs">
            <div class="tip-section__head"><span class="tip-section__num" aria-hidden="true">07</span><h2>费用速查</h2></div>
            <p class="tip-section__lead">只列出你行程里已经明确的数字；其余请以预约单/现场报价为准。俄罗斯很多地方仍以现金或本地银行卡为主，出发前准备足够卢布现金。</p>
            <div class="table-wrap"><table class="data-table"><thead><tr><th>项目</th><th>已知金额</th><th>备注</th></tr></thead><tbody>${costRows}</tbody></table></div>
          </section>

          <section class="tip-section" id="tips-offline">
            <div class="tip-section__head"><span class="tip-section__num" aria-hidden="true">08</span><h2>离线与安装</h2></div>
            <p class="tip-section__lead">建议出发前在线打开一次，等页面完全加载；网站会把页面、路线、清单和预载地图缓存在本机。即使捷里别尔卡信号不好，行程与地图仍可用。</p>
            <div class="split-grid">
              <div class="info-card info-card--accent">
                <h3 class="info-card__title">${icon('download')}装到主屏幕</h3>
                <p><b>iPhone（Safari）</b>：底部「分享」→「添加到主屏幕」。<br><b>Android（Chrome）</b>：右上角菜单 →「安装应用」或「添加到主屏幕」。<br><b>电脑（Chrome / Edge）</b>：地址栏右侧的安装图标，或右上角菜单 →「安装」。</p>
                <p>没有出现安装提示时，直接在浏览器里打开并收藏也可以离线使用。</p>
              </div>
              <div class="info-card">
                <h3 class="info-card__title">${icon('map')}离线能做什么</h3>
                <p>已预载 <b>${getManifestSet().size || '若干'}</b> 张深色地图瓦片，覆盖路线总览与三座城镇的关键区域；离线可查看行程、点位、路线、清单、地址与贴士。未预载区域会只显示路线与点位。</p>
                <p>实时天气、KP 指数与外部导航需要网络；离线时页面会明确提示。地图方向与坐标仅作行程参考，实际导航请用 Yandex Maps。</p>
              </div>
            </div>
            <p class="fineprint">地图底图 © Яндекс Карты，离线瓦片仅用于本行程的个人离线查看。若地图显示空白，请联网后刷新页面。</p>
          </section>

          <section class="tip-section" id="tips-links">
            <div class="tip-section__head"><span class="tip-section__num" aria-hidden="true">09</span><h2>实用链接</h2></div>
            <p class="tip-section__lead">这些是行前与旅途中会用到的官方或常用服务。外部链接需要网络，打开后以当地语言页面为准。</p>
            <div class="link-grid">${linksHTML}</div>
            <p class="fineprint">部分信息来自公开旅游资料与地图数据交叉核对，已尽量标注不确定项。由于冬季班次、修缮、营业时间与海况会变化，请务必以预约单、官方渠道和现场为准。</p>
          </section>
        </div>
      </div>
      <div class="page-wrap">${siteFooterHTML()}</div>`;
  }

  /* ======================================================================
     Checklist page
     ====================================================================== */
  const RING_CIRCUMFERENCE = 2 * Math.PI * 54;

  function checkKey(sectionId, itemId) { return sectionId + ':' + itemId; }

  function checklistBaseTotal() {
    return checklist.reduce((n, sec) => n + sec.items.length, 0);
  }

  function checklistStats() {
    let baseChecked = 0;
    for (const sec of checklist) {
      for (const item of sec.items) {
        if (state.checks[checkKey(sec.id, item.id)]) baseChecked += 1;
      }
    }
    const customChecked = state.custom.reduce((n, it) => n + (state.customDone[it.id] ? 1 : 0), 0);
    return {
      baseChecked,
      baseTotal: checklistBaseTotal(),
      customChecked,
      customTotal: state.custom.length,
      checked: baseChecked + customChecked,
      total: checklistBaseTotal() + state.custom.length
    };
  }

  function progressCardHTML() {
    return `<div class="progress-card" id="progressCard">
      <div class="progress-ring">
        <svg viewBox="0 0 132 132" aria-hidden="true"><defs><linearGradient id="ringGrad" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7DF2C6"/><stop offset="1" stop-color="#7FCBFF"/></linearGradient></defs><circle class="progress-ring__bg" cx="66" cy="66" r="54"/><circle class="progress-ring__fg" cx="66" cy="66" r="54" stroke-dasharray="${RING_CIRCUMFERENCE.toFixed(2)}" stroke-dashoffset="${RING_CIRCUMFERENCE.toFixed(2)}" data-ring/></svg>
        <div class="progress-ring__center"><b data-pct>0%</b><span>READY</span></div>
      </div>
      <h3 id="progressTitle">准备开始</h3>
      <p class="progress-card__sub" id="progressSub">已勾选 0 / ${checklistBaseTotal()} 项</p>
      <div class="progress-mini" id="progressMini"></div>
      <div class="progress-actions">
        <button type="button" class="btn btn--primary" data-install>${icon('download')} 离线保存 / 安装</button>
        <button type="button" class="btn btn--ghost" id="resetChecks">${icon('refresh')} 重置全部勾选</button>
      </div>
      <div class="progress-note">${icon('check')}<span>勾选保存在本机浏览器，不上传。清理浏览器数据会清空清单；自定义条目也只保存在这台设备。</span></div>
    </div>`;
  }

  function checkItemHTML(sec, item) {
    const id = checkKey(sec.id, item.id);
    const checked = !!state.checks[id];
    return `<label class="check-item"><input type="checkbox" data-check="${esc(id)}"${checked ? ' checked' : ''}><span class="check-box">${icon('check')}</span><span class="check-text">${esc(item.text)}</span></label>`;
  }

  function checklistSectionsHTML() {
    const base = checklist.map((sec) => {
      const done = sec.items.filter((it) => state.checks[checkKey(sec.id, it.id)]).length;
      return `<section class="check-card" data-section="${sec.id}" aria-labelledby="check-title-${sec.id}">
        <div class="check-card__head"><span class="check-card__icon" aria-hidden="true">${icon(sec.icon)}</span><div class="check-card__titlewrap"><h2 class="check-card__title" id="check-title-${sec.id}">${esc(sec.title)}</h2><p class="check-card__kicker">${esc(sec.kicker)}</p></div><span class="check-card__count" data-section-count="${sec.id}">${done}/${sec.items.length}</span></div>
        <div class="check-list">${sec.items.map((it) => checkItemHTML(sec, it)).join('')}</div>
      </section>`;
    }).join('');
    return base;
  }

  function customSectionHTML() {
    const items = state.custom.map((it) => {
      const done = !!state.customDone[it.id];
      return `<div class="custom-item${done ? ' is-done' : ''}" data-custom-id="${esc(it.id)}"><button type="button" class="check-box" role="checkbox" aria-checked="${done}" data-custom-check="${esc(it.id)}" aria-label="勾选：${esc(it.text)}">${icon('check')}</button><span class="custom-item__text">${esc(it.text)}</span><button type="button" class="custom-item__del" data-custom-del="${esc(it.id)}" aria-label="删除：${esc(it.text)}">${icon('close')}</button></div>`;
    }).join('');
    const done = state.custom.filter((it) => state.customDone[it.id]).length;
    return `<section class="check-card" id="customCard" aria-labelledby="check-title-custom">
      <div class="check-card__head"><span class="check-card__icon" aria-hidden="true">${icon('sparkles')}</span><div class="check-card__titlewrap"><h2 class="check-card__title" id="check-title-custom">自定义条目</h2><p class="check-card__kicker">只属于你的提醒 · 只保存在本机</p></div><span class="check-card__count" data-section-count="custom">${done}/${state.custom.length}</span></div>
      ${state.custom.length ? `<div class="custom-list">${items}</div>` : `<p class="custom-empty">还没有自定义条目。比如「把酒店俄文地址截图存相册」「带备用相机电池」。</p>`}
      <form class="custom-add" id="customForm" autocomplete="off"><input id="customInput" type="text" maxlength="80" placeholder="添加一条只属于你的提醒…" aria-label="添加自定义清单条目"><button class="btn" type="submit">${icon('plus')}添加</button></form>
      <p class="custom-form-hint">自定义条目不会上传；删除后不可恢复。</p>
    </section>`;
  }

  function buildChecklist() {
    const page = $('#checklistPage');
    if (!page) return;
    page.innerHTML = `
      <div class="page-wrap page-hero">
        <p class="eyebrow"><span class="eyebrow__line"></span>PACKING &amp; PREP · CHECKLIST</p>
        <div class="page-hero__en">Leave nothing to the cold</div>
        <h1>把该带的，<span class="nowrap">提前放进行李</span></h1>
        <p class="page-hero__lead">勾选会自动保存在这台设备上，不上传、不丢失。出发前把「证件与预约」全部勾完，比多带一件毛衣更重要。清单可以在旅途中随时回来补勾，也可以添加只属于你的提醒。</p>
        <div class="page-hero__meta">
          <span class="hero-chip">${icon('check')}<b data-hero-checked>0</b> / <span data-hero-total>${checklistBaseTotal()}</span> 已勾选</span>
          <span class="hero-chip">${icon('thermo')}防寒优先</span>
          <span class="hero-chip">${icon('download')}离线可用</span>
        </div>
      </div>
      <div class="page-wrap checklist-layout">
        <aside class="checklist-aside" aria-label="清单进度">${progressCardHTML()}</aside>
        <div class="checklist-main">
          <div id="checklistSections">${checklistSectionsHTML()}</div>
          <div id="customSectionWrap">${customSectionHTML()}</div>
          ${siteFooterHTML()}
        </div>
      </div>`;
    updateChecklistProgress();
    bindTipsSpy();
  }

  function updateChecklistProgress() {
    const stats = checklistStats();
    const pct = stats.total ? Math.round((stats.checked / stats.total) * 100) : 0;
    const ring = $('[data-ring]');
    if (ring) ring.style.strokeDashoffset = String(RING_CIRCUMFERENCE * (1 - pct / 100));
    const pctEl = $('[data-pct]');
    if (pctEl) pctEl.textContent = pct + '%';
    const titleEl = $('#progressTitle');
    if (titleEl) {
      let title = '准备开始';
      if (pct >= 100) title = '全部就绪，出发！';
      else if (pct >= 75) title = '只差最后几项';
      else if (pct >= 40) title = '清单过半，稳住';
      else if (pct > 0) title = '慢慢来，先办证件';
      titleEl.textContent = title;
    }
    const sub = $('#progressSub');
    if (sub) sub.textContent = `已勾选 ${stats.checked} / ${stats.total} 项${stats.customTotal ? `（含自定义 ${stats.customChecked}/${stats.customTotal}）` : ''}`;
    $$('[data-hero-checked]').forEach((el) => { el.textContent = String(stats.checked); });
    $$('[data-hero-total]').forEach((el) => { el.textContent = String(stats.total); });

    // mini bars
    const mini = $('#progressMini');
    if (mini) {
      const rows = checklist.map((sec) => {
        const done = sec.items.filter((it) => state.checks[checkKey(sec.id, it.id)]).length;
        const p = sec.items.length ? Math.round((done / sec.items.length) * 100) : 0;
        return `<div class="progress-mini__row" data-mini-row="${sec.id}"><span>${esc(sec.title)}</span><span class="progress-mini__bar"><i style="width:${p}%"></i></span><b>${done}/${sec.items.length}</b></div>`;
      });
      if (state.custom.length) {
        const done = stats.customChecked;
        const p = Math.round((done / state.custom.length) * 100);
        rows.push(`<div class="progress-mini__row" data-mini-row="custom"><span>自定义</span><span class="progress-mini__bar"><i style="width:${p}%"></i></span><b>${done}/${state.custom.length}</b></div>`);
      }
      mini.innerHTML = rows.join('');
    }
    // section header counters + checkbox states
    $$('.check-card[data-section]').forEach((card) => {
      const secId = card.dataset.section;
      const sec = checklist.find((s) => s.id === secId);
      if (!sec) return;
      const inputs = $$('input[data-check]', card);
      const done = inputs.filter((i) => i.checked).length;
      const cnt = $('[data-section-count]', card);
      if (cnt) cnt.textContent = `${done}/${sec.items.length}`;
    });
    const customCard = $('#customCard');
    if (customCard) {
      const cnt = $('[data-section-count="custom"]', customCard);
      if (cnt) cnt.textContent = `${stats.customChecked}/${stats.customTotal}`;
      $$('.custom-item', customCard).forEach((row) => {
        const id = row.dataset.customId;
        const done = !!state.customDone[id];
        row.classList.toggle('is-done', done);
        const btn = $('[data-custom-check]', row);
        if (btn) btn.setAttribute('aria-checked', String(done));
      });
    }
    updateChecklistNavBadge();
  }

  function updateChecklistNavBadge() {
    const badge = $('#checkBadge');
    if (!badge) return;
    const stats = checklistStats();
    const remaining = stats.total - stats.checked;
    if (remaining > 0 && remaining <= 9) {
      badge.hidden = false;
      badge.textContent = String(remaining);
      badge.title = `清单还剩 ${remaining} 项未勾选`;
    } else {
      badge.hidden = true;
    }
  }

  function renderCustomOnly() {
    const wrap = $('#customSectionWrap');
    if (!wrap) return;
    wrap.innerHTML = customSectionHTML();
    updateChecklistProgress();
  }

  function resetArmedUI() {
    const btn = $('#resetChecks');
    if (!btn) return;
    if (state.checksResetArmed) {
      btn.innerHTML = `${icon('refresh')} 再点一次确认重置`;
      btn.style.borderColor = 'rgba(255,148,128,.45)';
      btn.style.color = 'var(--coral)';
    } else {
      btn.innerHTML = `${icon('refresh')} 重置全部勾选`;
      btn.style.borderColor = '';
      btn.style.color = '';
    }
  }

  function handleResetChecks() {
    if (!state.checksResetArmed) {
      state.checksResetArmed = true;
      resetArmedUI();
      clearTimeout(state.checksResetTimer);
      state.checksResetTimer = setTimeout(() => {
        state.checksResetArmed = false;
        resetArmedUI();
      }, 3000);
      return;
    }
    state.checksResetArmed = false;
    clearTimeout(state.checksResetTimer);
    state.checks = {};
    state.customDone = {};
    store.set('checks', {});
    store.set('customDone', {});
    // reset inputs in place
    $$('#checklistSections input[data-check]').forEach((input) => { input.checked = false; });
    renderCustomOnly();
    resetArmedUI();
    showToast('已清空全部勾选（自定义条目保留）');
  }

  function bindChecklistEvents() {
    const page = $('#checklistPage');
    if (!page) return;
    page.addEventListener('change', (e) => {
      const input = e.target.closest('input[data-check]');
      if (!input) return;
      const key = input.dataset.check;
      if (input.checked) state.checks[key] = true;
      else delete state.checks[key];
      store.set('checks', state.checks);
      updateChecklistProgress();
    });
    page.addEventListener('click', (e) => {
      const customCheck = e.target.closest('[data-custom-check]');
      if (customCheck) {
        const id = customCheck.dataset.customCheck;
        if (state.customDone[id]) delete state.customDone[id];
        else state.customDone[id] = true;
        store.set('customDone', state.customDone);
        updateChecklistProgress();
        return;
      }
      const del = e.target.closest('[data-custom-del]');
      if (del) {
        const id = del.dataset.customDel;
        state.custom = state.custom.filter((it) => it.id !== id);
        delete state.customDone[id];
        store.set('custom', state.custom);
        store.set('customDone', state.customDone);
        renderCustomOnly();
        showToast('已删除自定义条目');
        return;
      }
      const reset = e.target.closest('#resetChecks');
      if (reset) { handleResetChecks(); return; }
    });
    page.addEventListener('submit', (e) => {
      const form = e.target.closest('#customForm');
      if (!form) return;
      e.preventDefault();
      const input = $('#customInput');
      if (!input) return;
      const text = input.value.trim();
      if (!text) { showToast('先写点什么，再添加'); input.focus(); return; }
      if (state.custom.length >= 40) { showToast('自定义条目最多 40 条'); return; }
      state.custom.push({ id: 'c' + Date.now().toString(36), text: text.slice(0, 80) });
      store.set('custom', state.custom);
      const scrollEl = page;
      const top = scrollEl ? scrollEl.scrollTop : 0;
      renderCustomOnly();
      if (scrollEl) scrollEl.scrollTop = top + 40;
      const newInput = $('#customInput');
      if (newInput) { newInput.focus(); newInput.value = ''; }
      showToast('已添加自定义条目');
    });
    updateChecklistProgress();
  }

  /* ======================================================================
     Tips scroll spy / events
     ====================================================================== */
  let tipsObserver = null;
  function bindTipsSpy() {
    const page = $('#tipsPage');
    if (!page) return;
    if (tipsObserver) { tipsObserver.disconnect(); tipsObserver = null; }
    const tocButtons = $$('.tips-toc [data-scroll-target]', page);
    tocButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.scrollTarget;
        scrollToSection(id, 'smooth');
        tocButtons.forEach((b) => b.classList.toggle('is-active', b === btn));
      });
    });
    if ('IntersectionObserver' in window) {
      const sections = $$('.tip-section', page);
      tipsObserver = new IntersectionObserver((entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            const id = entry.target.id;
            tocButtons.forEach((b) => b.classList.toggle('is-active', b.dataset.scrollTarget === id));
          }
        });
      }, { root: page, rootMargin: '-15% 0px -70% 0px', threshold: 0 });
      sections.forEach((sec) => tipsObserver.observe(sec));
    }
  }

  /* ======================================================================
     PWA + install
     ====================================================================== */
  function isStandalone() {
    return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  }

  function setupPWA() {
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js').catch((err) => console.warn('Service worker registration failed:', err));
      });
    }
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      state.deferredPrompt = e;
      const btn = $('#installBtn');
      if (btn) btn.title = '安装到主屏幕';
    });
    window.addEventListener('appinstalled', () => {
      state.deferredPrompt = null;
      showToast('已安装：可以从主屏幕直接打开');
    });
    if (isStandalone()) {
      const btn = $('#installBtn');
      if (btn) btn.style.display = 'none';
    }
  }

  async function handleInstall() {
    if (isStandalone()) { showToast('已作为应用运行，可离线使用'); return; }
    if (state.deferredPrompt) {
      try {
        state.deferredPrompt.prompt();
        const choice = await state.deferredPrompt.userChoice;
        if (choice && choice.outcome === 'accepted') showToast('正在安装到主屏幕…');
        else showToast('已取消安装，可随时在「行前 → 离线与安装」查看方法');
      } catch (err) { showToast('安装提示不可用，请使用浏览器菜单添加到主屏幕'); }
      state.deferredPrompt = null;
      return;
    }
    const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent || '');
    showToast(isIOS ? 'iPhone：Safari 底部分享 → 添加到主屏幕' : '请在浏览器菜单选择「安装应用 / 添加到主屏幕」');
    go('tips', { scrollTo: 'tips-offline' });
  }

  /* ======================================================================
     Events
     ====================================================================== */
  function bindGlobalEvents() {
    document.addEventListener('click', (e) => {
      const nav = e.target.closest('[data-nav]');
      if (nav) { go(nav.dataset.nav); return; }
      const gotoDay = e.target.closest('[data-goto-day]');
      if (gotoDay) { go('map', { day: gotoDay.dataset.gotoDay }); return; }
      const openPlace = e.target.closest('[data-open-place]');
      if (openPlace) {
        const day = openPlace.dataset.day || null;
        state.pendingSelect = { day: day, place: openPlace.dataset.openPlace };
        if (day) go('map', { day: day });
        else go('map');
        return;
      }
      const openTips = e.target.closest('[data-open-tips]');
      if (openTips) {
        const id = openTips.dataset.openTips === 'critical' ? 'tips-critical' : openTips.dataset.openTips;
        go('tips', { scrollTo: id });
        return;
      }
      const openItin = e.target.closest('[data-open-itinerary]');
      if (openItin) { go('itinerary', { scrollToDay: openItin.dataset.openItinerary }); return; }
      const scrollDay = e.target.closest('[data-scroll-day]');
      if (scrollDay) { scrollToSection('it-' + scrollDay.dataset.scrollDay, 'smooth'); return; }
      const scrollTarget = e.target.closest('[data-scroll-target]');
      if (scrollTarget && scrollTarget.closest('.tips-toc')) { return; /* handled by bindTipsSpy */ }
      if (scrollTarget) { scrollToSection(scrollTarget.dataset.scrollTarget, 'smooth'); return; }
      if (e.target.closest('#installBtn') || e.target.closest('[data-install]')) { handleInstall(); return; }
      const copyBtn = e.target.closest('[data-copy]');
      if (copyBtn) { copyText(copyBtn.dataset.copy, copyBtn.dataset.copyLabel || ''); return; }
    });

    const sideTabs = $('#dayTabsSidebar');
    if (sideTabs) sideTabs.addEventListener('click', (e) => { const btn = e.target.closest('[data-day]'); if (btn) go('map', { day: btn.dataset.day }); });
    const mapTabs = $('#dayTabsMobile');
    if (mapTabs) mapTabs.addEventListener('click', (e) => { const btn = e.target.closest('[data-day]'); if (btn) go('map', { day: btn.dataset.day }); });

    bindStopContainer($('#sidebarPanel'));
    bindStopContainer($('#mobileSheetScroll'));
    bindPlaceCard();
    bindChecklistEvents();

    const zoomIn = $('#mapZoomIn');
    const zoomOut = $('#mapZoomOut');
    const fit = $('#mapFit');
    const fullscreen = $('#mapFullscreen');
    if (zoomIn) zoomIn.addEventListener('click', () => { if (state.map) state.map.zoomIn(); });
    if (zoomOut) zoomOut.addEventListener('click', () => { if (state.map) state.map.zoomOut(); });
    if (fit) fit.addEventListener('click', () => { if (state.map) { closePlaceCard({ silent: true }); fitToDay(true); } });
    if (fullscreen) {
      if (!document.fullscreenEnabled) fullscreen.hidden = true;
      fullscreen.addEventListener('click', async () => {
        const stage = $('#mapStage');
        if (!stage || !document.fullscreenEnabled) return;
        try {
          if (document.fullscreenElement) await document.exitFullscreen();
          else await stage.requestFullscreen();
        } catch (err) { showToast('当前浏览器不支持全屏，请横屏或放大窗口'); }
      });
      document.addEventListener('fullscreenchange', () => {
        const isFs = !!document.fullscreenElement;
        fullscreen.innerHTML = `<svg class="icon" aria-hidden="true"><use href="#i-${isFs ? 'fullscreen-exit' : 'fullscreen'}"></use></svg>`;
        fullscreen.setAttribute('aria-label', isFs ? '退出全屏' : '全屏地图');
        fullscreen.title = isFs ? '退出全屏' : '全屏';
        if (state.map) setTimeout(() => state.map.invalidateSize({ animate: false }), 120);
      });
    }

    const grip = $('#sheetGrip');
    const sheet = $('#mobileSheet');
    if (grip && sheet) {
      grip.addEventListener('click', () => {
        const expanded = sheet.classList.toggle('is-expanded');
        grip.setAttribute('aria-expanded', String(expanded));
        if (state.map) setTimeout(() => state.map.invalidateSize({ animate: false }), 320);
      });
    }

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (state.selectedPlaceId) { closePlaceCard(); return; }
        if (state.view === 'map' && sheet && sheet.classList.contains('is-expanded')) {
          sheet.classList.remove('is-expanded');
          if (grip) grip.setAttribute('aria-expanded', 'false');
        }
      }
    });

    window.addEventListener('hashchange', () => applyRoute());
    window.addEventListener('online', () => { updateNetworkUI(true); if (!state.live.loaded || state.live.failed) loadLiveData(); else updateWeatherUI(); });
    window.addEventListener('offline', () => { updateNetworkUI(true); });

    let lastMobile = window.matchMedia('(max-width: 900px)').matches;
    const mq = window.matchMedia('(max-width: 900px)');
    const onMqChange = () => {
      const mobile = mq.matches;
      if (mobile !== lastMobile) {
        lastMobile = mobile;
        if (state.selectedPlaceId) closePlaceCard({ silent: true });
        if (state.map && state.view === 'map') {
          state.map.invalidateSize({ animate: false });
          setTimeout(() => { if (state.map && state.view === 'map' && !state.selectedPlaceId) fitToDay(false); }, 80);
        }
      }
    };
    if (mq.addEventListener) mq.addEventListener('change', onMqChange);
    else if (mq.addListener) mq.addListener(onMqChange);

    window.addEventListener('resize', () => {
      clearTimeout(bindGlobalEvents._resize);
      bindGlobalEvents._resize = setTimeout(() => {
        if (state.map && state.view === 'map') state.map.invalidateSize({ animate: false });
      }, 180);
    });

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        renderShell();
        if (state.view === 'map') updateWeatherUI();
      }
    });
  }

  /* ======================================================================
     Init
     ====================================================================== */
  function init() {
    renderShell();
    updateNetworkUI(false);
    renderDayTabs();
    renderSidebar();
    renderMobileSheet();
    buildItinerary();
    buildTips();
    buildChecklist();
    bindTipsSpy();
    initMap();
    bindGlobalEvents();
    setupPWA();

    // If hash is absent or has no day, make it canonical without adding history.
    const route = parseHash();
    if (!location.hash) {
      try { history.replaceState(null, '', '#map/' + state.activeDay); } catch (err) { /* file:// edge */ }
    } else if (route.view === 'map' && !route.day) {
      state.activeDay = state.activeDay || defaultDayId();
    }
    applyRoute();
    loadLiveData();
    updateChecklistNavBadge();
    updateWeatherUI();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
