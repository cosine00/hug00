(function() {
  'use strict';

  if (!window.KoobaiRun) window.KoobaiRun = {};

  window.KoobaiTrack = {
    FALLBACK_POINTS: [[3, 7], [7, 7], [8.5, 6.4], [9.5, 5], [8.5, 3.6], [7, 3], [3, 3], [1.5, 3.6], [0.5, 5], [1.5, 6.4], [3, 7]],
    decode: function(str) {
      let index = 0, lat = 0, lng = 0, coordinates = [], shift = 0, result = 0, byte = null;
      while (index < str.length) {
        byte = null; shift = 0; result = 0;
        do { byte = str.charCodeAt(index++) - 63; result |= (byte & 0x1f) << shift; shift += 5; } while (byte >= 0x20);
        lat += ((result & 1) ? ~(result >> 1) : (result >> 1));
        shift = result = 0;
        do { byte = str.charCodeAt(index++) - 63; result |= (byte & 0x1f) << shift; shift += 5; } while (byte >= 0x20);
        lng += ((result & 1) ? ~(result >> 1) : (result >> 1));
        coordinates.push([lng / 1e5, lat / 1e5]);
      }
      return coordinates;
    },
    generate: function(polyline, size = 38, runObj = null) {
      if (!polyline || polyline === '') return null; 
      
      let points;
      if (runObj && runObj._decodedCoords) points = runObj._decodedCoords;
      else {
        points = this.decode(polyline);
        if (points.length < 2) return null; 
        if (runObj) runObj._decodedCoords = points; 
      }
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      points.forEach(pt => {
        if (pt[0] < minX) minX = pt[0]; if (pt[0] > maxX) maxX = pt[0];
        if (pt[1] < minY) minY = pt[1]; if (pt[1] > maxY) maxY = pt[1];
      });
      const scale = Math.min((size * 0.95) / (maxX - minX || 1), (size * 0.95) / (maxY - minY || 1));
      const offX = (size - (maxX - minX) * scale) / 2;
      const offY = (size - (maxY - minY) * scale) / 2;
      let pathD = '';
      points.forEach((pt, index) => {
        const x = (pt[0] - minX) * scale + offX;
        const y = (maxY - minY - (pt[1] - minY)) * scale + offY;
        pathD += (index === 0 ? `M ${x.toFixed(2)} ${y.toFixed(2)}` : ` L ${x.toFixed(2)} ${y.toFixed(2)}`);
      });
      return `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" xmlns="http://www.w3.org/2000/svg"><path d="${pathD}" stroke="currentColor" stroke-width="1.2" fill="none" stroke-linecap="round" stroke-linejoin="round" class="path-track" /></svg>`;
    }
  };

  window.KoobaiRun.SPORT_COLORS = {
    'Run': '#F58200', 'TrailRun': '#F58200', 'Treadmill': '#F58200', 'VirtualRun': '#F58200',
    'Ride': '#32D74B', 'EBikeRide': '#32D74B', 'VirtualRide': '#32D74B', 
    'Walk': '#DF40C4', 'Hike': '#DF40C4', 'Swim': '#0BAEE6', 'WaterSport': '#0BAEE6', 
    'StairStepper': '#007AFF', 'Stair': '#007AFF' ,
    'RopeSkipping': '#6e41d6', 'Workout': '#b2d75c'
  };

  const RIDE_TYPES = new Set(['Ride', 'VirtualRide', 'EBikeRide']);
  const RUN_TYPES = new Set(['Run', 'TrailRun', 'Treadmill', 'VirtualRun']);
  const WALK_TYPES = new Set(['Walk', 'Hike']);
  const STAIR_TYPES = new Set(['StairStepper', 'Stair']);
  const INDOOR_TYPES = new Set(['RopeSkipping', 'Workout']);

  const colorFromType = (type) => window.KoobaiRun.SPORT_COLORS[type] || '#14C759';

  window.KoobaiRun.getSmartName = (name, type, polyline) => {
    const isDefaultPattern = /^(Morning|Afternoon|Evening|Night|Lunch|Run|Ride|Walk|Swim|Hike|晨间|下午|晚间|夜间)/i.test(name);
    if (!isDefaultPattern && name && name.length > 0) return name;
    const typeMap = { 'Run': '跑起来', 'Ride': '骑起来', 'Walk': '走起来', 'Swim': '游起来', 'Stair': '登月爬楼' };
    return typeMap[type] || '运动';
  };

  const getActivityIcon = (type) => {
    if (STAIR_TYPES.has(type)) {
      return `<svg class="custom-sport-icon" viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg" fill="currentColor"><path d="M372.849778 0a92.16 92.16 0 1 0 0 184.32 92.16 92.16 0 0 0 0-184.32z m-92.16 182.385778c-6.144 0-14.563556 1.934222-16.668445 1.934222l-153.6 34.531556a33.393778 33.393778 0 0 0-26.168889 23.096888L27.192889 373.134222c-8.192 18.375111-0.398222 39.992889 20.48 49.265778 20.878222 9.272889 44.373333-6.144 50.574222-20.48l47.331556-111.388444 67.185777-15.928889-53.077333 210.488889c-12.344889 53.304889 18.375111 82.432 40.96 84.536888l151.665778 26.168889 20.48 158.151111c4.096 24.519111 22.755556 40.96 47.331555 40.96h5.802667c26.624-4.096 43.008-27.136 40.96-53.816888L440.661333 552.96C438.613333 532.48 422.115556 516.096 401.635556 512l-83.854223-16.668444 34.588445-157.411556 51.2 75.491556a38.684444 38.684444 0 0 0 32.654222 18.602666c4.039111 0 8.078222 0.170667 12.117333-1.934222l133.12-44.145778c20.48-10.24 31.118222-30.72 25.031111-51.2a37.717333 37.717333 0 0 0-47.388444-24.348444l-106.268444 35.84S379.221333 237.283556 368.981333 218.851556c-10.24-18.375111-24.519111-22.129778-40.96-26.168889 0 0-37.091556-10.24-47.331555-10.24z m512 309.134222v102.4h-143.36v102.4h-143.36v102.4h-143.36v102.4h-143.36V1024h40.96v-81.92h143.36v-102.4h143.36v-102.4h143.36v-102.4h143.36v-102.4h143.36v-40.96h-184.32zM155.875556 592.611556l-18.545778 58.936888-123.505778 124.757334a47.786667 47.786667 0 0 0 0 67.185778c10.24 8.192 20.309333 14.791111 32.597333 14.791111 12.344889 0 24.462222-4.551111 32.654223-14.791111l131.868444-133.12a48.184889 48.184889 0 0 0 12.117333-22.357334l17.92-69.745778-46.08-8.362666a81.92 81.92 0 0 1-39.025777-17.237334z"/></svg>`;
    }
    // 👈 新增：跳绳图标
    if (type === 'RopeSkipping') {
      return `<svg t="1784983923241" class="icon" viewBox="0 0 1024 1024" version="1.1" xmlns="http://www.w3.org/2000/svg" p-id="8554" width="200" height="200"><path d="M512 305.6m-76.8 0a76.8 76.8 0 1 0 153.6 0 76.8 76.8 0 1 0-153.6 0Z" p-id="8555" fill="#a686ba"></path><path d="M772.8 478.4c-1.6-4.8-4.8-11.2-9.6-14.4v-155.2c0-137.6-112-251.2-251.2-251.2-137.6 0-248 112-248 251.2v145.6l-6.4 6.4c-11.2 12.8-9.6 30.4 1.6 41.6l62.4 52.8c16 14.4 41.6 14.4 60.8-1.6l35.2-36.8v268.8L307.2 880c-14.4 16-14.4 36.8 0 56 14.4 16 40 16 57.6 1.6l108.8-97.6c19.2-20.8 27.2-48 27.2-73.6V704c0-4.8 3.2-6.4 9.6-6.4 6.4 0 9.6 1.6 9.6 9.6l4.8 70.4c0 11.2-1.6 24-9.6 35.2l-73.6 92.8c-6.4 6.4-11.2 19.2-9.6 27.2 0 9.6 6.4 19.2 14.4 25.6 6.4 4.8 16 9.6 24 9.6 11.2 0 20.8-4.8 27.2-11.2l92.8-99.2c19.2-20.8 14.4-51.2 14.4-78.4l-4.8-256 48 44.8c14.4 11.2 35.2 11.2 51.2 0l65.6-56 4.8-4.8c6.4-11.2 6.4-20.8 3.2-28.8zM752 459.2c-1.6 0-1.6 0-3.2-1.6-11.2-4.8-20.8-3.2-27.2 4.8l-35.2 32c-6.4 6.4-16 4.8-22.4-1.6L608 427.2c-11.2-14.4-30.4-20.8-51.2-20.8h-96c-19.2 0-35.2 6.4-48 20.8l-54.4 62.4c-4.8 6.4-12.8 6.4-19.2 1.6l-38.4-30.4c-6.4-4.8-14.4-6.4-20.8-6.4v-142.4c0-129.6 107.2-236.8 238.4-236.8S752 196.8 752 328v131.2z" p-id="8556" fill="#a686ba"></path></svg>`;
    }
    // 👈 新增：workout闪电图标
    if (type === 'Workout' || type === 'HIIT') {
      return `<svg class="custom-sport-icon" viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg">
        <path d="M823.57333333 352.98133333c-14.176 0-17.71733333 8.864-17.71733333 17.71733334v124.04266666c0 19.488 0 35.44533333-35.44533333 35.44533334-51.392 0-70.88 21.26933333-70.88 53.16266666 0 14.176 10.63466667 53.16266667 70.88 53.16266667 67.33866667 0 70.88-46.06933333 70.88-70.88v-124.05333333c0-12.40533333 1.77066667-17.71733333 8.864-17.71733334 33.664 0 45.96266667 17.71733333 81.408 17.71733334 0 0 17.824-0.10666667 16.05333333-16.05333334v-37.10933333c0-14.176-7.09333333-17.71733333-17.71733333-17.71733333-63.79733333 0-46.08-17.71733333-106.32533334-17.71733334z" fill="currentColor"></path>
        <path d="M376.61866667 148.20266667m-80.544 0a80.544 80.544 0 1 0 161.088 0 80.544 80.544 0 1 0-161.088 0Z" fill="currentColor"></path>
        <path d="M372.02133333 583.06133333l81.44-4.736c16.97066667-0.98133333 29.92-15.54133333 28.928-32.50133333l-15.12533333-260.20266667c-0.98133333-16.96-15.54133333-29.92-32.50133333-28.928l-81.44 4.736c-16.97066667 0.98133333-29.92 15.54133333-28.928 32.50133334L339.52 554.13333333c0.98133333 16.96 15.53066667 29.90933333 32.50133333 28.928z" fill="currentColor"></path>
        <path d="M272.608 497.76c-2.624 0-5.29066667-0.29866667-7.95733333-0.928l-158.95466667-37.408c-18.67733333-4.384-30.26133333-23.09333333-25.86666667-41.74933333 4.36266667-18.67733333 22.99733333-30.304 41.74933334-25.86666667l132.69333333 31.21066667 73.024-140.34133334c8.88533333-17.024 29.824-23.56266667 46.85866667-14.79466666 17.00266667 8.864 23.62666667 29.824 14.79466666 46.85866666l-85.52533333 164.30933334c-6.08 11.68-18.09066667 18.70933333-30.816 18.70933333z" fill="currentColor"></path>
        <path d="M589.92 418.18666667c-5.92 0-11.85066667-1.51466667-17.184-4.544l-148.98133333-84.87466667c-16.66133333-9.49333333-22.47466667-30.70933333-12.96-47.38133333 9.49333333-16.69333333 30.73066667-22.47466667 47.38133333-12.96L587.73333333 342.21866667 698.56 262.4c15.56266667-11.14666667 37.26933333-7.66933333 48.48 7.91466667 11.18933333 15.56266667 7.66933333 37.26933333-7.91466667 48.48L610.22933333 411.62666667a34.6368 34.6368 0 0 1-20.30933333 6.56z" fill="currentColor"></path>
        <path d="M367.264 956.576c-14.112 0-27.38133333-8.66133333-32.58666667-22.67733333l-72.13866666-195.072c-2.912-7.936-2.86933333-16.66133333 0.18133333-24.55466667l65.01333333-168.34133333c6.944-17.888 27.136-26.688 44.93866667-19.88266667 17.888 6.92266667 26.79466667 27.05066667 19.88266667 44.93866667l-60.29866667 156.05333333 67.59466667 182.74133333c6.64533333 17.97333333-2.528 37.97333333-20.53333334 44.64a34.62186667 34.62186667 0 0 1-12.05333333 2.15466667z" fill="currentColor"></path>
        <path d="M573.03466667 902.22933333c-10.76266667 0-21.39733333-5.00266667-28.18133334-14.4L429.06666667 727.52a34.6752 34.6752 0 0 1-6.48533334-17.90933333L411.008 543.04c-1.33333333-19.136 13.12-35.73333333 32.24533333-37.04533333 18.99733333-1.51466667 35.712 13.09866667 37.04533334 32.24533333l10.90133333 156.65066667 109.97333333 152.27733333c11.24266667 15.53066667 7.73333333 37.248-7.82933333 48.48-6.13333333 4.45866667-13.25866667 6.58133333-20.30933333 6.58133333z" fill="currentColor"></path>
      </svg>`;
    }
    return `<svg class="custom-sport-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 8v4l3 3"/></svg>`;
  };

  class UIEngine {
    constructor(allRuns) {
      this.allRuns = allRuns || [];
      const firstYearBtn = document.querySelector('#year-nav .button');
      this.currentYear = firstYearBtn ? firstYearBtn.getAttribute('data-year') : "2026";
      this.listMonth = 'All';
      this.activityFilter = 'All';
      this.runPageSize = 12;
      this.listToken = 0; this.yearToken = 0;
      this.visibleRunCount = this.runPageSize;
      this.setSmartMonth(); 
      this.replaceIconsWithTracks();
    }
    
    replaceIconsWithTracks() {
      const normalizeId = (id) => String(Number(String(id).replace(/,/g, '')));
      const runMap = new Map();
      this.allRuns.forEach(r => runMap.set(normalizeId(r.run_id), r));
      document.querySelectorAll('.runCard').forEach(card => {
        const runId = card.getAttribute('data-run-id');
        const runData = runMap.get(normalizeId(runId));
        if (runData) {
          const iconRing = card.querySelector('.iconRing');
          if (iconRing) {
            const trackSvg = window.KoobaiTrack.generate(runData.summary_polyline, 38, runData);
            iconRing.innerHTML = trackSvg || getActivityIcon(runData.type); 
          }
        }
      });
    }

    setSmartMonth() {
      if (this.currentYear === 'All') {
        this.calMonthIndex = new Date().getMonth();
        return;
      }
      const runsInYear = this.allRuns.filter(r => r.start_date_local?.startsWith(this.currentYear));
      this.calMonthIndex = runsInYear.length > 0 ? Math.max(...runsInYear.map(r => parseInt(r.start_date_local.substring(5, 7), 10) - 1)) : new Date().getMonth();
    }

    async setYear(year) {
      const token = ++this.yearToken;
      const nav = document.getElementById('year-nav');
      nav.setAttribute('aria-busy', 'true');
      try { await window.KoobaiRun.ensureTracks(year); }
      catch (_) {
        if (token === this.yearToken) {
          nav.removeAttribute('aria-busy');
          this.listNotice('该年份轨迹暂时无法加载，当前记录仍保留，请重新选择年份重试。');
        }
        return false;
      }
      if (token !== this.yearToken) return false;
      nav.removeAttribute('aria-busy');
      this.currentYear = year;
      document.querySelectorAll('#year-nav .button').forEach(btn => {
        const selected = btn.getAttribute('data-year') === year;
        btn.classList.toggle('selected', selected);
        btn.setAttribute('aria-pressed', String(selected));
      });
      this.setSmartMonth();
      this.renderAll();
      await this.listJob;
      document.dispatchEvent(new CustomEvent('exercise:year', { detail: { year: year } }));
      return true;
    }

    setCalMonth(dir) {
      this.calMonthIndex = Math.max(0, Math.min(11, this.calMonthIndex + dir));
      this.renderCalendar(this.computeEngineData());
    }

    setListMonth(monthStr) {
      this.listMonth = monthStr;
      this.visibleRunCount = this.runPageSize;
      this.renderMonthFilterUI();
      this.renderRunList();
      requestAnimationFrame(() => this.centerActiveMonthPill());
    }

    centerActiveMonthPill() {
      const bar = document.getElementById('month-filter-bar');
      const active = bar?.querySelector('.activePill');
      if (!bar || !active) return;
      const barRect = bar.getBoundingClientRect();
      const activeRect = active.getBoundingClientRect();
      const activeCenter = activeRect.left - barRect.left + bar.scrollLeft + activeRect.width / 2;
      bar.scrollTo({
        left: Math.max(0, activeCenter - bar.clientWidth / 2),
        behavior: 'smooth'
      });
    }

    listNotice(text) {
      let status = document.getElementById('exercise-list-status');
      if (!status) {
        status = document.createElement('p'); status.id = 'exercise-list-status';
        status.setAttribute('role', 'status');
        document.getElementById('run-list').after(status);
      }
      status.textContent = text;
    }

    renderRunList() {
      const token = ++this.listToken;
      const list = document.getElementById('run-list');
      const matching = this.allRuns.filter(run =>
        (this.currentYear === 'All' || run.start_date_local.startsWith(this.currentYear)) &&
        (this.listMonth === 'All' || run.start_date_local.slice(5, 7) === this.listMonth) &&
        this.matchesActivityFilter(run.type));
      const wanted = matching.slice(0, this.visibleRunCount);
      const button = document.querySelector('#exercise-load-more-wrap button');
      if (button) button.disabled = true;
      list.setAttribute('aria-busy', 'true');
      this.listJob = Promise.all(wanted.map(run => window.KoobaiRun.cardHTML(run)))
        .then(htmls => {
          if (token !== this.listToken) return;
          const existing = new Map(Array.from(list.children).map(card => [String(Number(card.dataset.runId)), card]));
          const nodes = wanted.map((run, i) => {
            const id = String(Number(run.run_id));
            let card = existing.get(id);
            if (!card) {
              const template = document.createElement('template'); template.innerHTML = htmls[i];
              card = template.content.firstElementChild;
            }
            existing.delete(id); card.style.display = 'flex';
            card.setAttribute('role', 'button'); card.tabIndex = 0;
            card.setAttribute('aria-label', run.name + ' ' + run.start_date_local.slice(0, 10));
            return card;
          });
          existing.forEach(card => card.remove());
          nodes.forEach((card, i) => { if (list.children[i] !== card) list.insertBefore(card, list.children[i] || null); });
          this.replaceIconsWithTracks();
          list.querySelectorAll('.card-achievement-pill,.ttAchieveRow').forEach(el => el.remove());
          this.addPillsToCards(this.computeEngineData());
          this.listError = false; this.listNotice(wanted.length ? '' : '没有符合条件的运动记录');
          document.getElementById('exercise-load-more-wrap').hidden = matching.length <= this.visibleRunCount;
          if (button) button.textContent = '加载更多';
        })
        .catch(() => {
          if (token !== this.listToken) return;
          this.listError = true; this.listNotice('记录暂时未能加载，已显示的记录仍保留。');
          document.getElementById('exercise-load-more-wrap').hidden = false;
          if (button) button.textContent = '重试加载';
        })
        .finally(() => {
          if (token !== this.listToken) return;
          list.removeAttribute('aria-busy'); if (button) button.disabled = false;
        });
      return this.listJob;
    }

    matchesActivityFilter(type, filter = this.activityFilter) {
      if (filter === 'run') return RUN_TYPES.has(type);
      if (filter === 'walk') return WALK_TYPES.has(type);
      if (filter === 'ride') return RIDE_TYPES.has(type);
      if (filter === 'indoor') return STAIR_TYPES.has(type) || INDOOR_TYPES.has(type);
      return true;
    }

    toggleActivityFilter(filter) {
      this.activityFilter = this.activityFilter === filter ? 'All' : filter;
      this.visibleRunCount = this.runPageSize;
      this.renderCalendar(this.computeEngineData());
      this.renderRunList();
    }

    startMonthStatsScroll(container) {
      const track = container?.querySelector('.monthStatsTrack');
      if (!track) return;
      const distance = Math.max(0, track.scrollWidth - container.clientWidth);
      if (distance < 2) return;
      this.stopMonthStatsScroll(container);
      const duration = Math.max(2200, Math.min(7000, distance * 24));
      container._statsAnimation = track.animate(
        [{ transform: 'translateX(0)' }, { transform: `translateX(-${distance}px)` }],
        { duration, delay: 250, easing: 'linear', fill: 'forwards' }
      );
    }

    stopMonthStatsScroll(container) {
      if (container?._statsAnimation) {
        container._statsAnimation.cancel();
        container._statsAnimation = null;
      }
    }

    loadMoreRuns() {
      if (!this.listError) this.visibleRunCount += this.runPageSize;
      this.renderRunList();
    }

    selectHeatDate(date) {
      const month = date.slice(5, 7);
      this.calMonthIndex = Number(month) - 1;
      this.renderCalendar(this.computeEngineData());
      this.setListMonth(month);
    }

    highlightRunInUI(runId) {
      const normalizeId = (id) => {
        if (!id || id === 'undefined' || id === 'null') return null;
        return String(Number(String(id).replace(/,/g, '')));
      };
      const targetId = normalizeId(runId);
      
      let activeBg = 'rgba(50, 215, 75, 0.08)', activeBorder = 'rgba(50, 215, 75, 0.3)', activeColor = '#32D74B'; 
      if (targetId) {
        const targetRun = this.allRuns.find(r => normalizeId(r.run_id) === targetId);
        if (targetRun) {
          activeColor = colorFromType(targetRun.type);
          let r = 50, g = 215, b = 75;
          if (activeColor.startsWith('#') && activeColor.length === 7) {
            r = parseInt(activeColor.slice(1, 3), 16); g = parseInt(activeColor.slice(3, 5), 16); b = parseInt(activeColor.slice(5, 7), 16);
          }
          activeBg = `rgba(${r}, ${g}, ${b}, 0.08)`; activeBorder = `rgba(${r}, ${g}, ${b}, 0.3)`; 
        }
      }
      
      document.querySelectorAll('.runCard').forEach(card => {
        const cardId = normalizeId(card.getAttribute('data-run-id'));
        if (targetId && cardId === targetId) { 
          card.style.background = activeBg; card.style.borderColor = activeBorder; 
          card.classList.add('is-active');
          card.style.setProperty('--active-icon-color', activeColor);
        } else { 
          card.style.background = ''; card.style.borderColor = ''; 
          card.classList.remove('is-active');
          card.style.removeProperty('--active-icon-color');
        }
      });
      
      document.querySelectorAll('.dayCell.hasRun').forEach(cell => {
        const cellId = normalizeId(cell.getAttribute('data-run-id'));
        if (targetId && cellId === targetId) { 
          cell.style.borderColor = activeBorder; cell.style.background = activeBg; 
          cell.classList.add('is-active');
          cell.style.setProperty('--active-icon-color', activeColor);
        } else { 
          cell.style.borderColor = 'transparent'; cell.style.background = ''; 
          cell.classList.remove('is-active');
          cell.style.removeProperty('--active-icon-color');
        }
      });
    }

    computeEngineData() {
      const parseDurationToHours = (timeStr) => {
        if (!timeStr) return 0;
        const parts = timeStr.toString().split(':').map(Number);
        if (parts.length === 3) return parts[0] + parts[1] / 60 + parts[2] / 3600;
        if (parts.length === 2) return parts[0] / 60 + parts[1] / 3600;
        return 0;
      };

      const isAll = this.currentYear === 'All';
      const displayYear = isAll ? '历史汇总' : Number(this.currentYear);
      const statsTitle = isAll ? '人生总里程' : '年度总里程';

      const filteredRuns = isAll ? this.allRuns : this.allRuns.filter(r => r.start_date_local?.startsWith(this.currentYear));
      const monthMap = new Map(), yearRunsByDate = new Map(), datesSet = new Set();
      
      let totalDist = 0, rideDist = 0, runDist = 0, walkDist = 0, stairDuration = 0;
      const cityDataMap = new Map(); 
      
      let calRideYMax = 0, calRideYId = null, calRidePaceMax = 0, calRidePaceId = null;
      let calRwYMax = 0, calRwYId = null, calRwYPaceMin = Infinity, calRwYPaceId = null;
      let calStairYMax = 0, calStairYId = null;
      const monthRideMax = new Map(), monthRidePaceMax = new Map();
      const monthRwMax = new Map(), monthRwPaceMin = new Map();
      const monthStairMax = new Map();

      // 全量时间线或单年周数据支持
      const yearStart = isAll && filteredRuns.length ? parseInt(filteredRuns[filteredRuns.length - 1].start_date_local.slice(0, 4)) : (typeof displayYear === 'number' ? displayYear : new Date().getFullYear());
      const yearEnd = isAll ? new Date().getFullYear() : yearStart;
      const firstDayUTC = Date.UTC(yearStart, 0, 1), lastDayUTC = Date.UTC(yearEnd, 11, 31);
      const totalWeeks = Math.max(1, Math.ceil((lastDayUTC - firstDayUTC) / 86400000 / 7));
      const weekData = new Array(totalWeeks).fill(0);

      filteredRuns.forEach(r => {
        const dateStr = r.start_date_local.slice(0, 10);
        const month = Number(dateStr.slice(5, 7)) - 1;
        const utcTimestamp = new Date(`${dateStr}T00:00:00Z`).getTime();
        const distNum = (r.distance || 0) / 1000;
        const durHours = parseDurationToHours(r.moving_time);
        r.hour = new Date(r.start_date_local).getHours();

        if (!monthMap.has(month)) monthMap.set(month, { runs: [], runsByDate: new Map() });
        monthMap.get(month).runs.push(r);
        if (!monthMap.get(month).runsByDate.has(dateStr)) monthMap.get(month).runsByDate.set(dateStr, []);
        monthMap.get(month).runsByDate.get(dateStr).push(r);
        if (!yearRunsByDate.has(dateStr)) yearRunsByDate.set(dateStr, []);
        yearRunsByDate.get(dateStr).push(r);

        totalDist += distNum; datesSet.add(utcTimestamp);
        const weekIdx = Math.max(0, Math.min(totalWeeks - 1, Math.floor((utcTimestamp - firstDayUTC) / 86400000 / 7)));
        weekData[weekIdx] += distNum;

        const runIdStr = String(r.run_id);

        if (RIDE_TYPES.has(r.type)) {
          rideDist += distNum;
          if (distNum > calRideYMax) { calRideYMax = distNum; calRideYId = runIdStr; }
          const mMax = monthRideMax.get(month) || { dist: 0, id: null };
          if (distNum > mMax.dist) monthRideMax.set(month, { dist: distNum, id: runIdStr });
          
          if (distNum > 5 && r.average_speed > 0) {
            if (r.average_speed > calRidePaceMax) { calRidePaceMax = r.average_speed; calRidePaceId = runIdStr; }
            const mPaceMax = monthRidePaceMax.get(month) || { speed: 0, id: null };
            if (r.average_speed > mPaceMax.speed) monthRidePaceMax.set(month, { speed: r.average_speed, id: runIdStr });
          }
        } 
        else if (RUN_TYPES.has(r.type) || WALK_TYPES.has(r.type)) {
          if (RUN_TYPES.has(r.type)) runDist += distNum; else walkDist += distNum;
          
          if (distNum > calRwYMax) { calRwYMax = distNum; calRwYId = runIdStr; }
          const mMax = monthRwMax.get(month) || { dist: 0, id: null };
          if (distNum > mMax.dist) monthRwMax.set(month, { dist: distNum, id: runIdStr });

          if (distNum > 1 && r.average_speed > 0) {
            const currentPace = 1000 / r.average_speed; 
            if (currentPace < calRwYPaceMin) { calRwYPaceMin = currentPace; calRwYPaceId = runIdStr; }
            const mPaceMin = monthRwPaceMin.get(month) || { pace: Infinity, id: null };
            if (currentPace < mPaceMin.pace) monthRwPaceMin.set(month, { pace: currentPace, id: runIdStr });
          }
        } 
        else if (STAIR_TYPES.has(r.type) || INDOOR_TYPES.has(r.type)) {
          stairDuration += durHours;
          if (durHours > calStairYMax) { calStairYMax = durHours; calStairYId = runIdStr; }
          const mMax = monthStairMax.get(month) || { dur: 0, id: null };
          if (durHours > mMax.dur) monthStairMax.set(month, { dur: durHours, id: runIdStr });
        }

        const formatCity = (rawValue) => {
          // 没有定位信息时不再默认归入“深圳市”，避免足迹里程被虚增
          if (rawValue == null) return null;

          const rawStr = String(rawValue).trim();
          if (!rawStr || /^(null|undefined)$/i.test(rawStr)) return null;

          const cnProvinces = ['北京', '天津', '河北', '山西', '内蒙', '辽宁', '吉林', '黑龙江', '上海', '江苏', '浙江', '安徽', '福建', '江西', '山东', '河南', '湖北', '湖南', '广东', '广西', '海南', '重庆', '四川', '贵州', '云南', '西藏', '陕西', '甘肃', '青海', '宁夏', '新疆'];
          const directCities = new Set(['北京市', '上海市', '天津市', '重庆市', '北京', '上海', '天津', '重庆']);

          const normalizeDirectCity = (name) => {
            if (!name) return '';
            if (directCities.has(name)) return name.endsWith('市') ? name : `${name}市`;
            return name;
          };

          const normalizeSpecialRegion = (text) => {
            if (/香港|Hong\s*Kong|HK/i.test(text)) return { name: '香港特别行政区', isForeign: false };
            if (/澳门|Macao|Macau|嘉模堂区/i.test(text)) return { name: '澳门特别行政区', isForeign: false };
            if (/台湾|Taiwan/i.test(text)) return { name: '台湾省', isForeign: false };
            return null;
          };

          // ------------------------------------------------------------------
          // 1. 兼容 Keep 新数据：location_country 是“Python 字典字符串”
          //    例如：{'country': '中国', 'province': '甘肃省',
          //           'city': '酒泉市', 'district': '敦煌市', ...}
          // ------------------------------------------------------------------
          if (rawStr.startsWith('{')) {
            const getField = (key) => {
              const reg = new RegExp(`['\"]${key}['\"]\\s*:\\s*(?:['\"]([^'\"]*)['\"]|([^,}]+))`);
              const match = rawStr.match(reg);
              if (!match) return '';
              const value = String(match[1] ?? match[2] ?? '').trim();
              return /^(None|null|undefined)$/i.test(value) ? '' : value;
            };

            const country = getField('country');
            const province = getField('province');
            const city = getField('city');
            const district = getField('district');
            const locationText = [country, province, city, district].filter(Boolean).join(' ');

            const special = normalizeSpecialRegion(locationText);
            if (special) return special;

            const isDomestic = /中国|China|PRC/i.test(country) || cnProvinces.some(prov => province.includes(prov));

            // Keep 已经给出了明确的 city 字段，优先直接使用，
            // 这样酒泉、张掖、嘉峪关、西宁、兰州、海西等都能正确统计。
            if (city) {
              return { name: normalizeDirectCity(city), isForeign: !isDomestic };
            }

            // 少数记录可能缺 city，国内退到 district；国外退到 province/country
            if (isDomestic && district) return { name: district, isForeign: false };
            if (province) return { name: province, isForeign: !isDomestic };
            if (country) return { name: country, isForeign: !isDomestic };
            return null;
          }

          // ------------------------------------------------------------------
          // 2. 兼容原来的 Strava / 旧数据：普通逗号分隔地址字符串
          // ------------------------------------------------------------------
          const special = normalizeSpecialRegion(rawStr);
          if (special) return special;

          // 保留原有的常用区域兜底映射
          if (/珠海|香洲|金湾|斗门|横琴/i.test(rawStr)) return { name: '珠海市', isForeign: false };
          if (/坪山|南山|福田|罗湖|宝安|龙岗|龙华|盐田|光明|大鹏/i.test(rawStr)) return { name: '深圳市', isForeign: false };
          if (/惠城|博罗|惠阳|惠东|龙门/i.test(rawStr)) return { name: '惠州市', isForeign: false };

          let parts = rawStr.split(/[,，]/).map(p => p.trim()).filter(Boolean);
          let nonEnglishParts = parts.filter(p => !/^[\d\sA-Za-z&_.-]+$/.test(p));
          let validParts = nonEnglishParts.length > 0 ? nonEnglishParts : parts;
          validParts = validParts.filter(p => !/中国|China|PRC/i.test(p));

          if (validParts.length === 0) return null;

          const isDomestic = /中国|China|PRC/i.test(rawStr) || cnProvinces.some(prov => rawStr.includes(prov));

          // 国外旧数据沿用原来的显示逻辑
          if (!isDomestic) {
            return { name: validParts[validParts.length - 1], isForeign: true };
          }

          let city = '', district = '';
          for (let i = validParts.length - 1; i >= 0; i--) {
            const p = validParts[i];
            if (directCities.has(p)) {
              return { name: normalizeDirectCity(p), isForeign: false };
            }
            if (!city && (p.endsWith('市') || p.endsWith('自治州') || p.endsWith('地区') || p.endsWith('盟'))) {
              city = p;
            } else if (!district && (p.endsWith('区') || p.endsWith('县') || p.endsWith('旗'))) {
              district = p;
            }
          }

          if (city) return { name: city, isForeign: false };
          if (district) return { name: district, isForeign: false };

          // 无法可靠识别时直接跳过，不再错误计入深圳
          return null;
        };

        let cityObj = formatCity(r.location_country);
        if (cityObj && cityObj.name) {
            let existing = cityDataMap.get(cityObj.name);
            if (!existing) {
                existing = { name: cityObj.name, dist: 0, isForeign: cityObj.isForeign };
                cityDataMap.set(cityObj.name, existing);
            }
            existing.dist += distNum; 
        }
      });

      const sortedCities = Array.from(cityDataMap.values()).sort((a, b) => {
          if (a.isForeign !== b.isForeign) return a.isForeign ? 1 : -1;
          return b.dist - a.dist;
      }).map(c => `${c.name} ${Math.round(c.dist)}km`);

      const calRideMIds = new Set(), calRwMIds = new Set(), calStairMIds = new Set();
      const calRwPaceMIds = new Set(), calRidePaceMIds = new Set();
      monthRideMax.forEach(v => { if (v.id) calRideMIds.add(v.id); });
      monthRwMax.forEach(v => { if (v.id) calRwMIds.add(v.id); });
      monthStairMax.forEach(v => { if (v.id) calStairMIds.add(v.id); });
      monthRwPaceMin.forEach(v => { if (v.id) calRwPaceMIds.add(v.id); }); 
      monthRidePaceMax.forEach(v => { if (v.id) calRidePaceMIds.add(v.id); });

      let maxStreak = 0;
      if (datesSet.size > 0) {
        const timestamps = Array.from(datesSet).sort((a, b) => a - b);
        maxStreak = 1; let currStreak = 1;
        for (let i = 1; i < timestamps.length; i++) {
          const diffDays = (timestamps[i] - timestamps[i - 1]) / 86400000;
          if (diffDays === 1) maxStreak = Math.max(maxStreak, ++currStreak);
          else if (diffDays > 1) currStreak = 1;
        }
      }

      const sparklineData = weekData.map((val, i, arr) => (arr[i-1]||val)*0.2 + val*0.6 + (arr[i+1]||val)*0.2);
      const currentMonthData = monthMap.get(this.calMonthIndex) || { runs: [], runsByDate: new Map() };
      
      let mTotal = 0, mRide = 0, mRun = 0, mWalk = 0, mStairDur = 0, maxTimeBlockCount = 0, validHrRuns = 0;
      const timeBlocks = new Array(8).fill(0), hrCounts = new Array(5).fill(0);   

      currentMonthData.runs.forEach(r => {
        const d = (r.distance || 0) / 1000;
        const hw = parseDurationToHours(r.moving_time);
        mTotal += d;
        if (RIDE_TYPES.has(r.type)) mRide += d;
        else if (RUN_TYPES.has(r.type)) mRun += d;
        else if (WALK_TYPES.has(r.type)) mWalk += d;
        else if (STAIR_TYPES.has(r.type) || INDOOR_TYPES.has(r.type)) mStairDur += hw;

        const blockIdx = Math.floor(r.hour / 3);
        if (++timeBlocks[blockIdx] > maxTimeBlockCount) maxTimeBlockCount = timeBlocks[blockIdx];
        if (r.average_heartrate && r.average_heartrate > 0) {
          validHrRuns++;
          const hr = r.average_heartrate;
          const zoneIndex = hr < 115 ? 0 : hr < 130 ? 1 : hr < 145 ? 2 : hr < 160 ? 3 : 4;
          hrCounts[zoneIndex]++;
        }
      });

      const personas = [ { name: '午夜潜行', time: '00:00-03:00' }, { name: '破晓先锋', time: '03:00-06:00' }, { name: '晨光逐风', time: '06:00-09:00' }, { name: '骄阳行者', time: '09:00-12:00' }, { name: '烈日独行', time: '12:00-15:00' }, { name: '午后追风', time: '15:00-18:00' }, { name: '暮色掠影', time: '18:00-21:00' }, { name: '暗夜游侠', time: '21:00-24:00' } ];
      const hrZonesInfo = [ { color: '#32D74B', title: '舒缓有氧', name: 'Z1', range: '<115' }, { color: '#FFCC00', title: '稳态燃脂', name: 'Z2', range: '115-129' }, { color: '#FF9500', title: '有氧强化', name: 'Z3', range: '130-144' }, { color: '#FF5E3A', title: '乳酸阈值', name: 'Z4', range: '145-159' }, { color: '#FF3B30', title: '无氧极限', name: 'Z5', range: '≥160' } ];

      return {
        isAll,
        statsTitle,
        displayYear, 
        availableMonths: Array.from(new Set(filteredRuns.map(r => r.start_date_local.slice(5, 7)))).sort().reverse(),
        global: { 
          totalDist, rideDist, runDist, walkDist, stairDuration, activeDays: datesSet.size, maxStreak, sparklineData, sortedCities,
          achieve: { calRideYId, calRideMIds, calRwYId, calRwMIds, calStairYId, calStairMIds, calRwYPaceId, calRwPaceMIds, calRidePaceId, calRidePaceMIds }
        },
        yearly: { runsByDate: yearRunsByDate },
        monthly: { 
          total: mTotal, rideDist: mRide, runDist: mRun, walkDist: mWalk, stairDuration: mStairDur, runsByDate: currentMonthData.runsByDate,
          totalRunsCount: currentMonthData.runs.length,
          insights: { 
            hasActivities: currentMonthData.runs.length > 0, timeBlocks, maxTimeBlockCount: Math.max(maxTimeBlockCount, 1), peakPersona: maxTimeBlockCount > 0 ? personas[timeBlocks.indexOf(maxTimeBlockCount)].name : '等待记录', 
            personas, validHrRuns, hrCounts, hrZonesInfo, hrMaxZone: hrZonesInfo[hrCounts.indexOf(Math.max(...hrCounts))] || hrZonesInfo[0] 
          }
        }
      };
    }

    renderAll() {
      const engine = this.computeEngineData();
      this.renderMonthFilterUI(engine.availableMonths);
      this.setListMonth('All');
      this.renderCalendar(engine);

    }

    addPillsToCards(engine) {
      document.querySelectorAll('.runCard').forEach(card => {
        const runId = card.getAttribute('data-run-id');
        if (!runId) return;
        const nId = String(Number(String(runId).replace(/,/g, '')));
        const runData = this.allRuns.find(r => String(Number(String(r.run_id).replace(/,/g, ''))) === nId);
        if (!runData) return;

        let pills = [];
        let injectTooltipRows = [];
        const ach = engine.global.achieve;

        if (RIDE_TYPES.has(runData.type)) {
          if (nId === String(ach.calRideYId)) pills.push({ text: '历史最远', gold: true });
          else if (ach.calRideMIds.has(nId)) pills.push({ text: '月度最远', gold: false });
          
          if (nId === String(ach.calRidePaceId)) { 
            pills.push({ text: '历史最快', gold: true }); 
            injectTooltipRows.push('<div class="ttAchieveRow"><span>历史最快</span><span class="titleTag">骑行</span></div>');
          } else if (ach.calRidePaceMIds.has(nId)) { 
            pills.push({ text: '月度最快', gold: false }); 
            injectTooltipRows.push('<div class="ttAchieveRow"><span>月度最快</span><span class="titleTag">骑行</span></div>');
          }
        } else if (RUN_TYPES.has(runData.type) || WALK_TYPES.has(runData.type)) {
          if (nId === String(ach.calRwYId)) pills.push({ text: '历史最远', gold: true });
          else if (ach.calRwMIds.has(nId)) pills.push({ text: '月度最远', gold: false });
          
          if (nId === String(ach.calRwYPaceId)) { 
            pills.push({ text: '历史最快', gold: true }); 
            injectTooltipRows.push('<div class="ttAchieveRow"><span>历史最快</span><span class="titleTag">跑走</span></div>');
          } else if (ach.calRwPaceMIds.has(nId)) { 
            pills.push({ text: '月度最快', gold: false }); 
            injectTooltipRows.push('<div class="ttAchieveRow"><span>月度最快</span><span class="titleTag">跑走</span></div>');
          }
        } else if (STAIR_TYPES.has(runData.type) || INDOOR_TYPES.has(runData.type)) {
          if (nId === String(ach.calStairYId)) pills.push({ text: '历史最久', gold: true });
          else if (ach.calStairMIds.has(nId)) pills.push({ text: '月度最久', gold: false });
        }

        const nameEl = card.querySelector('.runName');
        if (nameEl && pills.length > 0) {
          pills.forEach(p => {
            const colorClass = p.gold ? 'gold-pill' : 'silver-pill';
            nameEl.insertAdjacentHTML('beforeend', `<span class="card-achievement-pill ${colorClass}">${p.text}</span>`);
          });
        }

        if (injectTooltipRows.length > 0) {
          const tooltipList = card.querySelector('.ttList');
          if (tooltipList) {
            tooltipList.insertAdjacentHTML('beforeend', injectTooltipRows.join(''));
          }
        }
      });
    }

    renderMonthFilterUI(monthsArr) {
      const container = document.getElementById('month-filter-bar');
      if (!container) return;
      const arr = monthsArr || Array.from(new Set(this.allRuns.filter(r => this.currentYear === 'All' || r.start_date_local?.startsWith(this.currentYear)).map(r => r.start_date_local.slice(5, 7)))).sort().reverse();
      const pills = arr.map(m => `<button type="button" class="filterPill ${this.listMonth === m ? 'activePill' : ''}" onclick="window.KoobaiRun.ui.setListMonth('${m}')">${m}</button>`).join('');
      container.innerHTML = `<button type="button" class="filterPill ${this.listMonth === 'All' ? 'activePill' : ''}" onclick="window.KoobaiRun.ui.setListMonth('All')">全部</button>${pills}<div class="monthLabel">月</div>`;
    }

    renderCalendar(engine) {
      const globalStatsContainer = document.getElementById('global-stats');
      const container = document.getElementById('calendar-board-container');

      if (globalStatsContainer) {
        let path = "";
        if (engine.global.sparklineData.length > 0) {
            const maxVal = Math.max(...engine.global.sparklineData, 1);
            const points = engine.global.sparklineData.map((v, i) => `${(i/Math.max(engine.global.sparklineData.length-1, 1))*200},${40 - (v/maxVal)*30}`);
            path = `
              <path d="M 0,40 L ${points.join(' L ')} L 200,40 Z" fill="color-mix(in srgb, var(--accent) 10%, transparent)" stroke="none" />
              <path d="M ${points.join(' L ')}" fill="none" stroke="color-mix(in srgb, var(--accent) 45%, transparent)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
            `;
        }

        globalStatsContainer.innerHTML = `
          <div style="padding: 16px 20px; position: relative; text-align: center; overflow: hidden; display: flex; flex-direction: column; align-items: center; background: #fff; border-radius: 16px; border: 1px solid #e5e5e5; margin-bottom: 15px;">
            <div style="font-size: 12px; color: #999; margin-bottom: 2px; z-index: 1; letter-spacing: 1px;">${engine.statsTitle}</div>
            <div style="display: flex; align-items: baseline; justify-content: center; gap: 4px; margin-bottom: 12px; z-index: 1;">
              <span style="font-size: 40px; font-weight: 800; color: var(--accent); line-height: 1;">${engine.global.totalDist.toFixed(2)}</span>
              <span style="font-size: 13px; color: #999; font-weight: 600; text-transform: uppercase;">KM</span>
            </div>

            <div style="position: relative; width: 100%; margin-bottom: 12px;">
              <svg style="position: absolute; bottom: 0; left: -20px; width: calc(100% + 40px); height: 60px; z-index: 0; pointer-events: none;" viewBox="0 0 200 40" preserveAspectRatio="none">${path}</svg>
              <div style="width: 100%; height: 1px; background: color-mix(in srgb, var(--accent) 18%, transparent); position: relative; z-index: 1;"></div>
            </div>

            <div class="globalSportStats">
              <button type="button" class="globalSportStat ${this.activityFilter === 'run' ? 'is-active' : ''}" aria-pressed="${this.activityFilter === 'run'}" onclick="window.KoobaiRun.ui.toggleActivityFilter('run')"><span class="globalSportLabel">跑步</span><span class="globalSportValue">${engine.global.runDist.toFixed(0)}<small>km</small></span></button>
              <button type="button" class="globalSportStat ${this.activityFilter === 'walk' ? 'is-active' : ''}" aria-pressed="${this.activityFilter === 'walk'}" onclick="window.KoobaiRun.ui.toggleActivityFilter('walk')"><span class="globalSportLabel">健走</span><span class="globalSportValue">${engine.global.walkDist.toFixed(0)}<small>km</small></span></button>
              <button type="button" class="globalSportStat ${this.activityFilter === 'ride' ? 'is-active' : ''}" aria-pressed="${this.activityFilter === 'ride'}" onclick="window.KoobaiRun.ui.toggleActivityFilter('ride')"><span class="globalSportLabel">骑行</span><span class="globalSportValue">${engine.global.rideDist.toFixed(0)}<small>km</small></span></button>
              <button type="button" class="globalSportStat ${this.activityFilter === 'indoor' ? 'is-active' : ''}" aria-pressed="${this.activityFilter === 'indoor'}" onclick="window.KoobaiRun.ui.toggleActivityFilter('indoor')"><span class="globalSportLabel">扑腾</span><span class="globalSportValue">${engine.global.stairDuration.toFixed(1)}<small>h</small></span></button>
              <div class="globalSportStat is-static"><span class="globalSportLabel">出勤</span><span class="globalSportValue">${engine.global.activeDays}<small>天</small></span></div>
            </div>

            ${engine.global.sortedCities && engine.global.sortedCities.length > 0 ? `
            <div style="width: 100%; margin-top: 14px; padding-top: 12px; border-top: 1px dashed color-mix(in srgb, var(--accent) 22%, transparent); text-align: center; font-size: 11.5px; z-index: 1; display: flex; justify-content: center; line-height: 1.6;">
              <div style="max-width: 95%; word-break: break-all;">
                <span style="color: #d732ab; margin-right: 6px; font-weight: 700; font-size: 12px;">
                  <svg style="width:12px; height:12px; display:inline-block; vertical-align:-2px; margin-right:2px;" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"></path><circle cx="12" cy="10" r="3"></circle></svg>足迹
                </span>
                ${engine.global.sortedCities.map((city, idx) => `<span style="color: ${idx % 2 === 0 ? '#914646' : '#1f9c74'}; font-weight: 500;">${city}</span>`).join('<span style="color: #ccc; margin: 0 2px;">、</span>')}
              </div>
            </div>` : ''}

          </div>`;
      }

      if (!container) return;

      // 如果选中的是全部汇总，隐藏单月网格日历
      if (engine.isAll) {
        container.innerHTML = '';
        return;
      }

      const firstDay = (new Date(engine.displayYear, this.calMonthIndex, 1).getDay() + 6) % 7;
      const daysInMonth = new Date(engine.displayYear, this.calMonthIndex + 1, 0).getDate();
      const daysArr = Array.from({ length: firstDay }, () => null).concat(Array.from({ length: daysInMonth }, (_, i) => i + 1));

      const gridHtml = daysArr.map(day => {
        if (!day) return `<div style="height: 38px;"></div>`;
        const dateStr = `${engine.displayYear}-${String(this.calMonthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        const dayRuns = engine.monthly.runsByDate.get(dateStr) || [];
        const hasRun = dayRuns.length > 0;
        const primaryRun = hasRun ? dayRuns[0] : null;
        const runColor = hasRun ? colorFromType(primaryRun.type) : 'transparent';
        
        let tooltipHtml = '';
        if (hasRun) {
          const runListHtml = dayRuns.map(r => {
            const distNum = (r.distance || 0) / 1000;
            const isStair = STAIR_TYPES.has(r.type);
            const numDisplay = isStair 
              ? `${r.moving_time}`
              : (distNum > 0 ? `${(Math.floor(distNum * 100) / 100).toFixed(2)} <small class="ttUnit">km</small>` : `${r.moving_time || '--'} <small class="ttUnit">用时</small>`);
              
            return `
              <div class="ttItem" style="margin-bottom:8px;">
                <span class="ttName" style="font-size: 0.8rem; color: #666;">${window.KoobaiRun.getSmartName(r.name, r.type, r.summary_polyline)}</span>
                <span class="ttNum" style="color: ${colorFromType(r.type)}; font-weight: 600;">${numDisplay}</span>
              </div>
            `;
          }).join('');
          
          tooltipHtml = `<div class="runTooltip"><div class="ttDayRunList" style="display: flex; flex-direction: column;">${runListHtml}</div></div>`;
        }

        let cellIcon = '';
        if (hasRun) {
            const svgTrack = window.KoobaiTrack.generate(primaryRun.summary_polyline, 16, primaryRun);
            cellIcon = svgTrack || getActivityIcon(primaryRun.type);
        }

        return `
          <div class="dayCell ${hasRun ? 'hasRun' : ''}" 
               data-run-id="${hasRun ? primaryRun.run_id : ''}"
               ${hasRun ? `onclick="window.KoobaiRun.map.flyTo('${primaryRun.run_id}')"` : ''} 
               style="height: 38px; display: flex; flex-direction: column; align-items: center; justify-content: center; position: relative; border-radius: 8px; border: 1px solid transparent; transition: all 0.2s ease;">
            <span class="dateNum" style="font-size: 13px; color: ${hasRun ? '#333' : '#ccc'}; font-weight: ${hasRun ? '600' : '400'}; z-index: 1;">${day}</span>
            ${hasRun ? `<div class="calIconRing" style="width: 16px; height: 16px; margin-top: -6px; margin-bottom: 2px; display:flex; justify-content:center; align-items:center; color: ${runColor}; z-index: 1;">${cellIcon}</div>` : ''}
            ${tooltipHtml}
          </div>`;
      }).join('');

      const parseDurationMinutes = value => {
        const parts = String(value || '0').split(':').map(Number);
        if (parts.length === 3) return parts[0] * 60 + parts[1] + parts[2] / 60;
        if (parts.length === 2) return parts[0] + parts[1] / 60;
        return 0;
      };
      const heatStats = new Map();
      engine.yearly.runsByDate.forEach((runs, date) => {
        const scopedRuns = runs.filter(run => this.matchesActivityFilter(run.type));
        if (!scopedRuns.length) return;
        const distance = scopedRuns.reduce((sum, run) => sum + (Number(run.distance) || 0) / 1000, 0);
        const minutes = scopedRuns.reduce((sum, run) => sum + parseDurationMinutes(run.moving_time), 0);
        heatStats.set(date, { count: scopedRuns.length, distance, minutes, load: distance + minutes / 8, runs: scopedRuns });
      });
      const loads = Array.from(heatStats.values()).map(item => item.load).sort((a, b) => a - b);
      const heatLevel = load => {
        if (!load || loads.length === 0) return 0;
        const rank = loads.filter(value => value <= load).length / loads.length;
        return Math.max(1, Math.min(4, Math.ceil(rank * 4)));
      };
      const activityLabel = type => {
        if (RIDE_TYPES.has(type)) return '骑行';
        if (RUN_TYPES.has(type)) return '跑步';
        if (WALK_TYPES.has(type)) return '健走';
        if (STAIR_TYPES.has(type) || INDOOR_TYPES.has(type)) return '扑腾';
        const labels = { Swim: '游泳', WaterSport: '水上运动', Hike: '徒步' };
        return labels[type] || type || '运动';
      };
      const trimNumber = value => Number(value.toFixed(2)).toString();
      const yearStart = new Date(engine.displayYear, 0, 1);
      const yearEnd = new Date(engine.displayYear, 11, 31);
      const heatCells = [];
      for (let cursor = new Date(yearStart); cursor <= yearEnd; cursor.setDate(cursor.getDate() + 1)) {
        const date = `${engine.displayYear}-${String(cursor.getMonth() + 1).padStart(2, '0')}-${String(cursor.getDate()).padStart(2, '0')}`;
        const stat = heatStats.get(date);
        const level = stat ? heatLevel(stat.load) : 0;
        const dayRuns = stat?.runs || [];
        const runDetails = dayRuns.map(run => {
          const label = activityLabel(run.type);
          if (STAIR_TYPES.has(run.type) || INDOOR_TYPES.has(run.type)) {
            return `${label} ${Math.round(parseDurationMinutes(run.moving_time))} 分钟`;
          }
          return `${label} ${trimNumber((Number(run.distance) || 0) / 1000)} 公里`;
        });
        const detail = runDetails.length
          ? `${date}\n${runDetails.join('\n')}`
          : (cursor.getDay() === 1 ? date : '');
        const review = detail.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/\n/g, '&#10;');
        const reviewAttr = review ? ` data-review="${review}"` : '';
        const ariaLabel = detail ? detail.replace(/\n/g, '，') : date;
        heatCells.push(`<button type="button" class="yearHeatCell level-${level}"${reviewAttr} aria-label="${ariaLabel}" onclick="window.KoobaiRun.ui.selectHeatDate('${date}')"></button>`);
      }
      const yearHeatmapHtml = `<div class="yearHeatGrid">${heatCells.join('')}</div>`;
      const now = new Date();
      const isFutureMonth = Number(engine.displayYear) > now.getFullYear()
        || (Number(engine.displayYear) === now.getFullYear() && this.calMonthIndex > now.getMonth());
      const filteredHeatColors = {
        run: colorFromType('Run'),
        walk: colorFromType('Walk'),
        ride: colorFromType('Ride'),
        indoor: colorFromType('RopeSkipping')
      };
      const filteredHeatStyle = this.activityFilter === 'All'
        ? ''
        : ` style="--heatmap-active: ${filteredHeatColors[this.activityFilter]}"`;

      container.innerHTML = `
        <div class="monthlyDashboard">
        <div class="calendarCard" style="background: #fff; border-radius: 16px; padding: 16px; border: 1px solid #e5e5e5;">
          <div style="display: flex; justify-content: center; align-items: center; gap: 24px; margin-bottom: 12px;">
            <button onclick="window.KoobaiRun.ui.setCalMonth(-1)" style="border:none; background:none; cursor:pointer; font-size:18px; color:#999;">&lsaquo;</button>
            <span style="font-size: 16px; font-weight: 700; color: #333;">${engine.displayYear}-${String(this.calMonthIndex + 1).padStart(2, '0')}</span>
            <button onclick="window.KoobaiRun.ui.setCalMonth(1)" style="border:none; background:none; cursor:pointer; font-size:18px; color:#999;">&rsaquo;</button>
          </div>
          <div style="display: grid; grid-template-columns: repeat(7, 1fr); text-align: center; font-size: 11px; color: #bbb; margin-bottom: 8px; font-weight: 500;">
            <div>一</div><div>二</div><div>三</div><div>四</div><div>五</div><div>六</div><div>日</div>
          </div>
          <div class="grid" style="display: grid; grid-template-columns: repeat(7, 1fr); gap: 2px;">
            ${gridHtml}
          </div>
          <div class="monthStats" onmouseenter="window.KoobaiRun.ui.startMonthStatsScroll(this)" onmouseleave="window.KoobaiRun.ui.stopMonthStatsScroll(this)">
            <div class="monthStatsTrack">
            ${isFutureMonth ? '<span class="monthStatsWaiting">静待花开</span>' : `
            <div class="monthStatsRow">
              <span>本月运动<strong>${engine.monthly.totalRunsCount}</strong>次，总里程 <strong>${engine.monthly.total.toFixed(2)}</strong> km</span>
              ${engine.monthly.runDist > 0 ? `<span>跑步 <strong>${engine.monthly.runDist.toFixed(2)}</strong> km</span>` : ''}
              ${engine.monthly.walkDist > 0 ? `<span>健走 <strong>${engine.monthly.walkDist.toFixed(2)}</strong> km</span>` : ''}
            </div>
            ${engine.monthly.rideDist > 0 || engine.monthly.stairDuration > 0 ? `<div class="monthStatsRow">
              ${engine.monthly.rideDist > 0 ? `<span>骑行 <strong>${engine.monthly.rideDist.toFixed(2)}</strong> km</span>` : ''}
              ${engine.monthly.stairDuration > 0 ? `<span>扑腾 <strong>${engine.monthly.stairDuration.toFixed(1)}</strong> h</span>` : ''}
            </div>` : ''}
            `}
            </div>
          </div>
        </div>

        <div class="yearHeatmapCard ${this.activityFilter !== 'All' ? 'is-filtering' : ''}"${filteredHeatStyle}>
          <div class="yearHeatmapHeader"><span>${engine.displayYear}</span><small>全年热力${this.activityFilter === 'All' ? '' : ` · ${{ run: '跑步', walk: '健走', ride: '骑行', indoor: '扑腾' }[this.activityFilter]}`}</small></div>
          <div class="yearHeatmapContinuous">${yearHeatmapHtml}</div>
          <div class="yearHeatmapLegend"><span>少</span><i class="level-0"></i><i class="level-1"></i><i class="level-2"></i><i class="level-3"></i><i class="level-4"></i><span>多</span></div>
        </div>
        </div>
      `;

      const heatCard = container.querySelector('.yearHeatmapCard');
      const heatGrid = container.querySelector('.yearHeatGrid');
      const fitHeatmap = () => {
        if (!heatCard || !heatGrid) return;
        const header = heatCard.querySelector('.yearHeatmapHeader');
        const legend = heatCard.querySelector('.yearHeatmapLegend');
        const gap = 3;
        const availableWidth = Math.max(1, heatCard.clientWidth - 30);
        const availableHeight = Math.max(1, heatCard.clientHeight - (header?.offsetHeight || 0) - (legend?.offsetHeight || 0) - 44);
        let best = { columns: 1, rows: heatCells.length, size: 1 };
        for (let columns = 2; columns <= Math.min(80, heatCells.length); columns++) {
          const rows = Math.ceil(heatCells.length / columns);
          const size = Math.min(
            (availableWidth - gap * (columns - 1)) / columns,
            (availableHeight - gap * (rows - 1)) / rows
          );
          if (size > best.size) best = { columns, rows, size };
        }
        heatGrid.style.setProperty('--heat-cols', best.columns);
        heatGrid.style.setProperty('--heat-cell', `${Math.max(3, best.size)}px`);
      };
      if (this.heatmapResizeObserver) this.heatmapResizeObserver.disconnect();
      if (window.ResizeObserver && heatCard) {
        this.heatmapResizeObserver = new ResizeObserver(() => requestAnimationFrame(fitHeatmap));
        this.heatmapResizeObserver.observe(heatCard);
      }
      requestAnimationFrame(fitHeatmap);
    }
  }

  let initializing = false;
  async function init() {
    const K = window.KoobaiRun;
    if (!K || K.ui || initializing) return;
    initializing = true;
    try {
      const data = await K.ensureData();
      const first = document.querySelector('#year-nav .button');
      await K.ensureTracks(first ? first.dataset.year : String(new Date().getFullYear()));
      K.ui = new UIEngine(data);
      document.querySelectorAll('#year-nav button').forEach(button => { button.disabled = false; button.setAttribute('aria-pressed', String(button.classList.contains('selected'))); });
      document.querySelector('#exercise-load-more-wrap button').onclick = () => K.ui.loadMoreRuns();
      K.ui.renderAll();
      await K.ui.listJob;
      document.dispatchEvent(new Event('exercise:ready'));
    } catch (_) {
      const wrap = document.getElementById('exercise-load-more-wrap');
      wrap.hidden = false;
      const button = wrap.querySelector('button');
      button.textContent = '数据暂时无法加载，点击重试';
      button.onclick = init;
    } finally { initializing = false; }
  }
  document.addEventListener('DOMContentLoaded', init);
  document.getElementById('run-list')?.addEventListener('keydown', event => {
    const card = event.target.closest('.runCard');
    if (card && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); card.click(); }
  });
})();
