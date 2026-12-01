(function () {
  'use strict';

  const MAP_SELECTOR = '.footprint-map';
  const MAP_STYLES = {
    paper: 'amap://styles/whitesmoke',
    night: 'amap://styles/dark',
    sepia: 'amap://styles/whitesmoke',
    mist: 'amap://styles/whitesmoke'
  };
  const FILTER_ALL = 'all';
  const MARKER_SIZE = 22;
  const MARKER_PRESETS = ['sunset', 'ocean', 'violet', 'forest', 'amber', 'citrus'];
  const MARKER_STYLES = {
    sunset: 'linear-gradient(135deg, #ffb347, #ff6f61)',
    ocean: 'linear-gradient(135deg, #06beb6, #48b1bf)',
    violet: 'linear-gradient(135deg, #a18cd1, #fbc2eb)',
    forest: 'linear-gradient(135deg, #5ee7df, #39a37c)',
    amber: 'linear-gradient(135deg, #f6d365, #fda085)',
    citrus: 'linear-gradient(135deg, #fdfb8f, #a1ffce)'
  };
  const dateFormatter = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' });

  let amapLoader = null;
  const registeredMaps = new Set();
  let themeObserver = null;
  let photoViewer = null;
  let suppressMapClose = false;
  let viewerState = { photos: [], currentIndex: 0 };

  const escapeHtml = str => String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

  const formatDate = raw => {
    if (!raw) return '';
    const date = new Date(raw);
    return isNaN(date.getTime()) ? String(raw) : dateFormatter.format(date);
  };

  const getCurrentTheme = () => {
    const theme = document.documentElement.dataset.theme || 'paper';
    return MAP_STYLES[theme] || MAP_STYLES.paper;
  };

  function init() {
    document.querySelectorAll(MAP_SELECTOR).forEach(bootstrapMap);
  }

  async function bootstrapMap(container) {
    const { json: dataUrl, amapKey: apiKey, amapSecret: apiSecret } = container.dataset;

    if (!apiKey) {
      container.innerHTML = '<div class="footprint-map__error">无法加载地图：请在模板中为容器配置 <code>data-amap-key</code>。</div>';
      return;
    }

    container.classList.add('footprint-map--loading');

    try {
      await loadAmap(apiKey, apiSecret);
      const locations = await fetchLocations(dataUrl);

      if (!locations.length) {
        container.innerHTML = '<div class="footprint-map__error">暂无足迹数据，请检查 /assets/footprints.json 文件内容。</div>';
        return;
      }

      renderMap(container, locations);
    } catch (error) {
      console.error(error);
      container.innerHTML = '<div class="footprint-map__error">足迹地图加载失败，请检查高德 Key 或网络请求。</div>';
    } finally {
      container.classList.remove('footprint-map--loading');
    }
  }

  async function loadAmap(apiKey, apiSecret) {
    if (window.AMap) return;
    if (amapLoader) return amapLoader;

    if (apiSecret) {
      window._AMapSecurityConfig = { securityJsCode: apiSecret };
    }

    amapLoader = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = `https://webapi.amap.com/maps?v=2.0&key=${apiKey}`;
      script.async = true;
      script.onload = () => {
        AMap.plugin(['AMap.Scale', 'AMap.Geocoder', 'AMap.DistrictLayer'], resolve);
      };
      script.onerror = () => reject(new Error('高德地图脚本加载失败'));
      document.head.appendChild(script);
    });

    return amapLoader;
  }

  async function fetchLocations(url) {
    if (!url) return [];
    const res = await fetch(url, { cache: 'no-cache' });
    if (!res.ok) throw new Error('足迹数据请求失败');
    const data = await res.json();
    
    const list = Array.isArray(data) ? data : (data.locations || data.points || []);
    return list.map(sanitizeLocation).filter(Boolean);
  }

  function sanitizeLocation(item, index) {
    const coords = parseCoords(item.coordinates || item.coordinate || item.coords || item.position);
    if (!coords) return null;

    const categories = normalizeArray(item.categories || item.category || item.tags);
    const markerStyle = getMarkerStyle(item.markerColor || item.marker || item.markerPreset, index);

    return {
      name: item.name || '未命名地点',
      provinceAdcode: item.provinceAdcode || item.adcode || '',
      lat: coords.lat,
      lng: coords.lng,
      url: item.url || item.link || '',
      urlLabel: item.urlLabel || item.urlTitle || item.linkTitle || '',
      description: item.description || item.desc || '',
      photos: Array.isArray(item.photos) ? item.photos : [],
      categories: categories.length ? categories : ['未分类'],
      date: formatDate(item.date || item.visited || item.visited_at || item.visitedAt),
      markerPreset: markerStyle.preset,
      markerStyle: markerStyle.style
    };
  }

  function parseCoords(value) {
    if (typeof value === 'string') {
      const parts = value.split(/[,，\s]+/).map(parseFloat).filter(n => !isNaN(n));
      if (parts.length >= 2) return { lng: parts[0], lat: parts[1] };
    }
    if (Array.isArray(value) && value.length >= 2) {
      const [lng, lat] = value.map(parseFloat);
      if (!isNaN(lat) && !isNaN(lng)) return { lat, lng };
    }
    return null;
  }

  function normalizeArray(value) {
    if (typeof value === 'string') return [value.trim()].filter(Boolean);
    if (!Array.isArray(value)) return [];
    return value.map(v => typeof v === 'string' ? v.trim() : (v?.name || v?.label || '')).filter(Boolean);
  }

  function getMarkerStyle(raw, index) {
    if (typeof raw === 'string') {
      const value = raw.trim().toLowerCase();
      if (MARKER_STYLES[value]) {
        return { preset: value, style: `background:${MARKER_STYLES[value]}` };
      }
      if (/^(#|rgb|hsl)/.test(value)) {
        return { preset: '', style: `background:${value}` };
      }
    }
    const preset = MARKER_PRESETS[index % MARKER_PRESETS.length];
    return { preset, style: '' };
  }

  function renderMap(container, locations) {
    container.innerHTML = '';

    const mapCanvas = document.createElement('div');
    mapCanvas.className = 'footprint-map__canvas';
    container.appendChild(mapCanvas);

    const map = new AMap.Map(mapCanvas, {
      zoom: 4,
      center: [locations[0].lng, locations[0].lat],
      mapStyle: getCurrentTheme(),
      viewMode: '2D',
      rotateEnable: false,
      pitchEnable: false
    });

    map.plugin(['AMap.Scale'], () => {
      map.addControl(new AMap.Scale({ position: { bottom: '20px', right: '20px' } }));
    });

    /* 默认视野 = 一整幅中国地图。
       以前用 setFitView 去套所有标记，最南的普吉岛会把视野一路拽到东南亚，
       中国反倒被挤偏。这里直接按中国的经纬范围定框，地图多大都能铺满居中。
       范围取大陆 + 海南 + 台湾（不含南沙那种要另画插图的远岛）。 */
    const chinaBounds = new AMap.Bounds([73.4, 14.2], [135.2, 54.0]);

    /* setBounds 是「几何居中」：把整个中国框摆在地图正中间。可画面里北边是实打实的
       陆地、南边一大片海，看着就偏下，南面海域还容易顶着「集群显示」。
       所以摆正之后再整体上抬一点（按容器高度取百分比，宽窄屏等比）。 */
    const VIEW_LIFT = 0.04;
    const resetView = () => {
      map.setBounds(chinaBounds);
      const dy = Math.round((container.clientHeight || 0) * VIEW_LIFT);
      if (dy) map.panBy(0, -dy, 0);
    };

    resetView();
    // 首帧图块就绪前调 setBounds 会被 AMap 自己的初始化覆盖掉，等它就绪再对一次。
    // 用 once，避免每次图块加载完又触发一次 setBounds（那会陷入反复重载）。
    map.once('complete', resetView);
    renderCustomControls(container, map, resetView);
    highlightProvincesWithLayer(map, locations);

    // autoMove 默认是 true，AMap 会自己平移地图「凑合」把卡片塞进视野，
    // 但它只认容器边界、看不见筛选栏和底部开关，还会把我们算好的位置带偏。
    // 交给下面的定位逻辑自己平移，这里关掉。
    const infoWindow = new AMap.InfoWindow({ anchor: 'bottom-center', autoMove: false });

    /* 详情卡片的位置。
       AMap 的 InfoWindow 只会从标记往一个方向展开，它看不见地图上浮着的东西：
       顶部筛选栏、「集群显示」开关、右上角按钮。之前只处理了「卡片压住筛选栏
       → 翻到标记下方」，结果标记靠下时卡片翻下来又压住底部开关，顾头不顾尾。
       现在的做法：先量，再挪。
         1. 量出卡片的实际位置，看标记上方和下方哪边放得下，放不下上方就翻到下方；
         2. 卡片要是还探出安全区，就把地图平移这个差值——卡片咬住标记一起走，
            箭头始终指着标记，不会出现「卡片被挪开、箭头指偏」的情况。
       安全区 = 地图容器去掉浮动控件后的矩形。AMap 自带的 autoMove 只会按容器边界
       硬凑，反而把算好的位置带偏，所以关掉。 */
    const MIN_ARROW = 16;  // 卡片与标记之间箭头的高度（量不到时的兜底）
    const SAFE_PAD = 8;    // 安全区与容器 / 控件的呼吸间距

    // 只有卡片横向真的和某个浮层「撞上了」，才需要为它让出纵向空间；
    // 标记在右边时，左上角的筛选栏其实碍不着卡片。
    const getSafeArea = (card) => {
      const box = container.getBoundingClientRect();
      const safe = {
        top: box.top + SAFE_PAD,
        bottom: box.bottom - SAFE_PAD,
        left: box.left + SAFE_PAD,
        right: box.right - SAFE_PAD,
        controls: null
      };
      const crosses = (rect) => !!rect && !!card && card.left < rect.right && card.right > rect.left;

      const bar = container.querySelector('.footprint-map__filters');
      if (bar) {
        const rect = bar.getBoundingClientRect();
        if (crosses(rect)) safe.top = Math.max(safe.top, rect.bottom + SAFE_PAD);
      }

      const toggle = container.querySelector('.footprint-map__cluster-toggle');
      if (toggle) {
        const rect = toggle.getBoundingClientRect();
        if (crosses(rect)) safe.bottom = Math.min(safe.bottom, rect.top - SAFE_PAD);
      }

      // 右上角那组按钮只占上半截，等卡片纵向位置定下来再看要不要让位
      const controls = container.querySelector('.footprint-map__custom-controls');
      if (controls) safe.controls = controls.getBoundingClientRect();

      return safe;
    };

    const openInfoWindow = (point) => {
      const at = [point.lng, point.lat];
      const finish = () => {
        setupPopupEvents();
        suppressMapClose = false;
      };

      infoWindow.setOffset(new AMap.Pixel(0, 0));
      infoWindow.setAnchor('bottom-center');
      infoWindow.open(map, at);

      let flipped = false;

      const place = () => {
        const popup = container.querySelector('.footprint-popup');
        if (!popup) return finish();

        const card = popup.getBoundingClientRect();
        const box = container.getBoundingClientRect();
        const safe = getSafeArea(card);
        const marker = map.lngLatToContainer(at);
        const my = box.top + marker.y;

        // 默认从标记往上展开，先看看上方够不够高：不够就翻到下方（下方更窄时留在原处）
        if (!flipped) {
          const arrow = Math.max(my - card.bottom, MIN_ARROW); // 箭头占掉的那截
          const above = my - arrow - safe.top;
          const below = safe.bottom - my - arrow;
          if (card.height > above && below > above) {
            flipped = true;
            infoWindow.setAnchor('top-center');
            infoWindow.open(map, at);
            return requestAnimationFrame(place);
          }
        }

        // 纵向：卡片探出安全区多少，就把地图平移多少（卡片跟着标记走）
        let dy = 0;
        if (card.top < safe.top) dy = safe.top - card.top;
        else if (card.bottom > safe.bottom) dy = safe.bottom - card.bottom;

        // 横向：卡片要让开右上角那组按钮（只在对得上那一段高度时才让）
        const willTop = card.top + dy;
        const willBottom = card.bottom + dy;
        const controls = safe.controls;
        const right = controls && willTop < controls.bottom && willBottom > controls.top
          ? Math.min(safe.right, controls.left - SAFE_PAD)
          : safe.right;

        let dx;
        if (card.width > right - safe.left) {
          dx = (safe.left + right) / 2 - (card.left + card.right) / 2; // 实在放不下，居中
        } else if (card.left < safe.left) {
          dx = safe.left - card.left;
        } else if (card.right > right) {
          dx = right - card.right;
        } else {
          dx = 0;
        }

        // 平移的是地图、不是卡片：标记和卡片一起走，箭头始终指着标记。
        // panBy 默认是长动画，这里给个短时长，避免卡片在慢悠悠的滑动里晃半天。
        if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
          map.panBy(Math.round(dx), Math.round(dy), 220);
        }

        finish();
      };

      requestAnimationFrame(place);
    };

    const createMarkerClick = (point) => (e) => {
      e?.stopPropagation?.();
      suppressMapClose = true;
      infoWindow.setContent(buildInfoWindow(point));
      openInfoWindow(point);
    };

    let allMarkers = [];
    let clusterMarkers = [];
    let markerData = locations;
    let clusterEnabled = false; // 默认不启用集群

    function updateClusters() {
      [...allMarkers, ...clusterMarkers].forEach(m => m.setMap(null));
      allMarkers = [];
      clusterMarkers = [];

      const zoom = map.getZoom();
      const shouldCluster = clusterEnabled && zoom < 10;

      if (!shouldCluster) {
        markerData.forEach(point => {
          const marker = new AMap.Marker({
            position: [point.lng, point.lat],
            content: buildMarkerHtml(point),
            offset: new AMap.Pixel(-MARKER_SIZE / 2, -MARKER_SIZE / 2),
            map
          });
          marker.on('click', createMarkerClick(point));
          allMarkers.push(marker);
        });
        return;
      }

      const gridSize = 80;
      const clusters = {};

      markerData.forEach(point => {
        const pixel = map.lngLatToContainer([point.lng, point.lat]);
        const key = `${Math.floor(pixel.x / gridSize)}_${Math.floor(pixel.y / gridSize)}`;
        (clusters[key] = clusters[key] || []).push(point);
      });

      Object.values(clusters).forEach(points => {
        if (points.length === 1) {
          const point = points[0];
          const marker = new AMap.Marker({
            position: [point.lng, point.lat],
            content: buildMarkerHtml(point),
            offset: new AMap.Pixel(-MARKER_SIZE / 2, -MARKER_SIZE / 2),
            map
          });
          marker.on('click', createMarkerClick(point));
          allMarkers.push(marker);
        } else {
          const centerLng = points.reduce((sum, p) => sum + p.lng, 0) / points.length;
          const centerLat = points.reduce((sum, p) => sum + p.lat, 0) / points.length;
          const count = points.length;
          
          const [size, gradient, fontSize] = count < 5 
            ? [38, 'linear-gradient(135deg, rgba(6,190,182,0.75), rgba(72,177,191,0.75))', '13px']
            : count < 10
            ? [42, 'linear-gradient(135deg, rgba(94,231,223,0.75), rgba(6,190,182,0.75))', '14px']
            : [46, 'linear-gradient(135deg, rgba(255,179,71,0.75), rgba(255,111,97,0.75))', '15px'];

          const marker = new AMap.Marker({
            position: [centerLng, centerLat],
            content: `<div style="width:${size}px;height:${size}px;background:${gradient};border-radius:50%;border:1px solid rgba(255,255,255,0.4);box-shadow:0 4px 12px rgba(0,0,0,0.25);display:flex;align-items:center;justify-content:center;color:white;font-weight:bold;font-size:${fontSize};text-shadow:0 1px 3px rgba(0,0,0,0.3);cursor:pointer">${count}</div>`,
            offset: new AMap.Pixel(-size / 2, -size / 2),
            map
          });
          marker.on('click', () => map.setZoomAndCenter(zoom + 2, [centerLng, centerLat]));
          clusterMarkers.push(marker);
        }
      });
    }

    updateClusters();
    map.on('zoomend', updateClusters);
    map.on('click', () => {
      if (suppressMapClose) return suppressMapClose = false;
      infoWindow.close();
    });

    /* 点页面空白处也收起详情卡片。
       原来只有两个出口：卡片右上角的 ×，或点地图里的空白（map 的 click 事件）。
       卡片有 260px 宽，往往还挡着旁边的标记，想关掉得先挪回地图里再找 ×，
       手机上尤其别扭。这里补一层全局监听，点卡片以外的任何地方都收起：
       左侧导航、页面背景、地图里的空白，一处不用记。
       卡片内部（链接、图片、轮播按钮）和标记本身除外——点标记是换一张卡片。 */
    document.addEventListener('click', (event) => {
      const target = event.target;
      if (!(target instanceof Node)) return;

      const card = container.querySelector('.amap-info');
      if (card && card.contains(target)) return;
      if (target instanceof Element && target.closest('.amap-marker')) return;

      infoWindow.close();
    });

    const categories = [...new Set(locations.flatMap(l => l.categories))].filter(Boolean).sort();
    if (categories.length > 1) {
      renderFilters(container, categories, (cat) => {
        infoWindow.close();
        markerData = cat === FILTER_ALL ? locations : locations.filter(l => l.categories.includes(cat));
        updateClusters();
        if (cat === FILTER_ALL) resetView();
        else map.setFitView(null, false, [60, 80, 60, 80]);
      });
    }

    renderClusterToggle(container, (enabled) => {
      clusterEnabled = enabled;
      updateClusters();
    });

    registerThemeSync(map);
  }

  function highlightProvincesWithLayer(map, locations) {
    const adcodesToHighlight = new Set();
    const pendingLocations = [];

    locations.forEach(loc => {
      if (loc.provinceAdcode) {
        const codeStr = String(loc.provinceAdcode).trim();
        const provCode = codeStr.length >= 2 ? codeStr.substring(0, 2) + '0000' : codeStr;
        adcodesToHighlight.add(parseInt(provCode, 10));
      } else {
        pendingLocations.push(loc);
      }
    });

    const drawLayer = () => {
      if (adcodesToHighlight.size === 0) return;

      const adcodeArray = Array.from(adcodesToHighlight);

      const disProvince = new AMap.DistrictLayer.Province({
        zIndex: 10,
        adcode: adcodeArray,
        depth: 0,
        styles: {
          'fill': 'rgba(6, 190, 182, 0.12)',
          'province-stroke': 'rgba(6, 190, 182, 0.6)',
          'stroke-width': 1.2
        }
      });

      disProvince.setMap(map);
    };

    if (pendingLocations.length > 0) {
      const geocoder = new AMap.Geocoder();
      const fetchPromises = pendingLocations.map(loc => {
        return new Promise((resolve) => {
          geocoder.getAddress([loc.lng, loc.lat], (status, result) => {
            if (status === 'complete' && result.regeocode) {
              const adcode = result.regeocode.addressComponent.adcode;
              if (adcode) {
                const provAdcode = String(adcode).substring(0, 2) + '0000';
                adcodesToHighlight.add(parseInt(provAdcode, 10));
              }
            }
            resolve();
          });
        });
      });

      Promise.all(fetchPromises).then(drawLayer);
    } else {
      drawLayer();
    }
  }

  function renderCustomControls(container, map, resetView) {
    const controlBox = document.createElement('div');
    controlBox.className = 'footprint-map__custom-controls';
    controlBox.style.cssText = `
      position: absolute;
      top: 15px;
      right: 15px;
      z-index: 10;
      display: flex;
      flex-direction: column;
      background: #ffffff;
      border-radius: 8px;
      box-shadow: 0 2px 10px rgba(0,0,0,0.15);
      overflow: hidden;
    `;

    const buttons = [
      {
        title: '全屏切换',
        icon: '&#x26F6;',
        action: () => {
          if (!document.fullscreenElement) {
            container.requestFullscreen?.() || container.webkitRequestFullscreen?.();
          } else {
            document.exitFullscreen?.() || document.webkitExitFullscreen?.();
          }
        }
      },
      {
        title: '重置视角',
        icon: '&#x21BB;',
        action: resetView
      },
      {
        title: '放大',
        icon: '&#x2B;',
        action: () => map.zoomIn()
      },
      {
        title: '缩小',
        icon: '&#x2212;',
        action: () => map.zoomOut()
      }
    ];

    buttons.forEach((btn, index) => {
      const btnEl = document.createElement('button');
      btnEl.type = 'button';
      btnEl.title = btn.title;
      btnEl.innerHTML = btn.icon;
      btnEl.style.cssText = `
        width: 32px;
        height: 32px;
        border: none;
        background: #ffffff;
        color: #333333;
        font-size: 16px;
        font-weight: bold;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
        transition: background 0.2s;
        ${index < buttons.length - 1 ? 'border-bottom: 1px solid #eeeeee;' : ''}
      `;

      btnEl.onmouseover = () => btnEl.style.background = '#f5f5f5';
      btnEl.onmouseout = () => btnEl.style.background = '#ffffff';
      btnEl.onclick = (e) => {
        e.stopPropagation();
        btn.action();
      };

      controlBox.appendChild(btnEl);
    });

    container.appendChild(controlBox);
  }

  function buildMarkerHtml(point) {
    const classes = ['footprint-marker'];
    if (point.markerPreset) classes.push(`footprint-marker--${point.markerPreset}`);
    const style = point.markerStyle ? ` style="${point.markerStyle}"` : '';
    return `<span class="${classes.join(' ')}" title="${escapeHtml(point.name)}"${style}></span>`;
  }

  function buildInfoWindow(point) {
    const parts = [`<div class="footprint-popup"><h4>${escapeHtml(point.name)}</h4>`];
    
    if (point.date) parts.push(`<p class="footprint-popup__meta">${escapeHtml(point.date)}</p>`);
    
    if (point.categories.length) {
      parts.push(`<div class="footprint-popup__tags">${
        point.categories.map(c => `<span class="footprint-popup__tag">${escapeHtml(c)}</span>`).join('')
      }</div>`);
    }
    
    if (point.description) parts.push(`<p>${escapeHtml(point.description)}</p>`);
    
    if (point.url) {
      const label = point.urlLabel || '查看相关内容';
      parts.push(`<div class="footprint-popup__links"><a class="footprint-popup__link" href="${escapeHtml(point.url)}" target="_blank" rel="noopener">${escapeHtml(label)}</a></div>`);
    }
    
    if (point.photos.length) {
      const needsNav = point.photos.length > 1;
      const nav = needsNav ? 
        '<button type="button" class="footprint-popup__photos-btn footprint-popup__photos-btn--prev">&#10094;</button>' +
        '<button type="button" class="footprint-popup__photos-btn footprint-popup__photos-btn--next">&#10095;</button>' : '';
      const slides = point.photos.map((src, i) => 
        `<figure class="footprint-popup__slide"><img src="${escapeHtml(src)}" loading="lazy" alt="${escapeHtml(point.name)}-${i + 1}"></figure>`
      ).join('');
      parts.push(`<div class="footprint-popup__photos"${needsNav ? ' data-carousel="true"' : ''}>${nav}<div class="footprint-popup__track">${slides}</div></div>`);
    }
    
    parts.push('</div>');
    return parts.join('');
  }

  function setupPopupEvents() {
    requestAnimationFrame(() => {
      const popup = document.querySelector('.footprint-popup');
      if (!popup) return;

      const carousel = popup.querySelector('.footprint-popup__photos[data-carousel]');
      if (carousel) {
        const track = carousel.querySelector('.footprint-popup__track');
        carousel.querySelectorAll('.footprint-popup__photos-btn').forEach(btn => {
          btn.addEventListener('click', e => {
            e.stopPropagation();
            const dir = btn.classList.contains('footprint-popup__photos-btn--next') ? 1 : -1;
            track.scrollBy({ left: track.clientWidth * 0.85 * dir, behavior: 'smooth' });
          });
        });
      }

      // 提取弹窗内该足迹点的所有图片组，连同索引传给全屏 Viewer
      const imgs = Array.from(popup.querySelectorAll('.footprint-popup__photos img'));
      const photoList = imgs.map(img => ({ src: img.src, alt: img.alt }));

      imgs.forEach((img, idx) => {
        if (img.dataset.bound) return;
        img.dataset.bound = '1';
        img.addEventListener('click', e => {
          e.preventDefault();
          e.stopPropagation();
          openPhotoViewer(photoList, idx);
        });
      });
    });
  }

  function renderFilters(container, categories, onChange) {
    const wrapper = document.createElement('div');
    wrapper.className = 'footprint-map__filters';

    const createBtn = (label, value, active) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'footprint-map__filter-btn';
      btn.textContent = label;
      btn.dataset.filter = value;
      if (active) btn.classList.add('is-active');
      btn.onclick = () => {
        if (btn.classList.contains('is-active')) return;
        wrapper.querySelectorAll('.footprint-map__filter-btn').forEach(b => b.classList.remove('is-active'));
        btn.classList.add('is-active');
        onChange(value);
      };
      return btn;
    };

    wrapper.appendChild(createBtn('全部足迹', FILTER_ALL, true));
    categories.forEach(cat => wrapper.appendChild(createBtn(cat, cat, false)));
    container.appendChild(wrapper);
  }

  function renderClusterToggle(container, onChange) {
    let enabled = false; // 默认关闭集群
    const isDark = () => document.documentElement.classList.contains('dark');

    const wrapper = document.createElement('div');
    wrapper.className = 'footprint-map__cluster-toggle';
    wrapper.style.cssText = `position:absolute;bottom:20px;left:50%;transform:translateX(-50%);z-index:10;display:flex;align-items:center;gap:8px;padding:8px 16px;border-radius:20px;box-shadow:0 2px 8px rgba(0,0,0,0.15);font-size:13px;user-select:none;transition:all 0.3s`;

    const label = document.createElement('span');
    label.textContent = '集群显示';
    label.style.cssText = 'font-weight:500;transition:color 0.3s';

    const switchBtn = document.createElement('button');
    switchBtn.type = 'button';
    switchBtn.style.cssText = 'position:relative;width:44px;height:24px;border:none;border-radius:12px;cursor:pointer;transition:background 0.3s;outline:none';

    const knob = document.createElement('span');
    knob.style.cssText = 'position:absolute;top:2px;width:20px;height:20px;background:white;border-radius:50%;box-shadow:0 2px 4px rgba(0,0,0,0.2);transition:left 0.3s';

    switchBtn.appendChild(knob);

    const updateTheme = () => {
      const dark = isDark();
      wrapper.style.background = dark ? 'rgba(40,40,40,0.95)' : 'rgba(255,255,255,0.95)';
      wrapper.style.boxShadow = `0 2px 8px rgba(0,0,0,${dark ? 0.4 : 0.15})`;
      label.style.color = dark ? '#e0e0e0' : '#333';
      switchBtn.style.background = enabled ? '#06beb6' : (dark ? '#555' : '#ccc');
    };

    const toggle = () => {
      enabled = !enabled;
      knob.style.left = enabled ? '22px' : '2px';
      updateTheme();
      onChange(enabled);
    };

    switchBtn.onclick = toggle;
    knob.style.left = '2px'; // 滑块初始放置于左边
    updateTheme();

    new MutationObserver(updateTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });

    wrapper.append(label, switchBtn);
    container.appendChild(wrapper);
  }

  function openPhotoViewer(photos, initialIndex = 0) {
    if (typeof photos === 'string') {
      photos = [{ src: photos, alt: initialIndex || '' }];
      initialIndex = 0;
    }

    viewerState.photos = photos;
    viewerState.currentIndex = initialIndex;

    if (!photoViewer) {
      photoViewer = document.createElement('div');
      photoViewer.className = 'footprint-photo-viewer';
      photoViewer.innerHTML = `
        <div class="footprint-photo-viewer__mask"></div>
        <div class="footprint-photo-viewer__dialog">
          <button type="button" class="footprint-photo-viewer__close">&times;</button>
          <button type="button" class="footprint-photo-viewer__nav footprint-photo-viewer__nav--prev">&#10094;</button>
          <button type="button" class="footprint-photo-viewer__nav footprint-photo-viewer__nav--next">&#10095;</button>
          <img alt="" />
        </div>`;
      document.body.appendChild(photoViewer);

      const close = () => {
        photoViewer.classList.remove('is-visible');
        document.documentElement.classList.remove('footprint-photo-viewer-open');
      };

      const updateImage = (index) => {
        if (!viewerState.photos.length) return;
        viewerState.currentIndex = (index + viewerState.photos.length) % viewerState.photos.length;
        const current = viewerState.photos[viewerState.currentIndex];
        const imgEl = photoViewer.querySelector('img');
        imgEl.src = current.src;
        imgEl.alt = current.alt || '';

        const prevBtn = photoViewer.querySelector('.footprint-photo-viewer__nav--prev');
        const nextBtn = photoViewer.querySelector('.footprint-photo-viewer__nav--next');
        const showNav = viewerState.photos.length > 1;
        prevBtn.style.display = showNav ? 'flex' : 'none';
        nextBtn.style.display = showNav ? 'flex' : 'none';
      };

      photoViewer.querySelector('.footprint-photo-viewer__nav--prev').addEventListener('click', e => {
        e.stopPropagation();
        updateImage(viewerState.currentIndex - 1);
      });

      photoViewer.querySelector('.footprint-photo-viewer__nav--next').addEventListener('click', e => {
        e.stopPropagation();
        updateImage(viewerState.currentIndex + 1);
      });

      photoViewer.addEventListener('click', e => {
        if (e.target === photoViewer || e.target.classList.contains('footprint-photo-viewer__mask') || 
            e.target.classList.contains('footprint-photo-viewer__close')) close();
      });

      document.addEventListener('keydown', e => {
        if (!photoViewer.classList.contains('is-visible')) return;
        if (e.key === 'Escape') close();
        if (e.key === 'ArrowLeft') updateImage(viewerState.currentIndex - 1);
        if (e.key === 'ArrowRight') updateImage(viewerState.currentIndex + 1);
      });

      photoViewer._updateImage = updateImage;
    }

    photoViewer._updateImage(initialIndex);
    photoViewer.classList.add('is-visible');
    document.documentElement.classList.add('footprint-photo-viewer-open');
  }

  function registerThemeSync(map) {
    registeredMaps.add(map);
    if (themeObserver) return;

    themeObserver = new MutationObserver(() => {
      const style = getCurrentTheme();
      registeredMaps.forEach(m => {
        try { m.setMapStyle(style); } catch (e) {}
      });
    });

    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme'] });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
