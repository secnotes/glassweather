'use strict';

/* ============================================================
 * 天气查询（纯前端 / GitHub Pages 可部署）
 * 数据源：Open-Meteo（Forecast + Archive + Geocoding），均已开放 CORS
 * ============================================================ */

const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';
const ARCHIVE_URL  = 'https://archive-api.open-meteo.com/v1/archive';
const GEOCODE_URL  = 'https://geocoding-api.open-meteo.com/v1/search';
const AQI_URL      = 'https://air-quality-api.open-meteo.com/v1/air-quality';

const CACHE_PREFIX = 'weather:';
const FORECAST_TTL = 10 * 60 * 1000;          // 10 分钟
const AQI_TTL      = 30 * 60 * 1000;          // 30 分钟
const HISTORY_TTL  = 30 * 24 * 60 * 60 * 1000; // 30 天
const CHUNK_YEARS  = 5;
const CHUNK_COUNT  = 6;                        // 6 × 5 年 = 30 年

/* ---------- 语言 / i18n ---------- */
let LANG = 'zh';
try { LANG = localStorage.getItem('weather:lang') || 'zh'; } catch {}

/* ---------- 桌面版（Tauri）桥接：托盘菜单 / 托盘天气 ----------
   仅在 Tauri webview 里存在 __TAURI_INTERNALS__（由壳层在页面脚本前注入；
   网页版没有，以下全部代码不执行）。窗口全局 API（window.__TAURI__）在慢机
   WebKitGTK 上注入可能晚至 ~20s，故命令调用统一走 invokeTray 重试；同时把
   状态写入 localStorage，Rust 侧还有一条 2s 轮询 eval 的兜底通道。 */
function isTauriShell() {
  return typeof window === 'object' &&
    ('__TAURI_INTERNALS__' in window || (window.__TAURI__ && window.__TAURI__.core));
}

/* 调用 Tauri 命令（不依赖 npm 版 JS API；全局对象未就绪时按 500ms 重试） */
function invokeTray(cmd, args, retries) {
  retries = retries ?? 240;   // 240 × 500ms = 2 分钟兜底
  try {
    const g = window.__TAURI__;
    if (g && typeof g.core.invoke === 'function') {
      g.core.invoke(cmd, args).catch(() => {});
      return;
    }
  } catch {}
  if (isTauriShell() && retries > 0) setTimeout(() => invokeTray(cmd, args, retries - 1), 500);
}

function syncTrayLang() {
  if (!isTauriShell()) return;
  invokeTray('set_tray_lang', { lang: LANG });
}

/* 托盘天气快照：图标只含天气类型（按 WMO 归 8 组 + 昼夜），温度与详情供悬停弹窗。
   弹窗是同目录另一个 Tauri webview（tray-popup.html），与主窗口同源，直接读
   localStorage('weather:tray') 渲染；因此这里写 localStorage 与 invoke 双通道。 */
function buildTraySnapshot() {
  const w = lastCtx && lastCtx.weather;
  if (!w || !w.current || !w.daily) return null;
  const c = w.current, d = w.daily;
  const aqiCur = lastCtx.aqi && lastCtx.aqi.current;
  let aqiValue = null, aqiText = '';
  if (aqiCur) {
    if (LANG === 'zh') {
      aqiValue = calcChinaAqi(aqiCur).aqi;
    } else if (aqiCur.us_aqi != null) {
      aqiValue = aqiCur.us_aqi;
    }
    const sc = aqiScale(aqiValue);
    if (sc) aqiText = sc.text;
  }
  const snap = {
    lang: LANG,
    city: cityLabel(),
    code: c.weather_code,
    isDay: c.is_day !== 0,   // 缺字段时按白天处理
    temp: Math.round(c.temperature_2m),
    feels: Math.round(c.apparent_temperature),
    desc: wmoText(c.weather_code),
    emoji: wmoEmoji(c.weather_code),
    humidity: c.relative_humidity_2m,
    wind: LANG === 'zh'
      ? `${windLevel(c.wind_speed_10m)} 级 ${windDirLabel(c.wind_direction_10m)}风`
      : `Force ${windLevel(c.wind_speed_10m)} · ${windDirLabel(c.wind_direction_10m)}`,
    pressure: Math.round(c.surface_pressure),
    aqi: aqiValue == null ? null : Math.round(aqiValue),
    aqiText,
    tmin: Math.round(d.temperature_2m_min[0]),
    tmax: Math.round(d.temperature_2m_max[0]),
    pop: d.precipitation_probability_max ? d.precipitation_probability_max[0] : null,
    // 明天字段：daily 数组可能不足两天（与 tm2 同口径判空，缺则弹窗侧隐藏该行）
    tmCode: d.weather_code[1] != null ? d.weather_code[1] : null,
    tmEmoji: d.weather_code[1] != null ? wmoEmoji(d.weather_code[1]) : null,
    tmDesc: d.weather_code[1] != null ? wmoText(d.weather_code[1]) : null,
    tmMin: d.temperature_2m_min[1] != null ? Math.round(d.temperature_2m_min[1]) : null,
    tmMax: d.temperature_2m_max[1] != null ? Math.round(d.temperature_2m_max[1]) : null,
    // 后天预报（数据不足 3 天时置 null，弹窗侧隐藏该行）
    tm2Emoji: d.weather_code[2] != null ? wmoEmoji(d.weather_code[2]) : null,
    tm2Desc: d.weather_code[2] != null ? wmoText(d.weather_code[2]) : null,
    tm2Min: d.temperature_2m_min[2] != null ? Math.round(d.temperature_2m_min[2]) : null,
    tm2Max: d.temperature_2m_max[2] != null ? Math.round(d.temperature_2m_max[2]) : null,
    ts: Date.now(),
  };
  return snap;
}

function syncTrayWeather() {
  if (!isTauriShell()) return;
  const snap = buildTraySnapshot();
  if (!snap) return;
  try { localStorage.setItem('weather:tray', JSON.stringify(snap)); } catch {}
  invokeTray('set_tray_weather', { snapshot: snap });
}

const I18N = {
  zh: {
    title: '天气查询',
    subtitle: '实时天气 · 7 天预报 · 30 年今日历史',
    'search-ph': '搜索城市，如 北京 / Shanghai / Tokyo',
    'history-label': '最近：',
    'history-del': '移除',
    'label-humidity': '湿度',
    'label-wind': '风力',
    'label-pressure': '气压',
    'label-uv': '紫外线',
    'label-aqi': '空气质量（中国）',
    'label-sun': '日出 / 日落',
    'label-moon': '月相',
    'sun-modal-title': '日出日落详情',
    'sun-modal-sunrise': '日出',
    'sun-modal-sunset': '日落',
    'sun-modal-noon': '太阳正午',
    'sun-modal-segments': '今日天光时刻',
    'sun-modal-civildawn': '民用黎明',
    'sun-modal-civildusk': '民用黄昏',
    'sun-modal-astrodusk': '天文黄昏',
    'tw-day': '白天',
    'tw-civil': '民用曙暮光',
    'tw-naut': '海事曙暮光',
    'tw-astro': '天文曙暮光',
    'tw-night': '夜间',
    'sun-modal-note': '太阳高度由 NOAA 算法本地计算（含曙暮光分级）；日出日落来自 Open-Meteo，时刻均为城市当地时区。',
    'sun-modal-close': '关闭',
    'sun-now': '当前',
    'sun-cap-sunrise': '日出',
    'sun-cap-sunset': '日落',
    daylen: '昼长',
    'yesterday': '昨天',
    'moon-lit': '照亮',
    'moon-modal-title': '月相详情',
    'moon-modal-age': '月龄',
    'moon-modal-cycle': '朔望周期',
    'moon-modal-days': '天',
    'moon-modal-waxing': '渐盈',
    'moon-modal-waning': '渐亏',
    'moon-modal-next-full': '距满月',
    'moon-modal-upcoming': '月相日程',
    'moon-modal-note': '月相由 2000-01-06 基准新月与 29.53 天朔望月本地推算，误差小于 1 天；农历为近似推算，可能与日历相差一天。',
    'moon-modal-close': '关闭',
    'fc-title': '未来 7 天预报',
    'fc-cards': '卡片',
    'fc-list': '列表',
    'extremes-title': '过去30年今日天气',
    'ext-label-raindays': '降水天数',
    'ext-label-snowdays': '降雪天数',
    'ext-label-precip': '最大降水',
    'ext-label-hot': '最高温度',
    'ext-label-cold': '最低温度',
    'ext-rain-sub': '天有降水',
    'ext-snow-sub': '天有降雪',
    'ext-onthisdate': '过去 30 年的今天',
    'year-suffix': ' 年',
    'no-data': '无数据',
    'feels-like': '体感',
    today: '今天', tomorrow: '明天', 'day-after': '后天',
    'lv-dry': '干燥', 'lv-comfy': '舒适', 'lv-humid': '偏湿', 'lv-veryhumid': '潮湿',
    'lv-lowp': '低压', 'lv-normalp': '正常', 'lv-highp': '高压',
    'p-rising': '升', 'p-falling': '降', 'p-steady': '稳', 'p-trend-note': '· 3h 变压', 'p-now': '现在',
    'p-modal-title': '气压详情',
    'p-modal-24h': '过去 24 小时',
    'p-modal-max': '最高', 'p-modal-min': '最低', 'p-modal-avg': '平均', 'p-modal-range': '变幅',
    'p-modal-note': '气压骤降常为风雨前兆，持续回升多预示放晴。点击/滑过曲线可查看各时刻数值。',
    'p-forecast-tag': '预报',
    'p-modal-close': '关闭',
    'uv-lv1': '弱', 'uv-lv2': '中等', 'uv-lv3': '强', 'uv-lv4': '很强', 'uv-lv5': '极强',
    'uv-modal-title': '紫外线详情',
    'uv-modal-today': '今日曲线',
    'uv-modal-peak': '峰值',
    'uv-modal-week': '未来 7 天峰值',
    'uv-modal-advice': '防护建议',
    'uv-modal-note': 'UV 指数来自 Open-Meteo 模式估算；防护建议参考 WHO 五级标准。',
    'uv-modal-close': '关闭',
    'uv-peak-short': '今日峰值',
    'uv-now': '当前',
    'uv-adv1': '弱：无需特别防护，可安全户外活动。',
    'uv-adv2': '中等：建议 SPF30+ 防晒霜与太阳镜。',
    'uv-adv3': '强：SPF30+ 防晒霜、太阳镜、遮阳帽；10-16 时注意遮蔽。',
    'uv-adv4': '很强：尽量减少户外暴露；外出需高倍防晒与物理遮挡。',
    'uv-adv5': '极强：避免 10-16 时户外活动；全方位防护必不可少。',
    'aqi-primary': '首要',
    'aqi-modal-title': '空气质量详情',
    'aqi-modal-conc': '污染物浓度',
    'aqi-modal-bars': '各污染物分档',
    'aqi-modal-limit': '日均限值',
    'aqi-modal-note': '各污染物浓度来自 CAMS 大气模型估算，为即时值；中文模式 AQI 按 HJ 633-2012 插值计算，英文模式为 US AQI。',
    'aqi-modal-close': '关闭',
    'aqi-err': '获取失败',
    'aqi-api-err': '空气质量接口返回错误',
    'w-modal-title': '风力详情',
    'w-modal-48h': '过去 24 小时与未来 24 小时',
    'w-modal-gust': '阵风',
    'w-modal-speed': '风速',
    'w-modal-dir': '风向',
    'w-modal-dir-24h': '24 小时风向分布',
    'w-modal-calm': '静风',
    'w-modal-max24': '（48 小时内最大，{t}）',
    'w-modal-note': '风速/阵风来自 Open-Meteo 10 米高度模型估算；罗盘显示过去 24 小时每小时的来向分布（扇区越亮占比越高）。阵风为小时极大值，可能短时超出图中值；曲线为整点均值。',
    'w-modal-close': '关闭',
    'h-modal-title': '湿度详情',
    'h-modal-48h': '过去 24 小时与未来 24 小时',
    'h-modal-dew': '露点',
    'now-tag': '现在',
    'h-modal-vis': '能见度',
    'h-modal-vis-24': '能见度（小时值）',
    'h-modal-vis-km': 'km',
    'h-modal-stat': '24 小时统计',
    'h-modal-max': '最高',
    'h-modal-min': '最低',
    'h-modal-avg': '平均',
    'h-modal-dewspread': '露点差',
    'h-modal-note': '湿度为 2 米高度相对湿度（Open-Meteo 模型估算）；能见度与露点同源。露点 = 空气冷却到饱和的温度：露点与气温接近时湿度高、体感闷；差值大则干燥。露点 ≥ 24 °C 闷热，≥ 20 °C 潮湿，< 10 °C 干燥。',
    'h-modal-close': '关闭',
    'weather-err': '天气数据加载失败：',
    'weather-api-err': '天气接口返回错误',
    'api-bad': '接口返回数据异常',
    'history-err': '历史数据加载失败：',
    'net-err': '网络错误，请检查连接',
    'ext-loading': '正在拉取过去 30 年今日历史数据，约需 10-15 秒，之后缓存 30 天…',
    'hm-title-precip': '逐年当日降水',
    'hm-title-temp': '逐年当日温度',
    'hm-per-year': '每年这一天',
    'hm-rain': '降水',
    'hm-snow': '降雪',
    'hm-high': '最高',
    'hm-low': '最低',
    'hm-years-wet': '年有降水',
    'hm-hottest': '最热',
    'hm-coldest': '最冷',
    'hm-chart': '图表',
    'hm-table': '表格',
    'hm-close': '关闭',
    'hm-no-value': '缺测',
    'year-hm': '年份',
    'today-tag': '今天',
    'hm-note': '每年这一天的历史记录；数据来自 Open-Meteo 归档（ERA5 再分析），个别年份可能缺测。',
    'loc-btn': '定位',
    'loc-mylocation': '当前位置',
    'loc-fail': '定位失败，已显示北京天气',
    'loc-denied': '定位被拒绝，已显示北京天气',
    'loc-unsupported': '当前环境不支持定位',
    'footer-src': '数据来源：',
    'footer-star': 'Star on GitHub',
    'footer-note': '（免费、开源）。卡片显示所选城市今天这个日期在过去 30 年的历史极值；首次加载约需 6 秒，之后缓存 30 天。',
  },
  en: {
    title: 'GlassWeather',
    subtitle: 'Current · 7-Day Forecast · 30-Year History',
    'search-ph': 'Search city, e.g. Beijing / Shanghai / Tokyo',
    'history-label': 'Recent:',
    'history-del': 'Remove',
    'label-humidity': 'Humidity',
    'label-wind': 'Wind',
    'label-pressure': 'Pressure',
    'label-uv': 'UV Index',
    'label-aqi': 'Air Quality (US)',
    'label-sun': 'Sunrise / Sunset',
    'label-moon': 'Moon Phase',
    'sun-modal-title': 'Sunrise & Sunset',
    'sun-modal-sunrise': 'Sunrise',
    'sun-modal-sunset': 'Sunset',
    'sun-modal-noon': 'Solar noon',
    'sun-modal-segments': 'Today\'s Twilight Times',
    'sun-modal-civildawn': 'Civil dawn',
    'sun-modal-civildusk': 'Civil dusk',
    'sun-modal-astrodusk': 'Astronomical dusk',
    'tw-day': 'Daylight',
    'tw-civil': 'Civil twilight',
    'tw-naut': 'Nautical twilight',
    'tw-astro': 'Astronomical twilight',
    'tw-night': 'Night',
    'sun-modal-note': 'Solar altitude computed locally (NOAA, with twilight bands); sunrise/sunset from Open-Meteo. All times in the city\'s local timezone.',
    'sun-modal-close': 'Close',
    'sun-now': 'now',
    'sun-cap-sunrise': 'Sunrise',
    'sun-cap-sunset': 'Sunset',
    daylen: 'Daylight',
    'yesterday': 'Yesterday',
    'moon-lit': 'lit',
    'moon-modal-title': 'Moon Phase Details',
    'moon-modal-age': 'Moon age',
    'moon-modal-cycle': 'Synodic cycle',
    'moon-modal-days': 'days',
    'moon-modal-waxing': 'Waxing',
    'moon-modal-waning': 'Waning',
    'moon-modal-next-full': 'to Full',
    'moon-modal-upcoming': 'Upcoming Phases',
    'moon-modal-note': 'Computed locally from the 2000-01-06 reference new moon and the 29.53-day synodic month; error under 1 day.',
    'moon-modal-close': 'Close',
    'fc-title': '7-Day Forecast',
    'fc-cards': 'Cards',
    'fc-list': 'List',
    'extremes-title': 'This Date in the Past 30 Years',
    'ext-label-raindays': 'Rainy Days',
    'ext-label-snowdays': 'Snowy Days',
    'ext-label-precip': 'Max Precipitation',
    'ext-label-hot': 'Highest Temp',
    'ext-label-cold': 'Lowest Temp',
    'ext-rain-sub': 'days with rain',
    'ext-snow-sub': 'days with snow',
    'ext-onthisdate': 'on this date, past 30 years',
    'hm-title-precip': 'Precipitation on This Date, by Year',
    'hm-title-temp': 'Temperature on This Date, by Year',
    'hm-per-year': 'this date each year',
    'hm-rain': 'Rain',
    'hm-snow': 'Snow',
    'hm-high': 'High',
    'hm-low': 'Low',
    'hm-years-wet': 'years with precipitation',
    'hm-hottest': 'Hottest',
    'hm-coldest': 'Coldest',
    'hm-chart': 'Chart',
    'hm-table': 'Table',
    'hm-close': 'Close',
    'hm-no-value': 'no data',
    'year-hm': 'Year',
    'today-tag': 'Today',
    'hm-note': 'Historical records for this date each year; data from the Open-Meteo archive (ERA5 reanalysis), with occasional gaps.',
    'year-suffix': '',
    'no-data': 'No data',
    'feels-like': 'Feels',
    today: 'Today', tomorrow: 'Tomorrow', 'day-after': '',
    'lv-dry': 'Dry', 'lv-comfy': 'Comfortable', 'lv-humid': 'Humid', 'lv-veryhumid': 'Very Humid',
    'lv-lowp': 'Low', 'lv-normalp': 'Normal', 'lv-highp': 'High',
    'p-rising': 'Rising', 'p-falling': 'Falling', 'p-steady': 'Steady', 'p-trend-note': '· 3h', 'p-now': 'now',
    'p-modal-title': 'Pressure Details',
    'p-modal-24h': 'Past 24 Hours',
    'p-modal-max': 'High', 'p-modal-min': 'Low', 'p-modal-avg': 'Avg', 'p-modal-range': 'Range',
    'p-modal-note': 'A sharp pressure drop often precedes wind and rain; a steady rise usually means clearing. Hover or drag the curve to inspect values.',
    'p-forecast-tag': 'forecast',
    'p-modal-close': 'Close',
    'uv-lv1': 'Low', 'uv-lv2': 'Moderate', 'uv-lv3': 'High', 'uv-lv4': 'Very High', 'uv-lv5': 'Extreme',
    'uv-modal-title': 'UV Index Details',
    'uv-modal-today': 'Today\'s Curve',
    'uv-modal-peak': 'Peak',
    'uv-modal-week': '7-Day Peak',
    'uv-modal-advice': 'Protection Advice',
    'uv-modal-note': 'UV index is an Open-Meteo model estimate; advice follows the WHO 5-level standard.',
    'uv-modal-close': 'Close',
    'uv-peak-short': 'today peak',
    'uv-now': 'now',
    'uv-adv1': 'Low: no special protection needed; safe for outdoor activities.',
    'uv-adv2': 'Moderate: SPF30+ sunscreen and sunglasses recommended.',
    'uv-adv3': 'High: SPF30+ sunscreen, sunglasses and a hat; seek shade 10:00-16:00.',
    'uv-adv4': 'Very High: limit outdoor exposure; high-SPF sunscreen and physical shading required.',
    'uv-adv5': 'Extreme: avoid outdoor activity 10:00-16:00; full protection is essential.',
    'aqi-primary': 'Primary',
    'aqi-modal-title': 'Air Quality Details',
    'aqi-modal-conc': 'Pollutant Concentrations',
    'aqi-modal-bars': 'Pollutant Levels',
    'aqi-modal-limit': '24h limit',
    'aqi-modal-note': 'Concentrations are CAMS model estimates (instantaneous). Chinese mode computes AQI per HJ 633-2012; English mode shows US AQI.',
    'aqi-modal-close': 'Close',
    'aqi-err': 'Failed',
    'aqi-api-err': 'Air quality API error',
    'w-modal-title': 'Wind Details',
    'w-modal-48h': 'Past 24 Hours & Next 24 Hours',
    'w-modal-gust': 'Gusts',
    'w-modal-speed': 'Speed',
    'w-modal-dir': 'Direction',
    'w-modal-dir-24h': '24h Wind Direction Distribution',
    'w-modal-calm': 'Calm',
    'w-modal-max24': ' (48h max, {t})',
    'w-modal-note': 'Speed/gusts are Open-Meteo 10 m model estimates; the rose shows the distribution of hourly origins over the past 24 hours (brighter sector = more hours). Gusts are hourly maxima and may briefly exceed the curve; the curve shows hourly means.',
    'w-modal-close': 'Close',
    'h-modal-title': 'Humidity Details',
    'h-modal-48h': 'Past 24 Hours & Next 24 Hours',
    'h-modal-dew': 'Dew point',
    'now-tag': 'Now',
    'h-modal-vis': 'Visibility',
    'h-modal-vis-24': 'Visibility (hourly)',
    'h-modal-vis-km': 'km',
    'h-modal-stat': '24h Stats',
    'h-modal-max': 'Max',
    'h-modal-min': 'Min',
    'h-modal-avg': 'Avg',
    'h-modal-dewspread': 'Dew spread',
    'h-modal-note': 'Humidity is 2 m relative humidity (Open-Meteo model estimate); visibility and dew point from the same source. Dew point = the temperature air cools to saturation: close to the air temperature means humid and muggy; a large spread means dry. Dew point ≥ 24 °C muggy, ≥ 20 °C humid, < 10 °C dry.',
    'h-modal-close': 'Close',
    'weather-err': 'Failed to load weather: ',
    'weather-api-err': 'Weather API error',
    'api-bad': 'API returned invalid data',
    'history-err': 'Failed to load history: ',
    'net-err': 'Network error, check connection',
    'ext-loading': 'Fetching 30-year history for this date, takes ~10-15s, then cached 30 days…',
    'loc-btn': 'Locate',
    'loc-mylocation': 'My Location',
    'loc-fail': 'Location failed; showing Beijing',
    'loc-denied': 'Location denied; showing Beijing',
    'loc-unsupported': 'Geolocation not available in this environment',
    'footer-src': 'Data source: ',
    'footer-star': 'Star on GitHub',
    'footer-note': ' (free, open source). Cards show historical extremes for this date over the past 30 years; first load ~6s, then cached 30 days.',
  },
};
function t(key) { return (I18N[LANG] && I18N[LANG][key]) || I18N.zh[key] || key; }
function localeTag() { return LANG === 'zh' ? 'zh-CN' : 'en-US'; }

/* 静态文案：按 data-i18n / data-i18n-ph 属性整体切换 */
function applyLang() {
  document.documentElement.lang = localeTag();
  document.title = t('title');   // 标题跟随语言（网页版标签页 / 桌面版由 Rust 侧 set_tray_lang 同步窗口标题）
  document.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = t(el.dataset.i18n); });
  document.querySelectorAll('[data-i18n-ph]').forEach(el => { el.placeholder = t(el.dataset.i18nPh); });
  document.querySelectorAll('#lang-switch button').forEach(b => {
    b.classList.toggle('active', b.dataset.lang === LANG);
  });
  const locBtn = document.getElementById('loc-btn');
  if (locBtn) { locBtn.title = t('loc-btn'); locBtn.setAttribute('aria-label', t('loc-btn')); }
}

/* ---------- WMO 天气代码 -> 中文标签 + emoji ---------- */
const WMO = {
  0:  { label: '晴',     emoji: '☀️' },
  1:  { label: '晴间多云', emoji: '🌤️' },
  2:  { label: '多云',    emoji: '⛅' },
  3:  { label: '阴',     emoji: '☁️' },
  45: { label: '雾',     emoji: '🌫️' },
  48: { label: '雾凇',   emoji: '🌫️' },
  51: { label: '轻毛毛雨', emoji: '🌦️' },
  53: { label: '毛毛雨',   emoji: '🌦️' },
  55: { label: '密毛毛雨', emoji: '🌦️' },
  56: { label: '冻毛毛雨', emoji: '🌧️' },
  57: { label: '强冻毛毛雨', emoji: '🌧️' },
  61: { label: '小雨',   emoji: '🌧️' },
  63: { label: '中雨',   emoji: '🌧️' },
  65: { label: '大雨',   emoji: '🌧️' },
  66: { label: '冻雨',   emoji: '🌧️' },
  67: { label: '强冻雨', emoji: '🌧️' },
  71: { label: '小雪',   emoji: '🌨️' },
  73: { label: '中雪',   emoji: '🌨️' },
  75: { label: '大雪',   emoji: '❄️' },
  77: { label: '米雪',   emoji: '🌨️' },
  80: { label: '小阵雨', emoji: '🌦️' },
  81: { label: '阵雨',   emoji: '🌦️' },
  82: { label: '强阵雨', emoji: '⛈️' },
  85: { label: '小阵雪', emoji: '🌨️' },
  86: { label: '强阵雪', emoji: '❄️' },
  95: { label: '雷暴',   emoji: '⛈️' },
  96: { label: '雷暴伴小冰雹', emoji: '⛈️' },
  99: { label: '雷暴伴大冰雹', emoji: '⛈️' },
};

/* 英文天气标签（与上方 WMO 的 code 对应） */
const WMO_EN = {
  0: 'Clear', 1: 'Mostly Clear', 2: 'Partly Cloudy', 3: 'Overcast',
  45: 'Fog', 48: 'Rime Fog',
  51: 'Light Drizzle', 53: 'Drizzle', 55: 'Dense Drizzle', 56: 'Freezing Drizzle', 57: 'Heavy Freezing Drizzle',
  61: 'Light Rain', 63: 'Rain', 65: 'Heavy Rain', 66: 'Freezing Rain', 67: 'Heavy Freezing Rain',
  71: 'Light Snow', 73: 'Snow', 75: 'Heavy Snow', 77: 'Snow Grains',
  80: 'Light Showers', 81: 'Showers', 82: 'Violent Showers', 85: 'Light Snow Showers', 86: 'Heavy Snow Showers',
  95: 'Thunderstorm', 96: 'Thunderstorm w/ Hail', 99: 'Thunderstorm w/ Heavy Hail',
};
function wmoText(code) {
  const w = WMO[code];
  if (!w) return LANG === 'zh' ? '未知' : 'Unknown';
  return LANG === 'zh' ? w.label : (WMO_EN[code] || w.label);
}
function wmoEmoji(code) { return (WMO[code] || { emoji: '❓' }).emoji; }

/* ---------- 工具函数 ---------- */
function fmtDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
function addYears(d, n) { return new Date(d.getFullYear() + n, d.getMonth(), d.getDate()); }
function addDays(d, n) { return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n); }
/* 'YYYY-MM-DD' -> 本地时区当日零点（直接 new Date(str) 是 UTC 午夜，负时区会回退一天） */
function parseLocalDate(s) {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}
function roundCoord(v) { return Math.round(v * 100) / 100; } // ~1km 精度
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}
function windDirLabel(deg) {
  const dirs = LANG === 'zh'
    ? ['北', '东北', '东', '东南', '南', '西南', '西', '西北']
    : ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  return dirs[Math.round(deg / 45) % 8];
}
/* km/h -> 蒲福风级（0-12 级） */
function windLevel(kmh) {
  const uppers = [1, 5, 11, 19, 28, 38, 49, 61, 74, 88, 102, 117]; // 各级上界
  for (let i = 0; i < uppers.length; i++) if (kmh <= uppers[i]) return i;
  return 12;
}
function fmtTime(iso) { const t = iso.split('T')[1]; return t || iso; }
function formatDateZh(iso) {
  const d = new Date(iso + 'T00:00');
  return d.toLocaleDateString(localeTag(), { year: 'numeric', month: 'long', day: 'numeric' });
}
function setText(id, v) { document.getElementById(id).textContent = v; }

/* localStorage TTL 缓存 */
function cacheGet(key, ttl) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const { t, v } = JSON.parse(raw);
    if (Date.now() - t > ttl) return null;
    return v;
  } catch { return null; }
}

/* 城市数据缓存（weather / aqi / history 三族，按坐标分 key）只增不删，
   localStorage 配额（通常 ~5MB）写满后 setItem 抛 QuotaExceeded——若静默吞掉，
   此后所有缓存全部失效，每次访问都退化成首次加载（历史归档要 10-15 秒）。
   写满时按时间戳淘汰最旧的一半城市缓存后重试；配置类 key（lang/fcMode/
   savedPos/cityHistory/tray 快照）不在淘汰范围。 */
const CITY_CACHE_RE = /^weather:(?:weather\d+:|aqi\d+:|history\d+:)/;
function evictOldestCityCaches() {
  const entries = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (!k || !CITY_CACHE_RE.test(k)) continue;
    try {
      const { t } = JSON.parse(localStorage.getItem(k));
      // 解析失败的历史遗留 key（t 取 0）排最前，优先清掉
      entries.push({ k, t: typeof t === 'number' ? t : 0 });
    } catch { entries.push({ k, t: 0 }); }
  }
  if (!entries.length) return 0;
  entries.sort((a, b) => a.t - b.t);   // 最旧在前
  const drop = Math.max(1, Math.ceil(entries.length / 2));   // 清一半，避免贴着配额反复挤一个
  for (let i = 0; i < drop; i++) localStorage.removeItem(entries[i].k);
  return drop;
}
function cacheSet(key, v) {
  const item = JSON.stringify({ t: Date.now(), v });
  try { localStorage.setItem(key, item); }
  catch {
    if (evictOldestCityCaches() > 0) {
      try { localStorage.setItem(key, item); } catch {}
    }
  }
}

/* ---------- 城市搜索（双语结果，选中后可跨语言重渲染） ----------
   中文输入：本地 adcode 行政区划库（city-zh.json，含省市县全层级，约 3500 条，
   弥补 Open-Meteo 对中国县级覆盖的不足）优先，远程结果补后；英文/拼音输入走
   远程。本地命中给建议列表提供与远程一致的伪 result 结构（id 冠负数避免撞 id）。 */
let cityZh = null;   // 本地行政区划库（懒加载）
async function loadCityZh() {
  if (cityZh !== null) return cityZh;
  try {
    const list = await fetch('city-zh.json').then(r => r.json());
    cityZh = Array.isArray(list) ? list : [];
  } catch { cityZh = []; }
  return cityZh;
}
function searchCityLocal(q) {
  const hit = e => e.f.includes(q) || e.c.includes(q) || (e.p || '').includes(q);
  return cityZh
    .map((e, i) => ({ e, i }))
    .filter(({ e }) => hit(e))
    .slice(0, 8)
    .map(({ e, i }) => ({
      id: -(i + 1),      // 库内索引取负：稳定且唯一（坐标 hash 会碰撞——
                          // 同市辖条目共享坐标，跨条目反查曾串成「市辖区」）
      name: e.c,
      admin1: e.p || '',  // 上级（省/市/州）做后缀；省级行政区/直辖市无后缀
      country: '',
      latitude: e.lat,
      longitude: e.lon,
      _local: true,   // 标记本地库来源（renderSuggestions 里不需要远程反查）
    }));
}
async function searchCity(q, lang) {
  if (!q.trim()) return [];
  const url = `${GEOCODE_URL}?name=${encodeURIComponent(q)}&count=6&language=${lang || LANG}&format=json`;
  const data = await fetch(url).then(r => r.json());
  return data.results || [];
}
function fullName(r, lang) {
  const sep = lang === 'zh' ? '，' : ', ';
  return r.name + (r.admin1 ? sep + r.admin1 : '');
}

/* ---------- 实时天气 + 7 天预报 ---------- */
/* 接口请求 + 校验：网络错误 / HTTP 非 2xx / Open-Meteo 的 {error:true} 一律抛错，
   保证调用方拿到的一定是有效数据（曾把错误响应原样写进缓存并缓存 10 分钟） */
async function fetchApiJson(url, errKey) {
  let r;
  try { r = await fetch(url); }
  catch { throw new Error(t('net-err')); }
  if (!r.ok) throw new Error(`${t(errKey)} (${r.status})`);
  let data;
  try { data = await r.json(); }
  catch { throw new Error(t('api-bad')); }
  if (!data || typeof data !== 'object' || data.error) {
    throw new Error(data && data.reason ? String(data.reason) : t('api-bad'));
  }
  return data;
}
async function loadWeather(lat, lon) {
  const key = `${CACHE_PREFIX}weather6:${roundCoord(lat)},${roundCoord(lon)}`;   // v6: hourly 再增湿度/能见度/露点（湿度详情卡用）
  const cached = cacheGet(key, FORECAST_TTL);
  // 结构校验：旧版本可能已把错误响应写进缓存（无 daily），视为未命中重新拉取
  if (cached && cached.daily && cached.current) return cached;
  const params = new URLSearchParams({
    latitude: lat, longitude: lon, timezone: 'auto', forecast_days: '7',
    past_hours: '24',
    current: 'temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code,is_day,wind_speed_10m,wind_direction_10m,surface_pressure,uv_index',
    hourly: 'surface_pressure,uv_index,wind_speed_10m,wind_direction_10m,wind_gusts_10m,relative_humidity_2m,visibility,dew_point_2m',
    daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,wind_speed_10m_max,wind_direction_10m_dominant,sunrise,sunset,uv_index_max',
  });
  const data = await fetchApiJson(`${FORECAST_URL}?${params}`, 'weather-api-err');
  cacheSet(key, data);
  return data;
}

/* ---------- 30 年历史数据（拉取 + 缓存原始逐日数据） ---------- */
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

/* 限并发执行任务，避免一次性发出过多请求触发归档接口限流（429） */
async function runLimited(tasks, limit) {
  const results = new Array(tasks.length);
  let next = 0;
  async function worker() {
    while (next < tasks.length) {
      const i = next++;
      results[i] = await tasks[i]();
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
}

async function fetchChunk(lat, lon, start, end) {
  const params = new URLSearchParams({
    latitude: lat, longitude: lon, timezone: 'auto',
    start_date: start, end_date: end,
    daily: 'precipitation_sum,temperature_2m_max,temperature_2m_min,snowfall_sum',
  });
  const url = `${ARCHIVE_URL}?${params}`;
  // 429 / 5xx / 网络错误：指数退避重试（1s, 2s, 4s）
  for (let attempt = 0; attempt < 4; attempt++) {
    let r;
    try {
      r = await fetch(url);
    } catch (e) {
      if (attempt < 3) { await sleep(1000 * Math.pow(2, attempt)); continue; }
      throw new Error(t('net-err'));
    }
    if (r.ok) return r.json();
    if (r.status === 429 || r.status >= 500) {
      if (attempt < 3) { await sleep(1000 * Math.pow(2, attempt)); continue; }
      throw new Error(r.status === 429
        ? (LANG === 'zh' ? '归档接口限流（429），请稍后刷新重试' : 'Archive API rate-limited (429), retry later')
        : (LANG === 'zh' ? `归档接口 ${r.status}` : `Archive API ${r.status}`));
    }
    throw new Error(LANG === 'zh' ? `归档接口 ${r.status}` : `Archive API ${r.status}`);  // 其他 4xx 不重试
  }
  throw new Error(LANG === 'zh' ? '归档接口请求失败' : 'Archive API request failed');
}

async function loadHistoryData(lat, lon) {
  const key = `${CACHE_PREFIX}history3:${roundCoord(lat)},${roundCoord(lon)}`;
  const cached = cacheGet(key, HISTORY_TTL);
  if (cached) {
    // 「今天」补拉：缓存窗口 end 停在拉取那天，今天的行不在里面（否则图表永远缺今天，
    // 「今天」高亮/逐年序列都要今年行）。含今天则直接用；缺则只增量拉 end+1..今天 一小块。
    // 「今天」补拉：判定看【times 实际末尾】而非 window.end（后者只是拉取那天的标记，
    // API 按城市当地日历返回，当天数据未发布时实际末尾会短于标记——曾因此漏今天）。
    const todayStr = fmtDate(new Date());
    const lastDay = cached.times.length ? cached.times[cached.times.length - 1] : '';
    if (lastDay >= todayStr) return cached;
    try {
      const from = lastDay ? fmtDate(addDays(parseLocalDate(lastDay), 1)) : todayStr;
      const extra = await fetchChunk(lat, lon, from, todayStr);
      const d = extra.daily;
      if (d.time.length) {
        cached.times.push(...d.time);
        cached.precip.push(...d.precipitation_sum);
        cached.tmax.push(...d.temperature_2m_max);
        cached.tmin.push(...d.temperature_2m_min);
        cached.snow.push(...(d.snowfall_sum || []));
        cached.window.end = d.time[d.time.length - 1];   // 以 API 实际返回的末尾为准
        cacheSet(key, cached);   // 合并后的快照重新计时 30 天
      }
    } catch { /* 补拉失败（归档今天未入库/限流）：用旧快照，图表仅缺今天 */ }
    return cached;
  }

  const end = new Date();
  const start = addYears(end, -30);
  const chunks = [];
  for (let i = 0; i < CHUNK_COUNT; i++) {
    const s = addYears(start, i * CHUNK_YEARS);
    const nextStart = addYears(start, (i + 1) * CHUNK_YEARS);
    // 归档接口两端均含端点：最后一块截止到 end，其余块截止到下一块起点前一天，避免端点重复
    const e = nextStart >= end
      ? end
      : new Date(nextStart.getFullYear(), nextStart.getMonth(), nextStart.getDate() - 1);
    chunks.push([fmtDate(s), fmtDate(e)]);
  }
  // 6 个分块、限并发 3 + 429 重试，避免触发归档接口限流
  const results = await runLimited(
    chunks.map(([s, e]) => () => fetchChunk(lat, lon, s, e)),
    3,
  );

  const times = [], precip = [], tmax = [], tmin = [], snow = [];
  for (const r of results) {
    const d = r.daily;
    times.push(...d.time);
    precip.push(...d.precipitation_sum);
    tmax.push(...d.temperature_2m_max);
    tmin.push(...d.temperature_2m_min);
    snow.push(...(d.snowfall_sum || []));
  }
  const data = {
    // end 以数据实际末尾为准（API 按城市当地日历返回，当天未发布时短于本机今天）
    window: { start: fmtDate(start), end: times.length ? times[times.length - 1] : fmtDate(end) },
    times, precip, tmax, tmin, snow,
  };
  cacheSet(key, data);
  return data;
}

/* ---------- 空气质量（独立 API，30 分钟缓存） ---------- */
async function loadAQI(lat, lon) {
  const key = `${CACHE_PREFIX}aqi2:${roundCoord(lat)},${roundCoord(lon)}`;
  const cached = cacheGet(key, AQI_TTL);
  // 结构校验：与 loadWeather 同口径——错误响应/缺 current 的旧缓存一律视为未命中
  if (cached && cached.current) return cached;
  const params = new URLSearchParams({
    latitude: lat, longitude: lon, timezone: 'auto',
    current: 'pm2_5,pm10,ozone,nitrogen_dioxide,sulphur_dioxide,carbon_monoxide,us_aqi',
  });
  // 走 fetchApiJson：网络错误 / HTTP 非 2xx / {error:true} 一律抛错，不进缓存
  const data = await fetchApiJson(`${AQI_URL}?${params}`, 'aqi-api-err');
  cacheSet(key, data);
  return data;
}

/* ---------- AQI 评级（中文=中国 HJ 633-2012 口径，英文=US EPA 口径） ---------- */
/* 中国 AQI：各污染物浓度 → IAQI 分段线性插值，取最大值。
   断点为 24h/8h 均值口径，此处用模型即时浓度近似，结果为估算值 */
const HJ633 = {
  pm2_5:           { bps: [0, 35, 75, 115, 150, 250, 350] },
  pm10:            { bps: [0, 50, 150, 250, 350, 420, 500] },
  ozone:           { bps: [0, 100, 160, 215, 265, 800] },            // 8h 均值口径
  nitrogen_dioxide:{ bps: [0, 40, 80, 180, 280, 565, 750] },
  sulphur_dioxide: { bps: [0, 50, 150, 475, 800, 1600, 2088] },
  carbon_monoxide: { bps: [0, 2, 4, 14, 24, 36, 48], div: 1000 },    // 接口 µg/m³，断点 mg/m³
};
const IAQI_LEVELS = [0, 50, 100, 150, 200, 300, 400];

function iaqi(bps, c) {
  const n = bps.length;
  if (c == null || c < 0 || bps[1] == null) return null;
  for (let i = 1; i < n; i++) {
    if (c <= bps[i]) {
      return (IAQI_LEVELS[i] - IAQI_LEVELS[i - 1]) / (bps[i] - bps[i - 1]) * (c - bps[i - 1]) + IAQI_LEVELS[i - 1];
    }
  }
  // 超过最高断点：按最后一段斜率外推，封顶 500
  return Math.min(
    IAQI_LEVELS[n - 1] + (c - bps[n - 1]) * (IAQI_LEVELS[n - 1] - IAQI_LEVELS[n - 2]) / (bps[n - 1] - bps[n - 2]),
    500,
  );
}

/* 污染物显示名（接口字段名 -> 中/英） */
const POLLUTANT_NAMES = {
  pm2_5:            { zh: 'PM2.5',   en: 'PM2.5' },
  pm10:             { zh: 'PM10',    en: 'PM10' },
  ozone:            { zh: '臭氧',    en: 'Ozone' },
  nitrogen_dioxide: { zh: '二氧化氮', en: 'NO₂' },
  sulphur_dioxide:  { zh: '二氧化硫', en: 'SO₂' },
  carbon_monoxide:  { zh: '一氧化碳', en: 'CO' },
};

function calcChinaAqi(cur) {
  let aqi = null;
  const primary = [];
  for (const k of Object.keys(HJ633)) {
    let c = cur ? cur[k] : null;
    if (c == null) continue;
    if (HJ633[k].div) c = c / HJ633[k].div;
    const v = iaqi(HJ633[k].bps, c);
    if (v == null) continue;
    if (aqi == null || v > aqi) { aqi = v; primary.length = 0; primary.push(k); }
    else if (v === aqi) primary.push(k);   // 并列最大时国标要求全部列出
  }
  return { aqi, primary };
}

/* 等级评定：两种标准的档位边界一致（0/50/100/150/200/300），返回 {text, cls, pct, segs} */
function aqiScale(v) {
  if (v == null) return null;
  const t = LANG === 'zh'
    ? (v <= 50 ? '优' : v <= 100 ? '良' : v <= 150 ? '轻度污染' : v <= 200 ? '中度污染' : v <= 300 ? '重度污染' : '严重污染')
    : (v <= 50 ? 'Good' : v <= 100 ? 'Moderate' : v <= 150 ? 'Unhealthy (SG)' : v <= 200 ? 'Unhealthy' : v <= 300 ? 'Very Unhealthy' : 'Hazardous');
  const cls = v <= 50 ? 'lv-low' : v <= 100 ? 'lv-mid' : v <= 150 ? 'lv-high' : v <= 200 ? 'lv-severe' : 'lv-extreme';
  return {
    text: t, cls,
    pct: Math.min(v / 300, 1) * 100,
    segs: [{ to: 17, cls: 'lv-low' }, { to: 33, cls: 'lv-mid' }, { to: 50, cls: 'lv-high' }, { to: 67, cls: 'lv-severe' }, { to: 100, cls: 'lv-extreme' }],
  };
}

function renderAQI(aqiData) {
  const cur = aqiData && aqiData.current;
  let value = null, sub = '';
  if (LANG === 'zh') {
    // 中国口径：浓度重算，>50 时附首要污染物
    const cn = calcChinaAqi(cur);
    value = cn.aqi;
    sub = cn.aqi == null ? ''
      : cn.aqi > 50 ? `${t('aqi-primary')} ${cn.primary.map(k => POLLUTANT_NAMES[k][LANG === 'zh' ? 'zh' : 'en']).join(LANG === 'zh' ? '、' : ', ')}`
      : (cur && cur.pm2_5 != null ? `PM2.5 ${Math.round(cur.pm2_5)}` : '');
  } else {
    value = cur ? cur.us_aqi : null;
    sub = cur && cur.pm2_5 != null ? `PM2.5 ${Math.round(cur.pm2_5)}` : '';
  }
  const sc = aqiScale(value);
  setDetail('d-aqi', value != null ? String(Math.round(value)) : '--', sc);
  setText('d-aqi-level', sc ? `${sc.text}${sub ? ' · ' + sub : ''}` : '');

  // 点击弹详情模态（事件只绑一次，数据每次刷新）
  const elCard = document.getElementById('d-aqi-card');
  if (elCard && !elCard._aqiBound) {
    elCard._aqiBound = true;
    elCard.style.cursor = 'pointer';
    elCard.addEventListener('click', () => openAqiModal());
  }
}

/* ---------- 空气质量详情模态 ---------- */
/* 污染物单位 + 国标日均限值（用于对照展示，µg/m³；CO 为 mg/m³） */
const POLLUTANT_META = {
  pm2_5:            { unit: 'µg/m³', limit: 35 },
  pm10:             { unit: 'µg/m³', limit: 50 },
  ozone:            { unit: 'µg/m³', limit: 100 },   // 8h 均值口径
  nitrogen_dioxide: { unit: 'µg/m³', limit: 80 },
  sulphur_dioxide:  { unit: 'µg/m³', limit: 150 },
  carbon_monoxide:  { unit: 'mg/m³', limit: 4, div: 1000 },
};

function openAqiModal() {
  const cur = lastCtx.aqi && lastCtx.aqi.current;
  if (!cur) return;
  closeModal();
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.addEventListener('click', closeModal);

  const zh = LANG === 'zh';
  // 当前 AQI + 等级 + 首要污染物（中文口径）
  const cn = calcChinaAqi(cur);
  const value = zh ? cn.aqi : (cur.us_aqi != null ? cur.us_aqi : null);
  const sc = aqiScale(value);
  const primary = zh && cn.aqi != null && cn.aqi > 50
    ? `${t('aqi-primary')} ${cn.primary.map(k => POLLUTANT_NAMES[k][zh ? 'zh' : 'en']).join('、')}` : '';

  // 六污染物浓度格
  const keys = Object.keys(POLLUTANT_META);
  const concs = keys.map(k => {
    const meta = POLLUTANT_META[k];
    let v = cur[k];
    if (v == null) return `<div><i>${POLLUTANT_NAMES[k][zh ? 'zh' : 'en']}</i><b>--</b></div>`;
    if (meta.div) v = v / meta.div;
    const over = v > meta.limit;
    return `<div class="${over ? 'aq-over' : ''}"><i>${POLLUTANT_NAMES[k][zh ? 'zh' : 'en']}</i>` +
      `<b>${v < 10 ? v.toFixed(1) : Math.round(v)}</b><u>${meta.unit}</u></div>`;
  }).join('');

  // 逐污染物分档条：浓度 -> IAQI -> 档位色 + 比例条
  const bars = keys.map(k => {
    const meta = POLLUTANT_META[k];
    let v = cur[k];
    if (v == null) return '';
    if (meta.div) v = v / meta.div;
    const ia = iaqi(HJ633[k].bps, v);
    if (ia == null) return '';
    const bs = aqiScale(Math.min(ia, 400));
    const pct = Math.min(Math.max(ia / 300, 0), 1) * 100;
    return `<div class="aq-row">` +
      `<span class="aq-name">${POLLUTANT_NAMES[k][zh ? 'zh' : 'en']}</span>` +
      `<div class="aq-track"><div class="aq-fill ${bs.cls}" style="width:${pct.toFixed(0)}%"></div></div>` +
      `<span class="aq-iaqi">${Math.round(ia)}</span>` +
      `<span class="aq-grade ${bs.cls}">${bs.text}</span></div>`;
  }).join('');

  const box = document.createElement('div');
  box.className = 'modal-box';
  box.addEventListener('click', e => e.stopPropagation());
  box.innerHTML =
    `<button class="modal-close" aria-label="${t('aqi-modal-close')}">✕</button>` +
    `<h3 class="modal-title">${t('aqi-modal-title')}</h3>` +
    `<div class="pm-now">` +
    `<span class="pm-cur">${value != null ? Math.round(value) : '--'}<small> AQI</small></span>` +
    `<span class="dlevel ${sc ? sc.cls : ''}">${sc ? sc.text : ''}</span>` +
    `</div>` +
    (primary ? `<p class="pm-trend">${primary}</p>` : '') +
    `<h4 class="pm-sub">${t('aqi-modal-conc')}（${t('aqi-modal-limit')}）</h4>` +
    `<div class="aq-concs">${concs}</div>` +
    `<h4 class="pm-sub">${t('aqi-modal-bars')}</h4>` +
    `<div class="aq-rows">${bars}</div>` +
    `<p class="pm-note">${t('aqi-modal-note')}</p>`;
  box.querySelector('.modal-close').addEventListener('click', closeModal);
  overlay.appendChild(box);
  document.body.appendChild(overlay);
  document.addEventListener('keydown', closeModalOnEsc);
}

/* ---------- 今天的历史天气统计（纯函数） ---------- */
function computeExtremes(data, todayMMdd, lat) {
  const { times, precip, tmax, tmin, snow } = data;
  // 收集今天这个日期（MM-DD）的所有索引（合并后时间正序）
  const idxs = [];
  for (let i = 0; i < times.length; i++) {
    if (times[i].slice(5, 10) === todayMMdd) idxs.push(i);
  }
  // 窗口可能含 31 个（含今年今天），只取最近 30 个；不足 30 则全用
  const recent = idxs.length > 30 ? idxs.slice(idxs.length - 30) : idxs;

  let maxP = -Infinity, maxPDate = null;
  let maxT = -Infinity, maxTDate = null;
  let minT = Infinity, minTDate = null;
  let precipDays = 0, snowDays = 0;
  for (const i of recent) {
    const p = precip[i];
    if (p != null && p > 0) { precipDays++; if (p > maxP) { maxP = p; maxPDate = times[i]; } } // 今天最大降水
    const s = snow ? snow[i] : null;
    if (s != null && s > 0) snowDays++;                  // 今天有降雪
    const tx = tmax[i];
    if (tx != null && tx > maxT) { maxT = tx; maxTDate = times[i]; } // 今天最高温度
    const tn = tmin[i];
    if (tn != null && tn < minT) { minT = tn; minTDate = times[i]; } // 今天最低温度
  }
  // 冬季判断（按半球）：北半球 12/1/2 月，南半球 6/7/8 月
  const month = +todayMMdd.slice(0, 2);
  const isWinter = lat >= 0
    ? (month === 12 || month === 1 || month === 2)
    : (month >= 6 && month <= 8);
  const mk = (v, date) => date ? { value: v, date, year: +date.slice(0, 4) } : null;
  return {
    window: data.window,
    today: todayMMdd,
    rainDays: {
      isSnow: isWinter,
      count: isWinter ? snowDays : precipDays,
      total: recent.length,
    },
    maxPrecip: mk(maxP, maxPDate),
    maxTemp: mk(maxT, maxTDate),
    minTemp: mk(minT, minTDate),
  };
}

/* ---------- 渲染 ---------- */
/* ---------- 详情卡：数值 + 等级 + 分段指示条 ---------- */
const LV_COLORS = { 'lv-low': '#4ade80', 'lv-mid': '#facc15', 'lv-high': '#fb923c', 'lv-severe': '#fb7185', 'lv-extreme': '#c084fc' };

/* 各指标等级评定：返回 {text, cls, pct, segs}
   pct  = 倒三角位置（0-100）；segs = 指示条分段 [{to, cls}]，边界与实际阈值一致 */
const DETAIL_SCALES = {
  humidity: v => v == null ? null : ({
    text: v < 30 ? t('lv-dry') : v <= 60 ? t('lv-comfy') : v <= 80 ? t('lv-humid') : t('lv-veryhumid'),
    cls: v < 30 ? 'lv-mid' : v <= 60 ? 'lv-low' : v <= 80 ? 'lv-high' : 'lv-severe',
    pct: v,
    segs: [{ to: 30, cls: 'lv-mid' }, { to: 60, cls: 'lv-low' }, { to: 80, cls: 'lv-high' }, { to: 100, cls: 'lv-severe' }],
  }),
  pressure: v => v == null ? null : ({
    text: v < 1000 ? t('lv-lowp') : v <= 1025 ? t('lv-normalp') : t('lv-highp'),
    cls: v < 1000 ? 'lv-extreme' : v <= 1025 ? 'lv-low' : 'lv-high',
    pct: Math.max(0, Math.min((v - 970) / 70, 1)) * 100,
    segs: [{ to: 43, cls: 'lv-extreme' }, { to: 79, cls: 'lv-low' }, { to: 100, cls: 'lv-high' }],
  }),
  uv: v => v == null ? null : ({
    text: v < 3 ? t('uv-lv1') : v < 6 ? t('uv-lv2') : v < 8 ? t('uv-lv3') : v < 11 ? t('uv-lv4') : t('uv-lv5'),
    cls: v < 3 ? 'lv-low' : v < 6 ? 'lv-mid' : v < 8 ? 'lv-high' : v < 11 ? 'lv-severe' : 'lv-extreme',
    pct: Math.min(v / 12, 1) * 100,
    segs: [{ to: 25, cls: 'lv-low' }, { to: 50, cls: 'lv-mid' }, { to: 67, cls: 'lv-high' }, { to: 92, cls: 'lv-severe' }, { to: 100, cls: 'lv-extreme' }],
  }),
};

/* 按分段生成渐变：段间加深色分隔口 */
function barGradient(segs) {
  const stops = [];
  let prev = 0;
  segs.forEach((s, i) => {
    const to = Math.min(Math.max(s.to, prev + 1), 100);
    const c = LV_COLORS[s.cls] || LV_COLORS['lv-low'];
    if (i > 0) stops.push(`rgba(15,32,39,.7) ${prev}%, rgba(15,32,39,.7) ${prev + 1.5}%`);
    stops.push(`${c} ${i === 0 ? 0 : prev + 1.5}%, ${c} ${to}%`);
    prev = to;
  });
  return `linear-gradient(90deg, ${stops.join(', ')})`;
}

function setDetail(id, valueText, scale) {
  setText(id, valueText);
  const lvEl = document.getElementById(`${id}-level`);
  const bar = document.getElementById(`${id}-bar`);
  if (lvEl) {
    lvEl.textContent = scale ? scale.text : '';
    lvEl.className = `dlevel ${scale ? scale.cls : ''}`;
  }
  if (bar) {
    const marker = bar.querySelector('.dbar-marker');
    if (marker) marker.style.left = `${scale ? Math.max(0, Math.min(100, scale.pct)) : 0}%`;
    if (scale && scale.segs) bar.style.background = barGradient(scale.segs);
  }
}

/* ---------- 湿度仪表弧（270° 速度表样式） ---------- */
/* 极坐标 -> 屏幕坐标：0°=东，顺时针为正（y 向下） */
function polar(cx, cy, r, deg) {
  const a = deg * Math.PI / 180;
  return { x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) };
}
/* SVG 圆弧路径：从 startDeg 顺时针画到 endDeg */
function arcPath(cx, cy, r, startDeg, endDeg) {
  const s = polar(cx, cy, r, startDeg);
  const e = polar(cx, cy, r, endDeg);
  const large = (endDeg - startDeg) % 360 > 180 ? 1 : 0;
  return `M ${s.x.toFixed(2)} ${s.y.toFixed(2)} A ${r} ${r} 0 ${large} 1 ${e.x.toFixed(2)} ${e.y.toFixed(2)}`;
}
const GAUGE = { cx: 50, cy: 52, r: 36, start: 135, sweep: 270 };  // 270° 弧，缺口朝下

function renderHumidityGauge(v) {
  const el = document.getElementById('d-humidity-gauge');
  if (!el) return;
  const { cx, cy, r, start, sweep } = GAUGE;
  const pct = v == null || v < 0 ? 0 : v > 100 ? 100 : v;
  const angle = start + (pct / 100) * sweep;
  // 分段着色（阈值取自 DETAIL_SCALES.humidity，与原 dbar 一致）
  const segs = DETAIL_SCALES.humidity(50).segs;
  let prev = 0;
  const arcs = segs.map(s => {
    const a0 = start + (prev / 100) * sweep;
    const a1 = start + (Math.min(s.to, 100) / 100) * sweep;
    prev = s.to;
    const c = LV_COLORS[s.cls] || LV_COLORS['lv-low'];
    return `<path d="${arcPath(cx, cy, r, a0, a1)}" stroke="${c}" stroke-width="7" fill="none" stroke-linecap="butt"/>`;
  }).join('');
  // 指针：从圆心指向当前值，用 stroke-dashoffset 做 draw-in 动画
  const tip = polar(cx, cy, r - 5, angle);
  const len = (r - 5).toFixed(2);
  const needle =
    `<line class="gauge-needle" x1="${cx}" y1="${cy}" x2="${tip.x.toFixed(2)}" y2="${tip.y.toFixed(2)}" ` +
    `stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-dasharray="${len}" stroke-dashoffset="${len}"/>`;
  const hub = `<circle cx="${cx}" cy="${cy}" r="3.4" fill="#fff"/>`;
  const p0 = polar(cx, cy, r + 9, start);
  const p100 = polar(cx, cy, r + 9, start + sweep);
  el.innerHTML =
    `<svg viewBox="0 0 100 94" class="gauge-svg" aria-hidden="true">` +
    `<path d="${arcPath(cx, cy, r, start, start + sweep)}" stroke="rgba(255,255,255,.10)" stroke-width="7" fill="none"/>` +
    arcs + needle + hub +
    `<text x="${p0.x.toFixed(2)}" y="${p0.y.toFixed(2)}" class="gauge-tick" text-anchor="middle" dominant-baseline="middle">0</text>` +
    `<text x="${p100.x.toFixed(2)}" y="${p100.y.toFixed(2)}" class="gauge-tick" text-anchor="middle" dominant-baseline="middle">100</text>` +
    `</svg>`;
  // 下一帧触发指针 draw-in
  const needleEl = el.querySelector('.gauge-needle');
  if (needleEl) requestAnimationFrame(() => { needleEl.style.strokeDashoffset = 0; });
}

/* ---------- 太阳轨迹弧（合并日出/日落卡） ---------- */
/* 圆弧（非椭圆）：恒定曲率，左右两端不再陡峭；复用上方的 polar()/arcPath() */
const SUN = { cx: 141.5, cy: 195.5, r: 190, start: -130, end: -50 };  // start=日出(左) end=日落(右) -90°=正午(顶)，端点仰角≈40°

function renderSunArc(sunriseIso, sunsetIso, nowIso) {
  const el = document.getElementById('d-sun-arc');
  if (!el) return;
  const { cx, cy, r, start, end } = SUN;
  const sweep = end - start;                 // 80°：日出 -> 正午 -> 日落
  const toMin = iso => {
    const [h, m] = iso.split('T')[1].split(':').map(Number);
    return h * 60 + m;
  };
  const sr = toMin(sunriseIso), ss = toMin(sunsetIso);
  const span = ss - sr;
  const now = nowIso ? toMin(nowIso) : null;
  let p = 0, isDay = false;
  if (now != null && span > 0) {
    isDay = now >= sr && now <= ss;
    p = Math.max(0, Math.min((now - sr) / span, 1));
  }
  const ang = start + p * sweep;             // 沿圆弧的当前角度
  const sun = polar(cx, cy, r, ang);
  const track = arcPath(cx, cy, r, start, end);
  const prog = p > 0 ? arcPath(cx, cy, r, start, ang) : '';
  const left = polar(cx, cy, r, start);
  const right = polar(cx, cy, r, end);
  el.innerHTML =
    `<svg viewBox="0 0 283 56" class="sun-svg" aria-hidden="true">` +
    `<defs><linearGradient id="sunGrad" x1="0" y1="0" x2="1" y2="0">` +
    `<stop offset="0" stop-color="#fbbf24"/><stop offset="1" stop-color="#fb923c"/></linearGradient></defs>` +
    `<line x1="10" y1="${left.y.toFixed(2)}" x2="273" y2="${left.y.toFixed(2)}" stroke="rgba(255,255,255,.16)" stroke-width="0.8" stroke-dasharray="2 3"/>` +
    `<path d="${track}" stroke="rgba(255,255,255,.14)" stroke-width="3" fill="none" stroke-linecap="round"/>` +
    (prog ? `<path d="${prog}" stroke="url(#sunGrad)" stroke-width="3" fill="none" stroke-linecap="round"/>` : '') +
    `<circle cx="${left.x.toFixed(2)}" cy="${left.y.toFixed(2)}" r="2.4" fill="#fbbf24"/>` +
    `<circle cx="${right.x.toFixed(2)}" cy="${right.y.toFixed(2)}" r="2.4" fill="#fb923c"/>` +
    `<text x="${sun.x.toFixed(2)}" y="${sun.y.toFixed(2)}" class="sun-mark" text-anchor="middle" dominant-baseline="central">${isDay ? '☀️' : '🌙'}</text>` +
    `</svg>`;
}

/* ---------- 风向罗盘（MSN 风格：圆周刻度 + 方位字母 + 指针） ---------- */
function renderWindCompass(deg) {
  const el = document.getElementById('d-winddir-rose');
  if (!el) return;
  const cx = 50, cy = 50, r = 36;
  // 刻度：每 15° 一格，正方位（90° 倍数）加长加亮；-90° 使 0° 朝上（北）
  let ticks = '';
  for (let a = 0; a < 360; a += 15) {
    const major = a % 90 === 0;
    const p1 = polar(cx, cy, r, a - 90);
    const p2 = polar(cx, cy, r - (major ? 6 : 3.5), a - 90);
    ticks += `<line x1="${p1.x.toFixed(1)}" y1="${p1.y.toFixed(1)}" x2="${p2.x.toFixed(1)}" y2="${p2.y.toFixed(1)}" ` +
      `stroke="rgba(255,255,255,${major ? '.6' : '.22'})" stroke-width="${major ? 1.6 : 1}"/>`;
  }
  const dirs = LANG === 'zh' ? ['北', '东', '南', '西'] : ['N', 'E', 'S', 'W'];
  const labels = [0, 90, 180, 270].map((a, i) => {
    const p = polar(cx, cy, r + 7, a - 90);
    return `<text x="${p.x.toFixed(1)}" y="${p.y.toFixed(1)}" class="drose-lab" text-anchor="middle" dominant-baseline="central">${dirs[i]}</text>`;
  }).join('');
  el.innerHTML =
    `<svg viewBox="0 0 100 100" class="drose-svg" aria-hidden="true">` +
    `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="rgba(255,255,255,.15)" stroke-width="1"/>` +
    ticks + labels +
    `<g class="drose-needle">` +
    `<line x1="${cx}" y1="${cy + 16}" x2="${cx}" y2="${cy - 10}" stroke="#4ade80" stroke-width="2.5" stroke-linecap="round"/>` +
    `<polygon points="${cx - 4.5},${cy - 8} ${cx + 4.5},${cy - 8} ${cx},${cy - 22}" fill="#4ade80"/>` +
    `<circle cx="${cx}" cy="${cy}" r="3" fill="#fff"/>` +
    `</g></svg>`;
  const needle = el.querySelector('.drose-needle');
  if (needle) needle.style.transform = `rotate(${Math.round(deg) + 180}deg)`;
}

/* ---------- 月相（本地推算：基准新月 + 朔望月） ---------- */
/* 2000-01-06 18:14 UTC 基准新月，朔望月 29.530588853 天；误差 <1 天，足够八相分桶 */
const MOON = { epoch: Date.UTC(2000, 0, 6, 18, 14), synodic: 29.530588853 };
const MOON_PHASES = [
  { zh: '新月',   en: 'New Moon' },
  { zh: '娥眉月', en: 'Waxing Crescent' },
  { zh: '上弦月', en: 'First Quarter' },
  { zh: '盈凸月', en: 'Waxing Gibbous' },
  { zh: '满月',   en: 'Full Moon' },
  { zh: '亏凸月', en: 'Waning Gibbous' },
  { zh: '下弦月', en: 'Last Quarter' },
  { zh: '残月',   en: 'Waning Crescent' },
];

/* 月龄（自上次新月起的天数）与照亮比例 */
function moonAge(dateMs) {
  const days = (dateMs - MOON.epoch) / 86400000;
  return ((days % MOON.synodic) + MOON.synodic) % MOON.synodic;
}
function moonIllum(age) { return (1 - Math.cos(2 * Math.PI * age / MOON.synodic)) / 2; }

/* 农历（查表版）：2025-2027 各农历月首日（北京时区初一，即朔日）+ 月名。
   表外日期回退月龄近似（仅日名）。 */
const LUNAR_DAYS = ['初一', '初二', '初三', '初四', '初五', '初六', '初七', '初八', '初九', '初十',
  '十一', '十二', '十三', '十四', '十五', '十六', '十七', '十八', '十九', '二十',
  '廿一', '廿二', '廿三', '廿四', '廿五', '廿六', '廿七', '廿八', '廿九', '三十'];
const LUNAR_TABLE = [
  // 2025 乙巳年（闰六月）
  ['2025-01-29', '正'], ['2025-02-28', '二'], ['2025-03-29', '三'], ['2025-04-28', '四'],
  ['2025-05-27', '五'], ['2025-06-25', '六'], ['2025-07-25', '闰六'], ['2025-08-23', '七'],
  ['2025-09-22', '八'], ['2025-10-21', '九'], ['2025-11-20', '十'], ['2025-12-20', '冬'],
  // 2026 丙午年
  ['2026-01-19', '腊'], ['2026-02-17', '正'], ['2026-03-19', '二'], ['2026-04-17', '三'],
  ['2026-05-17', '四'], ['2026-06-15', '五'], ['2026-07-14', '六'], ['2026-08-13', '七'],
  ['2026-09-11', '八'], ['2026-10-10', '九'], ['2026-11-09', '十'], ['2026-12-09', '冬'],
  // 2027 丁未年
  ['2027-01-08', '腊'], ['2027-02-06', '正'], ['2027-03-08', '二'], ['2027-04-07', '三'],
  ['2027-05-06', '四'], ['2027-06-05', '五'], ['2027-07-04', '六'], ['2027-08-02', '七'],
  ['2027-09-01', '八'], ['2027-10-01', '九'], ['2027-10-30', '十'], ['2027-11-29', '冬'],
  ['2027-12-29', '腊'], ['2028-01-28', '正'],
];
function lunarLabel(dateMs) {
  let hit = null;
  for (const [d, name] of LUNAR_TABLE) {
    const ms = Date.parse(d + 'T00:00:00+08:00');   // 北京时区当日零点
    if (ms <= dateMs) hit = { ms, name };
    else break;
  }
  if (!hit) return LUNAR_DAYS[Math.round(moonAge(dateMs)) % 30] || '';   // 表外：仅日名
  const day = Math.floor((dateMs - hit.ms) / 86400000) + 1;
  return hit.name + '月' + (LUNAR_DAYS[day - 1] || LUNAR_DAYS[29]);
}

/* 月相 SVG：暗面圆盘 + 亮面路径（半圆 + 椭圆明暗界线）
   phase: 0=新月 … 0.5=满月 … 1=下次新月 */
function moonSvg(r, phase) {
  return `<svg viewBox="0 0 ${2 * r + 8} ${2 * r + 8}" class="moon-svg" aria-hidden="true">
    <circle cx="${r + 4}" cy="${r + 4}" r="${r}" fill="rgba(255,255,255,.10)"/>
    <path d="${moonLitPath(r + 4, r + 4, r, phase)}" fill="#f5f0dc"/>
    <circle cx="${r + 4}" cy="${r + 4}" r="${r}" fill="none" stroke="rgba(255,255,255,.25)" stroke-width="1"/>
  </svg>`;
}

/* 亮面路径：亮半圆 + 明暗界线（半椭圆弧）围成的区域 */
function moonLitPath(cx, cy, r, phase) {
  const waxing = phase < 0.5;
  const cosT = Math.cos(2 * Math.PI * phase);
  const rx = Math.abs(cosT) * r;
  // 亮半圆（右或左），从上端点到下端点
  const top = { x: cx, y: cy - r }, bot = { x: cx, y: cy + r };
  const halfArc = waxing
    ? `M ${top.x} ${top.y} A ${r} ${r} 0 0 1 ${bot.x} ${bot.y}`   // 右半圆（顺时针）
    : `M ${top.x} ${top.y} A ${r} ${r} 0 0 0 ${bot.x} ${bot.y}`;  // 左半圆（逆时针）
  // 明暗界线凸向：凸离亮面半圆 = 凸月（sweep=1），凸向亮面 = 月牙（sweep=0）
  const bulgeAway = waxing === (cosT < 0);
  const term = `A ${rx.toFixed(2)} ${r} 0 0 ${bulgeAway ? 1 : 0} ${top.x} ${top.y}`;
  return `${halfArc} ${term} Z`;
}

/* ---------- 气压 24h 趋势线（骤降=风雨前兆，回升=放晴） ---------- */
/* Catmull-Rom 样条 -> 三次贝塞尔路径（过点平滑，无折角） */
function smoothPath(P) {
  if (P.length < 3) return P.map((p, i) => `${i ? 'L' : 'M'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
  let d = `M ${P[0].x.toFixed(1)} ${P[0].y.toFixed(1)}`;
  for (let i = 0; i < P.length - 1; i++) {
    const p0 = P[Math.max(0, i - 1)], p1 = P[i], p2 = P[i + 1], p3 = P[Math.min(P.length - 1, i + 2)];
    const c1x = p1.x + (p2.x - p0.x) / 6, c1y = p1.y + (p2.y - p0.y) / 6;
    const c2x = p2.x - (p3.x - p1.x) / 6, c2y = p2.y - (p3.y - p1.y) / 6;
    d += ` C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  }
  return d;
}
function renderPressureTrend(c) {
  const el = document.getElementById('d-pressure-trend');
  if (!el) return;
  // hourly 与 daily 同级（data.hourly），从最近一次天气数据里取
  const h = (lastCtx.weather && lastCtx.weather.hourly) || {};
  const times = h.time || [];
  const series = h.surface_pressure || [];
  // 过去 24h：hourly 数组 = 过去+未来混排，按时间定位"<= 当前的最后整点"，往前取 24 个
  // （time 均为同格式本地 ISO 串，字典序即时间序，避免 Date.parse 时区错位）
  const nowStr = c.time || '';
  let last = -1;
  for (let i = 0; i < times.length; i++) {
    if (times[i] && times[i] <= nowStr) last = i; else if (last >= 0) break;
  }
  let pts = last >= 0 ? series.slice(Math.max(0, last - 23), last + 1).filter(v => v != null) : [];
  if (pts.length === 0) { el.innerHTML = ''; return; }
  // 当前观测值作为最新点补入（比整点更接近"现在"）
  if (c.surface_pressure != null) pts = [...pts, c.surface_pressure];
  // 未来 24h 预报：当前整点之后取 24 个有效点（虚线段）
  let fut = [];
  for (let i = last + 1; i < series.length && fut.length < 24; i++) {
    if (series[i] != null) fut.push(series[i]);
  }

  el.innerHTML = pressureChartSvg(pts, fut, { W: 210, H: 84, detailed: false });

  // ---- 副行等级 + 点击弹详情模态 ----
  const n = pts.length;
  const cur = c.surface_pressure != null ? c.surface_pressure : pts[n - 1];
  const grade = DETAIL_SCALES.pressure(cur);
  const lv = document.getElementById('d-pressure-level');
  if (lv) {
    lv.className = `dlevel ${grade ? grade.cls : ''}`;
    lv.textContent = grade ? grade.text : '';
  }
  const p3h = n >= 4 ? cur - pts[n - 4] : null;   // 24 点每小时 1 个，3h 前 = 往回数 3 个间隔

  // 供模态使用的明细：过去 24h 每小时（时间 + 值），时间为显示用 HH:MM
  const histStart = Math.max(0, last - 23);
  const histTimes = times.slice(histStart, last + 1);
  const modalData = {
    cur, grade, p3h, pts, fut,
    hours: histTimes.map((iso, i) => ({
      time: fmtTime(iso),
      v: series[histStart + i],
    })).filter(hh => hh.v != null),
    hoursIso: histTimes.slice().filter((_, i) => series[histStart + i] != null),
    // 指针交互的时间标签（历史点：HH:MM + 是否昨天；未来点直接由下标算 +Xh）
    ptLabels: histTimes.map(iso => ({
      time: fmtTime(iso),
      yesterday: iso.slice(0, 10) < (c.time || '').slice(0, 10),
    })),
  };

  const elCard = document.getElementById('d-pressure-card');
  if (elCard && !elCard._trendBound) {
    elCard._trendBound = true;
    elCard.style.cursor = 'pointer';
    elCard.addEventListener('click', () => openPressureModal(elCard._modalData));
  }
  if (elCard) elCard._modalData = modalData;
}

/* 气压趋势 SVG：卡片迷你版与模态详细版共用一套几何
   opts = { W, H, detailed } —— detailed 时加水平网格+数值刻度+极值点圆标记 */
function pressureChartSvg(pts, fut, opts) {
  const { W, H, detailed } = opts;
  while (pts.length < 2) pts = [pts[0] || 0, ...(pts.length ? pts : [])];   // 单点兜底
  const padX = detailed ? 34 : 10;    // 详细版左侧留数值刻度宽度
  const padY = 10;
  const axisH = 18;                    // 底部刻度行高
  const all = [...pts, ...fut];
  let min = Math.min(...all), max = Math.max(...all);
  const padV = Math.max((max - min) * 0.18, 0.4);
  min -= padV; max += padV;
  const xs = i => padX + (W - padX - 10) * (i / (all.length - 1));
  const ys = v => padY + (H - axisH - padY) * (1 - (v - min) / (max - min));
  const P = pts.map((v, i) => ({ x: xs(i), y: ys(v) }));
  const F = fut.map((v, i) => ({ x: xs(pts.length + i), y: ys(v) }));
  const lineHist = smoothPath(P);
  const lineFut = fut.length ? smoothPath([P[P.length - 1], ...F]) : '';
  const lastP = P[P.length - 1];

  let grid = '';
  if (detailed) {
    // 4 条水平网格线 + 左侧数值刻度（hPa，取整）
    for (let g = 0; g <= 4; g++) {
      const v = min + (max - min) * g / 4;
      const y = ys(v);
      grid += `<line x1="${padX - 4}" y1="${y.toFixed(1)}" x2="${W - 10}" y2="${y.toFixed(1)}" stroke="rgba(255,255,255,.08)" stroke-width="1"/>` +
        `<text x="${padX - 7}" y="${(y + 3.5).toFixed(1)}" class="ptrend-lab" text-anchor="end">${Math.round(v)}</text>`;
    }
  }
  // 1013 标准线（范围内才画）
  const yStd = ys(1013);
  const stdLine = yStd > padY && yStd < H - axisH
    ? `<line x1="${padX}" y1="${yStd.toFixed(1)}" x2="${W - 10}" y2="${yStd.toFixed(1)}" stroke="rgba(255,255,255,.16)" stroke-width="1" stroke-dasharray="3 4"/>` +
      (detailed ? `<text x="${W - 10}" y="${(yStd - 4).toFixed(1)}" class="ptrend-lab" text-anchor="end">1013</text>` : '')
    : '';
  const area = `${lineHist} L ${lastP.x.toFixed(1)} ${H - axisH} L ${padX} ${H - axisH} Z`;

  // 数值标注（历史段极值 + 当前值）
  // 防重叠：字宽按 ~7px/字符估；极值与"现在"水平距离 < 一字宽时跳过，
  // 距离介于 1~1.5 字宽时极值标注下移到点下方错开 y 层
  const marks = [];
  const mark = (p, txt, below) => marks.push(
    `<text x="${Math.min(Math.max(p.x, padX + 14), W - 14).toFixed(1)}" y="${(p.y + (below ? 16 : -11)).toFixed(1)}" ` +
    `class="ptrend-val" text-anchor="middle">${txt}</text>`);
  let hi = 0, lo = 0;
  if (pts.length >= 2) {
    pts.forEach((v, i) => { if (v > pts[hi]) hi = i; if (v < pts[lo]) lo = i; });
    const curTxt = String(Math.round(pts[pts.length - 1]));
    const needX = txt => txt.length * 7 / 2 + 22;   // 两标注中心最小间距（半宽×2 + 间隙）
    const place = (idx, txt, allowBelow) => {
      const dx = Math.abs(P[idx].x - lastP.x);
      if (dx >= needX(txt) || dx >= needX(curTxt)) mark(P[idx], txt, false);
      else if (allowBelow && dx >= needX(txt) * 0.55) mark(P[idx], txt, true);   // 谷底可下移错层
      // 否则跳过（当前值已标）；峰顶不许下移，避免压曲线
    };
    if (hi !== lo) place(hi, pts[hi].toFixed(1), false);
    if (hi !== lo) place(lo, pts[lo].toFixed(1), true);
    mark(lastP, curTxt);
    // 未来段极值：参照点同为"现在"，防重叠逻辑复用
    if (fut.length >= 2) {
      const PF = [lastP, ...F];   // 与曲线衔接点同序
      let fhi = 0, flo = 0;
      fut.forEach((v, i) => { if (v > fut[fhi]) fhi = i; if (v < fut[flo]) flo = i; });
      const placeF = (idx, txt, allowBelow) => {
        const dx = Math.abs(PF[idx + 1].x - lastP.x);
        if (dx >= needX(txt) || dx >= needX(curTxt)) mark(PF[idx + 1], txt, false);
        else if (allowBelow && dx >= needX(txt) * 0.55) mark(PF[idx + 1], txt, true);
      };
      if (fhi !== flo) placeF(fhi, fut[fhi].toFixed(1), false);
      if (fhi !== flo) placeF(flo, fut[flo].toFixed(1), true);
    }
  }
  // 详细版：极值点加小圆标记（历史 + 未来）
  let hiDot = null, loDot = null, fhiDot = null, floDot = null;
  if (detailed && hi !== lo) { hiDot = P[hi]; loDot = P[lo]; }
  if (detailed && fut.length >= 2) {
    let fhi = 0, flo = 0;
    fut.forEach((v, i) => { if (v > fut[fhi]) fhi = i; if (v < fut[flo]) flo = i; });
    if (fhi !== flo) { fhiDot = F[fhi]; floDot = F[flo]; }
  }
  const dots = [hiDot, loDot, fhiDot, floDot].map((p, i) =>
    p ? `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="2.2" fill="${i % 2 === 0 ? '#fb923c' : '#4ade80'}"/>` : ''
  ).join('');

  // 时间刻度
  const lab = (x, txt, anchor) =>
    `<text x="${x.toFixed(1)}" y="${H - 4}" class="ptrend-lab" text-anchor="${anchor}">${txt}</text>`;
  const midH = (padX + lastP.x) / 2;
  const midF = (lastP.x + W - 10) / 2;
  const timeLabs = fut.length
    ? lab(padX, '-24h', 'start') + (detailed ? lab(midH, '-12h', 'middle') : '') + lab(lastP.x, t('p-now'), 'middle') +
      (detailed ? lab(midF, '+12h', 'middle') : '') + lab(W - 10, '+24h', 'end')
    : lab(padX, '-24h', 'start') + lab(midH, '-12h', 'middle') + lab(lastP.x, t('p-now'), 'end');

  // 详细版：指针交互层（垂直参考线 + 高亮点 + 透明捕获矩形，初始隐藏）
  let interactive = '';
  if (detailed) {
    interactive =
      `<g class="pc-cursor" style="display:none">` +
      `<line x1="0" y1="${padY}" x2="0" y2="${H - axisH}" stroke="rgba(255,255,255,.5)" stroke-width="1" stroke-dasharray="2 2"/>` +
      `<circle cx="0" cy="0" r="3.4" fill="#fff" stroke="#a78bfa" stroke-width="1.6"/>` +
      `</g>` +
      `<rect class="pc-hit" x="${padX - 6}" y="0" width="${W - padX - 4}" height="${H - axisH + 2}" fill="transparent" style="cursor:crosshair"/>`;
  }

  return `<svg viewBox="0 0 ${W} ${H}" class="ptrend-svg${detailed ? ' ptrend-detail' : ''}" aria-hidden="true">` +
    `<defs><linearGradient id="pGrad${detailed ? 'D' : ''}" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0" stop-color="rgba(167,139,250,.30)"/><stop offset="1" stop-color="rgba(167,139,250,0)"/></linearGradient></defs>` +
    grid + stdLine +
    `<path d="${area}" fill="url(#pGrad${detailed ? 'D' : ''})"/>` +
    `<path d="${lineHist}" class="pline" fill="none" stroke="#a78bfa" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>` +
    (lineFut ? `<path d="${lineFut}" fill="none" stroke="#a78bfa" stroke-width="1.6" stroke-dasharray="4 3" opacity=".65" stroke-linejoin="round" stroke-linecap="round"/>` : '') +
    marks.join('') + dots +
    `<circle cx="${lastP.x.toFixed(1)}" cy="${lastP.y.toFixed(1)}" r="6" fill="rgba(167,139,250,.22)"/>` +
    `<circle cx="${lastP.x.toFixed(1)}" cy="${lastP.y.toFixed(1)}" r="2.8" fill="#a78bfa" stroke="#fff" stroke-width="1.2"/>` +
    timeLabs + interactive + `</svg>`;
}

/* ---------- 气压详情模态 ---------- */
function openPressureModal(data) {
  if (!data) return;
  closeModal();   // 防重复
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.addEventListener('click', closeModal);

  const values = data.hours.map(h => h.v);
  const mx = values.length ? Math.max(...values) : null;
  const mn = values.length ? Math.min(...values) : null;
  const avg = values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
  const f1 = v => v == null ? '--' : v.toFixed(1);

  const grade = data.grade;
  const dp = data.p3h != null ? Math.round(data.p3h * 10) / 10 : null;
  const dir = dp == null ? '' : dp > 0.5 ? '↑' : dp < -0.5 ? '↓' : '→';
  const dirText = dp == null ? '' : dp > 0.5 ? t('p-rising') : dp < -0.5 ? t('p-falling') : t('p-steady');

  // 指针信息行（图上方）：默认显示当前值，指向曲线时显示该时刻
  const all = [...(data.pts || []), ...(data.fut || [])];
  const nHist = (data.pts || []).length;
  const infoId = 'pm-info';
  const infoOf = i => {
    if (i == null || !all.length) return `${Math.round(data.cur)} hPa · ${t('p-now')}`;
    const v = all[i];
    let lab;
    if (i < nHist) {
      const pl = data.ptLabels[i];
      lab = `${pl.yesterday ? t('yesterday') + ' ' : ''}${pl.time}`;
    } else {
      lab = `+${i - nHist + 1}h`;
    }
    return `${v.toFixed(1)} hPa · ${lab}${i >= nHist ? ' · ' + t('p-forecast-tag') : ''}`;
  };

  const box = document.createElement('div');
  box.className = 'modal-box';
  box.addEventListener('click', e => e.stopPropagation());
  box.innerHTML =
    `<button class="modal-close" aria-label="${t('p-modal-close')}">✕</button>` +
    `<h3 class="modal-title">${t('p-modal-title')}</h3>` +
    `<div class="pm-now">` +
    `<span class="pm-cur">${Math.round(data.cur)}<small> hPa</small></span>` +
    `<span class="dlevel ${grade ? grade.cls : ''}">${grade ? grade.text : ''}</span>` +
    `</div>` +
    (dp != null ? `<p class="pm-trend">${dir} ${dirText} ${dp > 0 ? '+' : ''}${dp} hPa${t('p-trend-note')}</p>` : '') +
    (data.pts && data.pts.length >= 2 ? pressureChartSvg(data.pts, data.fut || [], { W: 300, H: 150, detailed: true }) : '') +
    `<p class="pm-info" id="${infoId}">${infoOf(null)}</p>` +
    `<h4 class="pm-sub">${t('p-modal-24h')}</h4>` +
    `<div class="pm-stats">` +
    `<div><i>${t('p-modal-max')}</i><b>${f1(mx)}</b></div>` +
    `<div><i>${t('p-modal-min')}</i><b>${f1(mn)}</b></div>` +
    `<div><i>${t('p-modal-avg')}</i><b>${f1(avg)}</b></div>` +
    `<div><i>${t('p-modal-range')}</i><b>${mx != null && mn != null ? (mx - mn).toFixed(1) : '--'}</b></div>` +
    `</div>` +
    `<p class="pm-note">${t('p-modal-note')}</p>`;
  box.querySelector('.modal-close').addEventListener('click', closeModal);
  overlay.appendChild(box);
  document.body.appendChild(overlay);
  document.addEventListener('keydown', closeModalOnEsc);

  // ---- 曲线指针交互：移动/滑动时信息行 + 参考线实时跟随 ----
  const svg = box.querySelector('.ptrend-detail');
  const cursor = svg && svg.querySelector('.pc-cursor');
  const cursorLine = cursor && cursor.querySelector('line');
  const cursorDot = cursor && cursor.querySelector('circle');
  const infoEl = box.querySelector('#' + infoId);
  const W = 300, padX = 34;
  const onPoint = evt => {
    if (!svg || !cursor || !infoEl || !all.length) return;
    const r = svg.getBoundingClientRect();
    const vx = (evt.clientX != null ? evt.clientX : (evt.touches && evt.touches[0].clientX)) - r.left;
    const unitX = vx / r.width * W;                 // 换算到 viewBox 坐标
    const ratio = (unitX - padX) / (W - padX - 10);
    const i = Math.round(Math.max(0, Math.min(1, ratio)) * (all.length - 1));
    // 该点的屏幕坐标（重新用同一几何计算）
    const x = padX + (W - padX - 10) * (i / (all.length - 1));
    let min = Math.min(...all), max = Math.max(...all);
    const padV = Math.max((max - min) * 0.18, 0.4);
    min -= padV; max += padV;
    const y = 10 + (150 - 18 - 10) * (1 - (all[i] - min) / (max - min));
    cursor.style.display = '';
    cursorLine.setAttribute('x1', x.toFixed(1)); cursorLine.setAttribute('x2', x.toFixed(1));
    cursorDot.setAttribute('cx', x.toFixed(1)); cursorDot.setAttribute('cy', y.toFixed(1));
    infoEl.textContent = infoOf(i);
    evt.preventDefault();
  };
  if (svg) {
    svg.addEventListener('mousemove', onPoint);
    svg.addEventListener('touchmove', onPoint, { passive: false });
    svg.addEventListener('mouseleave', () => {
      cursor.style.display = 'none';
      infoEl.textContent = infoOf(null);
    });
  }
}

/* ---------- 紫外线详情模态 ---------- */
/* UV 五级色带（绿/黄/橙/红/紫，与站内等级色一致） */
const UV_BANDS = [
  { to: 3,  cls: 'lv-low' }, { to: 6, cls: 'lv-mid' }, { to: 8, cls: 'lv-high' },
  { to: 11, cls: 'lv-severe' }, { to: 14, cls: 'lv-extreme' },
];

function openUvModal() {
  const w = lastCtx.weather;
  if (!w) return;
  const c = w.current, h = w.hourly || {};
  const uvHourly = h.uv_index || [];
  const times = h.time || [];
  closeModal();
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.addEventListener('click', closeModal);

  // ---- 今日曲线数据：今天 00:00 起的 uv_index（按城市当地日期过滤）----
  const todayPrefix = (c.time || '').slice(0, 10);
  let day = [], dayTimes = [];
  for (let i = 0; i < times.length; i++) {
    if (times[i] && times[i].slice(0, 10) === todayPrefix) { day.push(uvHourly[i]); dayTimes.push(times[i]); }
  }
  const f1 = v => v == null ? '--' : v.toFixed(1);

  // ---- 交互曲线（色带背景 + 白线，复用气压的交互几何思路）----
  const W = 300, H = 150, padX = 10, padY = 10, axisH = 18;
  const uvMax = 12;   // 纵轴固定 0-12（>11 极端区顶部截断）
  const xs = i => padX + (W - padX - 10) * (i / Math.max(day.length - 1, 1));
  const ys = v => padY + (H - axisH - padY) * (1 - Math.max(0, Math.min(v, uvMax)) / uvMax);
  const line = day.some(v => v != null)
    ? smoothPath(day.map((v, i) => ({ x: xs(i), y: ys(v == null ? 0 : v) }))) : '';
  // 色带背景（横向分段，透明度低不干扰曲线）
  const bands = UV_BANDS.map((b, i) => {
    const y0 = ys(i === 0 ? 0 : UV_BANDS[i - 1].to);
    const y1 = ys(Math.min(b.to, uvMax));
    return `<rect x="${padX}" y="${y1.toFixed(1)}" width="${W - padX - 10}" height="${Math.max(y0 - y1, 0).toFixed(1)}" ` +
      `fill="${LV_COLORS[b.cls]}" opacity=".16"/>`;
  }).join('');
  // 当前点
  let curX = null, curY = null;
  if (day.length) {
    // 当前小时索引：<= now 的最后整点
    let li = -1;
    for (let i = 0; i < dayTimes.length; i++) if (dayTimes[i] <= (c.time || '')) li = i;
    if (li >= 0 && day[li] != null) { curX = xs(li); curY = ys(day[li]); }
  }
  // 峰值标注
  let peakMark = '';
  if (day.some(v => v != null)) {
    let pi = 0; day.forEach((v, i) => { if (v != null && v > (day[pi] ?? -1)) pi = i; });
    peakMark = `<text x="${Math.min(Math.max(xs(pi), padX + 12), W - 12).toFixed(1)}" y="${(ys(day[pi]) - 6).toFixed(1)}" class="ptrend-val" text-anchor="middle">▲${day[pi].toFixed(1)}</text>`;
  }
  // 时间刻度（6/12/18 时）
  const tick = hr => {
    const idx = dayTimes.findIndex(tt => tt.slice(11, 13) === String(hr).padStart(2, '0'));
    if (idx < 0) return '';
    return `<text x="${xs(idx).toFixed(1)}" y="${H - 4}" class="ptrend-lab" text-anchor="middle">${hr}:00</text>`;
  };
  const infoId = 'uv-info';
  const svgStr = day.length ? (
    `<svg viewBox="0 0 ${W} ${H}" class="ptrend-svg ptrend-detail" aria-hidden="true">` +
    bands +
    `<path d="${line}" fill="none" stroke="#fff" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" opacity=".92"/>` +
    peakMark +
    (curX != null ? `<circle cx="${curX.toFixed(1)}" cy="${curY.toFixed(1)}" r="6" fill="rgba(255,255,255,.25)"/>` +
      `<circle cx="${curX.toFixed(1)}" cy="${curY.toFixed(1)}" r="2.8" fill="#fff" stroke="#fbbf24" stroke-width="1.4"/>` : '') +
    `<g class="pc-cursor" style="display:none">` +
    `<line x1="0" y1="${padY}" x2="0" y2="${H - axisH}" stroke="rgba(255,255,255,.6)" stroke-width="1" stroke-dasharray="2 2"/>` +
    `<circle cx="0" cy="0" r="3.2" fill="#fff" stroke="#fbbf24" stroke-width="1.6"/></g>` +
    `<rect class="pc-hit" x="${padX - 4}" y="0" width="${W - padX - 4}" height="${H - axisH + 2}" fill="transparent" style="cursor:crosshair"/>` +
    tick(6) + tick(12) + tick(18) +
    `</svg>`) : '';

  // ---- 7 天峰值小柱图 ----
  const daily = w.daily || {};
  const uvm = daily.uv_index_max || [];
  const days = daily.time || [];
  const maxScale = 12;
  const bars = days.map((iso, i) => {
    const v = uvm[i];
    if (v == null) return '';
    const bh = Math.max(v / maxScale, 0.02) * 56;
    const sc = DETAIL_SCALES.uv(v);
    const wd = dayRelLabel(iso, i);
    return `<div class="uv-bar"><i>${wd}</i>` +
      `<div class="uv-col" style="height:${bh.toFixed(0)}px;background:${LV_COLORS[sc.cls]}"></div>` +
      `<b>${v.toFixed(0)}</b></div>`;
  }).join('');

  // 值与等级
  const curUv = c.uv_index != null ? c.uv_index : (uvm[0] != null ? uvm[0] : null);
  const sc = DETAIL_SCALES.uv(curUv);
  const advKey = curUv == null ? null : curUv < 3 ? 'uv-adv1' : curUv < 6 ? 'uv-adv2' : curUv < 8 ? 'uv-adv3' : curUv < 11 ? 'uv-adv4' : 'uv-adv5';

  const box = document.createElement('div');
  box.className = 'modal-box';
  box.addEventListener('click', e => e.stopPropagation());
  box.innerHTML =
    `<button class="modal-close" aria-label="${t('uv-modal-close')}">✕</button>` +
    `<h3 class="modal-title">${t('uv-modal-title')}</h3>` +
    `<div class="pm-now">` +
    `<span class="pm-cur">${curUv != null ? curUv.toFixed(1) : '--'}</span>` +
    `<span class="dlevel ${sc ? sc.cls : ''}">${sc ? sc.text : ''}</span>` +
    `</div>` +
    svgStr +
    `<p class="pm-info" id="${infoId}">${t('uv-modal-today')}</p>` +
    `<h4 class="pm-sub">${t('uv-modal-week')}</h4>` +
    `<div class="uv-week">${bars}</div>` +
    (advKey ? `<h4 class="pm-sub">${t('uv-modal-advice')}</h4>` +
      `<p class="pm-note">${t(advKey)}</p>` : '') +
    `<p class="pm-note" style="margin-top:8px">${t('uv-modal-note')}</p>`;
  box.querySelector('.modal-close').addEventListener('click', closeModal);
  overlay.appendChild(box);
  document.body.appendChild(overlay);
  document.addEventListener('keydown', closeModalOnEsc);

  // ---- 指针交互（与气压详情同思路）----
  const svg = box.querySelector('.ptrend-detail');
  const cursor = svg && svg.querySelector('.pc-cursor');
  const cursorLine = cursor && cursor.querySelector('line');
  const cursorDot = cursor && cursor.querySelector('circle');
  const infoEl = box.querySelector('#' + infoId);
  const onPoint = evt => {
    if (!svg || !cursor || !infoEl || !day.length) return;
    const r = svg.getBoundingClientRect();
    const vx = (evt.clientX != null ? evt.clientX : evt.touches[0].clientX) - r.left;
    const unitX = vx / r.width * W;
    const ratio = (unitX - padX) / (W - padX - 10);
    const i = Math.round(Math.max(0, Math.min(1, ratio)) * (day.length - 1));
    if (day[i] == null) return;
    const x = xs(i), y = ys(day[i]);
    cursor.style.display = '';
    cursorLine.setAttribute('x1', x.toFixed(1)); cursorLine.setAttribute('x2', x.toFixed(1));
    cursorDot.setAttribute('cx', x.toFixed(1)); cursorDot.setAttribute('cy', y.toFixed(1));
    infoEl.textContent = `${day[i].toFixed(1)} · ${fmtTime(dayTimes[i])}`;
    evt.preventDefault();
  };
  if (svg) {
    svg.addEventListener('mousemove', onPoint);
    svg.addEventListener('touchmove', onPoint, { passive: false });
    svg.addEventListener('mouseleave', () => {
      cursor.style.display = 'none';
      infoEl.textContent = t('uv-modal-today');
    });
  }
}
/* ---------- 风力详情模态：48h 风速曲线（过去 24h 实线 + 未来 24h 虚线）+ 阵风包络 + 24h 风向分布罗盘 ---------- */
/* 图表系列色（对模态表面 #1f2d38 已过六项检查）：风速 #38bdf8 图表上用压暗档 #0e9fe6（亮度带内）、
   阵风橙 #f47230 同表双系列相邻过 CVD 检查；风向罗盘用饱和度低一档的青蓝。 */
const WIND_CHART = { speed: '#0e9fe6', gust: '#f47230' };
function openWindModal() {
  const w = lastCtx.weather;
  if (!w || !w.hourly || !w.hourly.time) return;
  const h = w.hourly, c = w.current;
  const times = h.time, spd = h.wind_speed_10m || [], dir = h.wind_direction_10m || [], gust = h.wind_gusts_10m || [];
  if (!spd.length) return;

  closeModal();
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.addEventListener('click', closeModal);

  // ---- 时间窗：过去 24h + 未来 24h（loadWeather 请求即为此形状，取整 48+ 点兜底）----
  const nowIso = c.time || '';
  let lastIdx = -1;   // <= 当前的最后整点
  for (let i = 0; i < times.length; i++) if (times[i] <= nowIso) lastIdx = i;
  const from = Math.max(0, lastIdx - 23);
  const to = Math.min(times.length - 1, from + 47);
  const xsIdx = [];
  for (let i = from; i <= to; i++) xsIdx.push(i);
  const n = xsIdx.length;

  // ---- 曲线几何（复用气压详情 300×150 的交互思路）----
  const W = 300, H = 160, padX = 34, padY = 10, axisH = 18;
  const plotW = W - padX - 10, plotH = H - padY - axisH;
  const allV = xsIdx.map(i => [spd[i], gust[i]].filter(v => v != null)).flat();
  let maxV = allV.length ? Math.max(...allV) : 10;
  const st = Math.max(1, Math.pow(10, Math.floor(Math.log10(maxV))));
  const axisTop = Math.ceil((maxV * 1.08) / st) * st;   // 顶格留 ~8% 呼吸
  maxV = axisTop;
  const xs = k => padX + plotW * (k / Math.max(n - 1, 1));
  const ys = v => padY + plotH * (1 - Math.min(v, maxV) / maxV);

  // 历史段（实线）与未来段（虚线）：now 在 lastIdx，之后为预报
  const histK = xsIdx.filter(i => i <= lastIdx);
  const futK = xsIdx.filter(i => i > lastIdx);
  const pathOf = (arr, { dashed }) => {
    if (arr.length < 2) return '';
    const d = arr.map((i, k) => (k ? ' L ' : 'M ') + xs(xsIdx.indexOf(i)).toFixed(1) + ' ' + ys(spd[i] ?? 0).toFixed(1)).join('');
    return `<path d="${d}" fill="none" stroke="${WIND_CHART.speed}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"${dashed ? ' stroke-dasharray="4 3" opacity=".7"' : ''}/>`;
  };
  // 阵风包络（细淡填充 + 顶线）：过去/未来一体，读作「每小时阵风上限」
  const gustTop = xsIdx.map(i => gust[i]).filter(v => v != null);
  let gustArea = '', gustLine = '';
  if (gustTop.length > 1) {
    const pts = xsIdx.map((i, k) => gust[i] == null ? null : { x: xs(k), y: ys(gust[i]) }).filter(Boolean);
    if (pts.length > 1) {
      const d = pts.map((p, k) => (k ? ' L ' : 'M ') + p.x.toFixed(1) + ' ' + p.y.toFixed(1)).join('');
      gustLine = `<path d="${d}" fill="none" stroke="${WIND_CHART.gust}" stroke-width="1.4" opacity=".8" stroke-linejoin="round"/>`;
      gustArea = `<path d="${d} L ${pts[pts.length - 1].x.toFixed(1)} ${(padY + plotH).toFixed(1)} L ${pts[0].x.toFixed(1)} ${(padY + plotH).toFixed(1)} Z" fill="${WIND_CHART.gust}" opacity=".08"/>`;
    }
  }

  // 网格 + y 刻度（km/h）
  let grid = '';
  const step = axisTop > 40 ? 20 : axisTop > 20 ? 10 : axisTop > 10 ? 5 : 2;
  for (let v = 0; v <= axisTop; v += step) {
    const y = ys(v);
    grid += `<line x1="${padX}" y1="${y.toFixed(1)}" x2="${W - 10}" y2="${y.toFixed(1)}" stroke="rgba(255,255,255,.08)" stroke-width="1"/>` +
      `<text x="${padX - 6}" y="${(y + 3.5).toFixed(1)}" class="ptrend-lab" text-anchor="end">${v}</text>`;
  }
  // x 刻度：-24h / now / +24h（对齐实际整点索引）
  const lab = (x, txt) => `<text x="${x.toFixed(1)}" y="${H - 4}" class="ptrend-lab" text-anchor="middle">${txt}</text>`;
  const timeLabs = lab(xs(0), '-24h') + (lastIdx >= from ? lab(xs(xsIdx.indexOf(lastIdx)), t('p-now')) : '') + lab(xs(n - 1), '+24h');
  // now 分界线
  const nowX = lastIdx >= from && lastIdx <= to ? xs(xsIdx.indexOf(lastIdx)) : null;
  const nowLine = nowX != null ? `<line x1="${nowX.toFixed(1)}" y1="${padY}" x2="${nowX.toFixed(1)}" y2="${padY + plotH}" stroke="rgba(255,255,255,.22)" stroke-width="1"/>` : '';

  // 指针交互层
  const cursor =
    `<g class="pc-cursor" style="display:none">` +
    `<line x1="0" y1="${padY}" x2="0" y2="${padY + plotH}" stroke="rgba(255,255,255,.5)" stroke-width="1" stroke-dasharray="2 2"/>` +
    `<circle cx="0" cy="0" r="3.4" fill="#fff" stroke="${WIND_CHART.speed}" stroke-width="1.6"/></g>` +
    `<rect class="pc-hit" x="${padX - 4}" y="0" width="${W - padX - 6}" height="${H - axisH + 2}" fill="transparent" style="cursor:crosshair"/>`;

  const svgStr =
    `<svg viewBox="0 0 ${W} ${H}" class="ptrend-svg ptrend-detail" id="wm-chart" aria-hidden="true">` +
    grid + gustArea + pathOf(histK, {}) + pathOf(futK, { dashed: true }) + gustLine + nowLine +
    (nowX != null && c.wind_speed_10m != null
      ? `<circle cx="${nowX.toFixed(1)}" cy="${ys(c.wind_speed_10m).toFixed(1)}" r="2.8" fill="#fff" stroke="${WIND_CHART.speed}" stroke-width="1.4"/>` : '') +
    timeLabs + cursor + `</svg>`;

  // ---- 24h 风向分布罗盘（过去 24h 每小时来向按 8 方位计数，扇形弧长占比）----
  // 标题不走 SVG 内文字（曾与底部方位标签 S 重叠），由外层 <h4> 承担
  const dirsPast = xsIdx.filter(i => i <= lastIdx).map(i => dir[i]).filter(v => v != null);
  const DIRS8 = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  const cnt = new Array(8).fill(0);
  for (const d of dirsPast) cnt[Math.round(((d % 360) / 45)) % 8]++;
  const total = dirsPast.length || 1;
  const cx = 150, cy = 68, r = 48;   // 标注在 r+11：N 顶 3.5 / S 底 133.5，均留边
  let rose = '';
  DIRS8.forEach((nm, k) => {
    const a0 = k * 45 - 90 - 22.5, a1 = a0 + 45;   // 每扇区 45°，中心对准方位角
    if (cnt[k] > 0) {
      const frac = cnt[k] / total;
      const p0 = polar(cx, cy, r, a0), p1 = polar(cx, cy, r, a1);
      rose += `<path d="M ${cx} ${cy} L ${p0.x.toFixed(1)} ${p0.y.toFixed(1)} A ${r} ${r} 0 0 1 ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} Z" fill="${WIND_CHART.speed}" opacity="${(0.25 + 0.55 * frac).toFixed(2)}"/>`;
      if (cnt[k] / total >= 0.25) {   // 只标注主导方位（选择性标注）
        const mid = polar(cx, cy, r + 11, k * 45 - 90);
        rose += `<text x="${mid.x.toFixed(1)}" y="${(mid.y + 3.5).toFixed(1)}" class="ptrend-lab" text-anchor="middle">${nm}</text>`;
      }
    }
  });
  const roseSvg =
    `<svg viewBox="0 0 300 140" class="ptrend-svg ptrend-detail" aria-hidden="true">` +
    `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="rgba(255,255,255,.16)" stroke-width="1"/>` +
    rose +
    `<circle cx="${cx}" cy="${cy}" r="2.5" fill="rgba(255,255,255,.5)"/>` +
    `</svg>`;

  // ---- 统计行 ----
  const f1 = v => v == null ? '--' : v.toFixed(1);
  // 48h 阵风最大值 + 发生时刻（「几点最大」）
  let gustMax = null, gustMaxIdx = -1;
  xsIdx.forEach(i => { if (gust[i] != null && (gustMax == null || gust[i] > gustMax)) { gustMax = gust[i]; gustMaxIdx = i; } });
  const gustMaxLvl = gustMax != null ? windLevel(gustMax) : null;
  const gustMaxTime = gustMaxIdx >= 0
    ? times[gustMaxIdx].slice(11, 16) + (gustMaxIdx > lastIdx ? ` ${t('p-forecast-tag')}` : ` ${t('today')}`)
    : '';
  const max24Txt = gustMaxIdx >= 0
    ? t('w-modal-max24').replace('{t}', gustMaxTime)
    : t('w-modal-max24').replace(', {t}', '');
  // 信息行默认内容 = 「现在」读数（悬停后被替换，离开复原）
  const nowReadout = () => {
    const i = lastIdx;
    if (i < 0) return `${t('now-tag')}`;
    const hh = times[i].slice(11, 16);
    const parts = [`${hh}`];
    if (spd[i] != null) parts.push(`${t('w-modal-speed')} ${f1(spd[i])} km/h`);
    if (gust[i] != null) parts.push(`${t('w-modal-gust')} ${f1(gust[i])} km/h`);
    if (dir[i] != null) parts.push(`${t('w-modal-dir')} ${windDirLabel(dir[i])}`);
    return `${t('now-tag')} · ${parts.join(' · ')}`;
  };

  const box = document.createElement('div');
  box.className = 'modal-box';
  box.addEventListener('click', e => e.stopPropagation());
  box.innerHTML =
    `<button class="modal-close" aria-label="${t('w-modal-close')}">✕</button>` +
    `<h3 class="modal-title">${t('w-modal-title')}</h3>` +
    `<div class="pm-now">` +
    `<span class="pm-cur">${c.wind_speed_10m != null ? Math.round(c.wind_speed_10m) : '--'}<small> km/h</small></span>` +
    `<span class="dlevel">${LANG === 'zh' ? `${windLevel(c.wind_speed_10m)} 级` : `Force ${windLevel(c.wind_speed_10m)}`}</span>` +
    `</div>` +
    (gustMax != null ? `<p class="pm-trend">${t('w-modal-gust')} <b>${f1(gustMax)} km/h</b> · ${LANG === 'zh' ? `${gustMaxLvl} 级` : `Force ${gustMaxLvl}`}${max24Txt}</p>` : '') +
    `<h4 class="pm-sub">${t('w-modal-48h')}</h4>` +
    `<div class="hm-legend wm-legend">` +
    `<span class="hm-legend-item"><i class="hm-k" style="background:${WIND_CHART.speed}"></i>${t('w-modal-speed')} km/h</span>` +
    `<span class="hm-legend-item"><i class="hm-k" style="background:${WIND_CHART.gust}"></i>${t('w-modal-gust')}</span></div>` +
    svgStr +
    `<p class="pm-info" id="wm-info">${nowReadout()}</p>` +
    `<h4 class="pm-sub">${t('w-modal-dir-24h')}</h4>` +
    roseSvg +
    `<p class="pm-note">${t('w-modal-note')}</p>`;
  box.querySelector('.modal-close').addEventListener('click', closeModal);
  overlay.appendChild(box);
  document.body.appendChild(overlay);
  document.addEventListener('keydown', closeModalOnEsc);

  // ---- 指针交互（与气压/UV 详情同思路：吸附最近整点，信息行跟随）----
  const svg = box.querySelector('#wm-chart');   // 限定到速度曲线（风向罗盘也是 ptrend-detail，勿混）
  const cursorG = svg && svg.querySelector('.pc-cursor');
  const cursorLine = cursorG && cursorG.querySelector('line');
  const cursorDot = cursorG && cursorG.querySelector('circle');
  const infoEl = box.querySelector('#wm-info');
  const onPoint = evt => {
    if (!svg || !cursorG || !infoEl || !n) return;
    const r = svg.getBoundingClientRect();
    const vx = (evt.clientX != null ? evt.clientX : (evt.touches && evt.touches[0].clientX)) - r.left;
    const k = Math.max(0, Math.min(n - 1, Math.round(vx / r.width * W >= padX ? (vx / r.width * W - padX) / plotW * (n - 1) : 0)));
    const i = xsIdx[k];
    if (spd[i] == null && gust[i] == null) return;
    const x = xs(k);
    cursorG.style.display = '';
    cursorLine.setAttribute('x1', x.toFixed(1)); cursorLine.setAttribute('x2', x.toFixed(1));
    const sv = spd[i] != null ? spd[i] : null;
    if (sv != null) { cursorDot.setAttribute('cx', x.toFixed(1)); cursorDot.setAttribute('cy', ys(sv).toFixed(1)); cursorDot.style.display = ''; }
    else cursorDot.style.display = 'none';
    const hh = times[i].slice(11, 16);
    const futTag = i > lastIdx ? ` · ${t('p-forecast-tag')}` : '';
    infoEl.textContent = `${hh}${futTag} · ${spd[i] != null ? `${t('w-modal-speed')} ${f1(spd[i])} km/h` : '--'} · ${gust[i] != null ? `${t('w-modal-gust')} ${f1(gust[i])} km/h` : '--'} · ${dir[i] != null ? `${t('w-modal-dir')} ${windDirLabel(dir[i])}` : ''}`;
    evt.preventDefault();
  };
  if (svg) {
    svg.addEventListener('mousemove', onPoint);
    svg.addEventListener('touchmove', onPoint, { passive: false });
    svg.addEventListener('mouseleave', () => { cursorG.style.display = 'none'; infoEl.textContent = nowReadout(); });
  }
}

/* ---------- 湿度详情模态：48h 相对湿度曲线（等级色带背景）+ 露点参考 + 24h 统计 ---------- */
const HUM_COLOR = '#2ea44f';   // 湿度详情卡点缀色（对模态表面 #1f2d38 过六项检查：亮度带内 + ≥3:1 对比度）
function openHumidityModal() {
  const w = lastCtx.weather;
  if (!w || !w.hourly || !w.hourly.time) return;
  const h = w.hourly, c = w.current;
  const times = h.time, rh = h.relative_humidity_2m || [], vis = h.visibility || [], dew = h.dew_point_2m || [];
  if (!rh.length) return;

  closeModal();
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.addEventListener('click', closeModal);

  // ---- 时间窗：与风力模态同口径（过去 24h + 未来 24h）----
  const nowIso = c.time || '';
  let lastIdx = -1;
  for (let i = 0; i < times.length; i++) if (times[i] <= nowIso) lastIdx = i;
  const from = Math.max(0, lastIdx - 23);
  const to = Math.min(times.length - 1, from + 47);
  const xsIdx = [];
  for (let i = from; i <= to; i++) xsIdx.push(i);
  const n = xsIdx.length;

  // ---- 48h 湿度曲线（色带背景 + 白线，复用 UV 模态的色带思路）----
  const W = 300, Hh = 160, padX = 34, padY = 10, axisH = 18;
  const plotW = W - padX - 10, plotH = Hh - padY - axisH;
  const xs = k => padX + plotW * (k / Math.max(n - 1, 1));
  const ys = v => padY + plotH * (1 - Math.max(0, Math.min(v, 100)) / 100);
  const line = xsIdx.some(i => rh[i] != null)
    ? (() => {
        let d = '', pen = false;
        xsIdx.forEach((i, k) => {
          const v = rh[i];
          if (v == null) { pen = false; return; }
          d += (pen ? ' L ' : ' M ') + xs(k).toFixed(1) + ' ' + ys(v).toFixed(1);
          pen = true;
        });
        return d.trim() ? `<path d="${d}" fill="none" stroke="#fff" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" opacity=".92"/>` : '';
      })() : '';
  // 等级色带（阈值与 DETAIL_SCALES.humidity 一致：30/60/80）
  const bands = [[0, 30, 'lv-mid'], [30, 60, 'lv-low'], [60, 80, 'lv-high'], [80, 100, 'lv-severe']].map(([a, b, cls]) => {
    const y1 = ys(b), y0 = ys(a);
    return `<rect x="${padX}" y="${y1.toFixed(1)}" width="${plotW}" height="${Math.max(y0 - y1, 0).toFixed(1)}" fill="${LV_COLORS[cls]}" opacity=".14"/>`;
  }).join('');
  // 当前点
  let curX = null, curY = null;
  if (lastIdx >= from && rh[lastIdx] != null) { curX = xs(xsIdx.indexOf(lastIdx)); curY = ys(rh[lastIdx]); }
  // 指针交互层（复用 pc-cursor 命名，绑定时用 #hm-chart 限定）
  const cursor =
    `<g class="pc-cursor" style="display:none">` +
    `<line x1="0" y1="${padY}" x2="0" y2="${padY + plotH}" stroke="rgba(255,255,255,.5)" stroke-width="1" stroke-dasharray="2 2"/>` +
    `<circle cx="0" cy="0" r="3.2" fill="#fff" stroke="${HUM_COLOR}" stroke-width="1.6"/></g>` +
    `<rect class="pc-hit" x="${padX - 4}" y="0" width="${W - padX - 6}" height="${Hh - axisH + 2}" fill="transparent" style="cursor:crosshair"/>`;
  // y 刻度 0/50/100 + x 刻度
  const lab = (x, txt) => `<text x="${x.toFixed(1)}" y="${Hh - 4}" class="ptrend-lab" text-anchor="middle">${txt}</text>`;
  const yTicks = [0, 25, 50, 75, 100].map(v =>
    `<text x="${padX - 6}" y="${(ys(v) + 3.5).toFixed(1)}" class="ptrend-lab" text-anchor="end">${v}</text>` +
    `<line x1="${padX}" y1="${ys(v).toFixed(1)}" x2="${W - 10}" y2="${ys(v).toFixed(1)}" stroke="rgba(255,255,255,.07)" stroke-width="1"/>`).join('');
  // now 分界竖线（与风力模态同款：过「现在」整点的淡色竖线）
  const nowX = lastIdx >= from && lastIdx <= to ? xs(xsIdx.indexOf(lastIdx)) : null;
  const nowLine = nowX != null ? `<line x1="${nowX.toFixed(1)}" y1="${padY}" x2="${nowX.toFixed(1)}" y2="${padY + plotH}" stroke="rgba(255,255,255,.22)" stroke-width="1"/>` : '';
  const svgStr =
    `<svg viewBox="0 0 ${W} ${Hh}" class="ptrend-svg ptrend-detail" id="hm-chart" aria-hidden="true">` +
    yTicks + bands + line + nowLine +
    (curX != null ? `<circle cx="${curX.toFixed(1)}" cy="${curY.toFixed(1)}" r="6" fill="rgba(255,255,255,.25)"/>` +
      `<circle cx="${curX.toFixed(1)}" cy="${curY.toFixed(1)}" r="2.8" fill="#fff" stroke="${HUM_COLOR}" stroke-width="1.4"/>` : '') +
    lab(xs(0), '-24h') + (lastIdx >= from ? lab(xs(xsIdx.indexOf(lastIdx)), t('p-now')) : '') + lab(xs(n - 1), '+24h') +
    cursor + `</svg>`;

  // ---- 24h 统计（过去 24h 的湿度 + 露点差 + 能见度，缺则略）----
  const past = xsIdx.filter(i => i <= lastIdx);
  const rhPast = past.map(i => rh[i]).filter(v => v != null);
  const f1 = v => v == null ? '--' : v.toFixed(1);
  // 信息行默认内容 = 「现在」读数（悬停后被替换，离开复原）
  const nowReadout = () => {
    const i = lastIdx;
    if (i < 0 || rh[i] == null) return t('now-tag');
    const hh = times[i].slice(11, 16);
    const parts = [`${hh}`, `${t('label-humidity')} ${Math.round(rh[i])}%`];
    if (dew[i] != null) parts.push(`${t('h-modal-dew')} ${f1(dew[i])}°C`);
    if (vis[i] != null) parts.push(`${t('h-modal-vis')} ${(vis[i] / 1000).toFixed(1)} km`);
    return `${t('now-tag')} · ${parts.join(' · ')}`;
  };
  const rhMax = rhPast.length ? Math.max(...rhPast) : null;
  const rhMin = rhPast.length ? Math.min(...rhPast) : null;
  const rhAvg = rhPast.length ? rhPast.reduce((a, b) => a + b, 0) / rhPast.length : null;
  // 露点差 = 气温 - 露点（过去 24h 最小值越小说明越接近饱和）
  const dewPast = past.map(i => dew[i]).filter(v => v != null);
  const tempNow = c.temperature_2m;
  const spread = (tempNow != null && dew[lastIdx] != null) ? tempNow - dew[lastIdx] : null;

  const box = document.createElement('div');
  box.className = 'modal-box';
  box.addEventListener('click', e => e.stopPropagation());
  box.innerHTML =
    `<button class="modal-close" aria-label="${t('h-modal-close')}">✕</button>` +
    `<h3 class="modal-title">${t('h-modal-title')}</h3>` +
    `<div class="pm-now">` +
    `<span class="pm-cur">${c.relative_humidity_2m != null ? Math.round(c.relative_humidity_2m) : '--'}<small> %</small></span>` +
    `<span class="dlevel ${DETAIL_SCALES.humidity(c.relative_humidity_2m).cls}">${DETAIL_SCALES.humidity(c.relative_humidity_2m).text}</span>` +
    `</div>` +
    (dew[lastIdx] != null ? `<p class="pm-trend">${t('h-modal-dew')} <b>${f1(dew[lastIdx])}°C</b>${spread != null ? ` · ${t('h-modal-dewspread')} ${f1(spread)}°C` : ''}</p>` : '') +
    `<h4 class="pm-sub">${t('h-modal-48h')}</h4>` +
    `<div class="hm-legend wm-legend">` +
    `<span class="hm-legend-item"><i class="hm-k" style="background:#fff;opacity:.92"></i>${t('label-humidity')} %</span></div>` +
    svgStr +
    `<p class="pm-info" id="hm-info">${nowReadout()}</p>` +
    `<h4 class="pm-sub">${t('h-modal-stat')}</h4>` +
    `<div class="pm-stats">` +
    `<div><i>${t('h-modal-max')}</i><b>${rhMax != null ? Math.round(rhMax) : '--'}%</b></div>` +
    `<div><i>${t('h-modal-min')}</i><b>${rhMin != null ? Math.round(rhMin) : '--'}%</b></div>` +
    `<div><i>${t('h-modal-avg')}</i><b>${rhAvg != null ? Math.round(rhAvg) : '--'}%</b></div>` +
    `<div><i>${t('h-modal-vis')}</i><b>${vis[lastIdx] != null ? (vis[lastIdx] / 1000).toFixed(1) : '--'} km</b></div>` +
    `</div>` +
    `<p class="pm-note">${t('h-modal-note')}</p>`;
  box.querySelector('.modal-close').addEventListener('click', closeModal);
  overlay.appendChild(box);
  document.body.appendChild(overlay);
  document.addEventListener('keydown', closeModalOnEsc);

  // ---- 指针交互（吸附最近整点，信息行 = 湿度 + 露点 + 能见度）----
  const svg = box.querySelector('#hm-chart');
  const cursorG = svg && svg.querySelector('.pc-cursor');
  const cursorLine = cursorG && cursorG.querySelector('line');
  const cursorDot = cursorG && cursorG.querySelector('circle');
  const infoEl = box.querySelector('#hm-info');
  const onPoint = evt => {
    if (!svg || !cursorG || !infoEl || !n) return;
    const r = svg.getBoundingClientRect();
    const vx = (evt.clientX != null ? evt.clientX : (evt.touches && evt.touches[0].clientX)) - r.left;
    const k = Math.max(0, Math.min(n - 1, Math.round((vx / r.width * W - padX) / plotW * (n - 1))));
    const i = xsIdx[k];
    if (rh[i] == null) return;
    const x = xs(k);
    cursorG.style.display = '';
    cursorLine.setAttribute('x1', x.toFixed(1)); cursorLine.setAttribute('x2', x.toFixed(1));
    cursorDot.setAttribute('cx', x.toFixed(1)); cursorDot.setAttribute('cy', ys(rh[i]).toFixed(1));
    const hh = times[i].slice(11, 16);
    const futTag = i > lastIdx ? ` · ${t('p-forecast-tag')}` : '';
    const dewTxt = dew[i] != null ? ` · ${t('h-modal-dew')} ${f1(dew[i])}°C` : '';
    const visTxt = vis[i] != null ? ` · ${t('h-modal-vis')} ${(vis[i] / 1000).toFixed(1)} km` : '';
    infoEl.textContent = `${hh}${futTag} · ${t('label-humidity')} ${Math.round(rh[i])}%${dewTxt}${visTxt}`;
    evt.preventDefault();
  };
  if (svg) {
    svg.addEventListener('mousemove', onPoint);
    svg.addEventListener('touchmove', onPoint, { passive: false });
    svg.addEventListener('mouseleave', () => { cursorG.style.display = 'none'; infoEl.textContent = nowReadout(); });
  }
}

/* ---------- 日出日落详情模态 ---------- */
/* ---------- 日出日落详情模态：24h 太阳高度曲线 + 曝暮光色带 ---------- */
/* NOAA 太阳高度角（°，地平线上为正）；四基准已校验：
   北京夏至正午 73.3° / 春分正午 49.9° / 日出时刻 ≈0° / 夏季午夜 -37.0° */
function solarAltitude(lat, lon, dateMs) {
  const rad = Math.PI / 180;
  const jd = dateMs / 86400000 + 2440587.5;
  const n = jd - 2451545.0;
  const L = (280.460 + 0.9856474 * n) % 360;
  const g = ((357.528 + 0.9856003 * n) % 360) * rad;
  const lambda = (L + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * rad;
  const eps = (23.439 - 0.0000004 * n) * rad;
  const decl = Math.asin(Math.sin(eps) * Math.sin(lambda));
  const raDeg = (((Math.atan2(Math.cos(eps) * Math.sin(lambda), Math.cos(lambda)) / rad) % 360) + 360) % 360;
  const gmst = (18.697374558 + 24.06570982441908 * (jd - 2451545.0)) % 24;
  const lst = ((gmst + lon / 15) % 24 + 24) % 24;
  let haH = lst - raDeg / 15;
  if (haH > 12) haH -= 24; if (haH < -12) haH += 24;
  const ha = haH * 15 * rad;
  const sinAlt = Math.sin(lat * rad) * Math.sin(decl) + Math.cos(lat * rad) * Math.cos(decl) * Math.cos(ha);
  return Math.asin(Math.max(-1, Math.min(1, sinAlt))) / rad;
}

/* 曙暮光分级：太阳高度区间 -> 名称/配色 */
const TWILIGHT = [
  { min: 0,   cls: 'tw-day',   icon: '☀️' },
  { min: -6,  cls: 'tw-civil', icon: '🌆' },
  { min: -12, cls: 'tw-naut',  icon: '🌆' },
  { min: -18, cls: 'tw-astro', icon: '🌌' },
  { min: -90, cls: 'tw-night', icon: '🌙' },
];
function twilightZone(alt) { return TWILIGHT.find(z => alt >= z.min) || TWILIGHT[4]; }

function openSunModal() {
  const w = lastCtx.weather;
  if (!w || !w.daily) return;
  const d = w.daily;
  const c = w.current;
  const lat = lastCtx.lat, lon = lastCtx.lon;
  closeModal();
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.addEventListener('click', closeModal);

  const srIso = d.sunrise[0], ssIso = d.sunset[0];
  const srMs = Date.parse(srIso), ssMs = Date.parse(ssIso);
  const noonMs = Math.round((srMs + ssMs) / 2);
  const fmtT = ms => new Date(ms).toLocaleTimeString(localeTag(), { hour: '2-digit', minute: '2-digit' });

  // ---- 当地"今天"的 UTC 起点：由日出串的日期 + 城市经度近似时区推 ----
  // Open-Meteo 本地时间串无偏移，用 utc_offset（若有）或 lon/15 重建绝对时刻
  const offSec = w.utc_offset_seconds != null ? w.utc_offset_seconds : Math.round(lon / 15) * 3600;
  const dayStartLocalMs = Date.parse(srIso.slice(0, 10) + 'T00:00:00Z') - offSec;   // 当地 00:00 对应的 UTC
  const altAtLocalMin = mins => solarAltitude(lat, lon, dayStartLocalMs + mins * 60000);

  // ---- 24h 高度曲线（每 20 分钟一个点）----
  const STEP = 20, NPTS = 24 * 60 / STEP;
  const W = 300, H = 160, padX = 30, padY = 10, axisH = 20;
  const altMax = 90, altMin = -70;
  const xs = i => padX + (W - padX - 10) * (i / (NPTS - 1));
  const ys = a => padY + (H - axisH - padY) * (1 - (a - altMin) / (altMax - altMin));
  const pts = [];
  for (let i = 0; i < NPTS; i++) pts.push(altAtLocalMin(i * STEP));
  const line = smoothPath(pts.map((a, i) => ({ x: xs(i), y: ys(a) })));

  // 曙暮光色带背景（横向分层，弱透明）
  const bandRects = TWILIGHT.slice(0, 4).map((z, i) => {
    const upper = i === 0 ? altMax : TWILIGHT[i - 1].min;
    const y0 = ys(upper), y1 = ys(z.min);
    return `<rect x="${padX}" y="${y1.toFixed(1)}" width="${W - padX - 10}" height="${Math.max(y0 - y1, 0).toFixed(1)}" class="${z.cls}"/>`;
  }).join('');
  // 地平线（0°）
  const yZero = ys(0);
  // 阈值时刻标签（日出/民用/海事/天文黄昏…由曲线过阈值取时刻）
  const thresholdTimes = [-6, -12, -18].map(th => {
    // 找升/降两个过阈时刻
    const crossings = [];
    for (let i = 1; i < NPTS; i++) {
      if ((pts[i - 1] > th && pts[i] <= th) || (pts[i - 1] < th && pts[i] >= th)) {
        crossings.push(Math.round((i - 0.5) * STEP));   // 当地分钟
      }
    }
    return { th, crossings };
  });

  // 当前时刻（当地分钟）
  const nowMsAbs = c.time ? Date.parse(c.time + 'Z') - offSec + Date.parse(c.time.slice(0, 10) + 'T00:00:00Z') : null;
  // 简化：current.time 也是本地串
  const nowLocalMin = c.time ? (() => {
    const [h, m] = c.time.slice(11, 16).split(':').map(Number);
    return h * 60 + m;
  })() : null;
  const curAlt = nowLocalMin != null ? altAtLocalMin(nowLocalMin) : null;
  const curZone = curAlt != null ? twilightZone(curAlt) : null;
  const curI = nowLocalMin != null ? Math.round(nowLocalMin / STEP) : null;
  const curX = curI != null && curI <= NPTS - 1 ? xs(curI) : null;
  const curY = curAlt != null ? ys(curAlt) : null;

  // 时间刻度：0/6/12/18/24
  const ticks = [0, 6, 12, 18].map(h =>
    `<text x="${xs(h * 60 / STEP).toFixed(1)}" y="${H - 6}" class="ptrend-lab" text-anchor="middle">${String(h).padStart(2, '0')}:00</text>` +
    `<line x1="${xs(h * 60 / STEP).toFixed(1)}" y1="${padY}" x2="${xs(h * 60 / STEP).toFixed(1)}" y2="${H - axisH}" stroke="rgba(255,255,255,.06)"/>`
  ).join('');

  const infoId = 'sun-info';
  const fmtMin = mins => `${String(Math.floor(mins / 60) % 24).padStart(2, '0')}:${String(Math.round(mins % 60)).padStart(2, '0')}`;
  const infoOf = i => {
    if (i == null) return '';
    const alt = pts[i];
    const z = twilightZone(alt);
    return `${alt >= 0 ? '+' : ''}${alt.toFixed(0)}° · ${fmtMin(i * STEP)} · ${z.icon}`;
  };

  const svgStr =
    `<svg viewBox="0 0 ${W} ${H}" class="ptrend-svg ptrend-detail sun-alt-svg" aria-hidden="true">` +
    bandRects +
    `<line x1="${padX}" y1="${yZero.toFixed(1)}" x2="${W - 10}" y2="${yZero.toFixed(1)}" stroke="rgba(255,255,255,.35)" stroke-width="1" stroke-dasharray="4 3"/>` +
    `<text x="${padX - 4}" y="${(yZero + 3).toFixed(1)}" class="ptrend-lab" text-anchor="end">0°</text>` +
    `<text x="${padX - 4}" y="${(ys(altMax) + 8).toFixed(1)}" class="ptrend-lab" text-anchor="end">90°</text>` +
    ticks +
    `<path d="${line}" fill="none" stroke="#fde68a" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>` +
    (curX != null && curY != null && curAlt != null ?
      `<circle cx="${curX.toFixed(1)}" cy="${curY.toFixed(1)}" r="6" fill="rgba(253,230,138,.25)"/>` +
      `<circle cx="${curX.toFixed(1)}" cy="${curY.toFixed(1)}" r="2.8" fill="#fde68a" stroke="#fff" stroke-width="1.2"/>` : '') +
    `<g class="pc-cursor" style="display:none">` +
    `<line x1="0" y1="${padY}" x2="0" y2="${H - axisH}" stroke="rgba(255,255,255,.6)" stroke-width="1" stroke-dasharray="2 2"/>` +
    `<circle cx="0" cy="0" r="3.2" fill="#fff" stroke="#fbbf24" stroke-width="1.6"/></g>` +
    `<rect class="pc-hit" x="${padX - 4}" y="0" width="${W - padX - 4}" height="${H - axisH}" fill="transparent" style="cursor:crosshair"/>` +
    `</svg>`;

  // ---- 六段天光时刻表 ----
  // 日出日落(0°) + 民用(−6) 海事(−12) 天文(−18) 黎明/黄昏
  const crossTime = (th, rising) => {
    const found = thresholdTimes.find(x => x.th === th);
    if (!found) return null;
    const arr = found.crossings;
    if (!arr.length) return null;
    // rising: 升序过阈(早晨)取小; 傍晚取大
    return rising ? Math.min(...arr) : Math.max(...arr);
  };
  const zoneRows = [
    { icon: '🌅', key: 'sun-modal-sunrise', time: fmtTime(srIso) },
    { icon: '🏙️', key: 'sun-modal-civildawn', time: crossTime(-6, true) != null ? fmtMin(crossTime(-6, true)) : '--' },
    { icon: '☀️', key: 'sun-modal-noon', time: fmtT(noonMs) },
    { icon: '🌇', key: 'sun-modal-sunset', time: fmtTime(ssIso) },
    { icon: '🌆', key: 'sun-modal-civildusk', time: crossTime(-6, false) != null ? fmtMin(crossTime(-6, false)) : '--' },
    { icon: '🌌', key: 'sun-modal-astrodusk', time: crossTime(-18, false) != null ? fmtMin(crossTime(-18, false)) : '--' },
  ];

  const box = document.createElement('div');
  box.className = 'modal-box';
  box.addEventListener('click', e => e.stopPropagation());
  box.innerHTML =
    `<button class="modal-close" aria-label="${t('sun-modal-close')}">✕</button>` +
    `<h3 class="modal-title">${t('sun-modal-title')}</h3>` +
    `<div class="pm-now">` +
    `<span class="pm-cur">${curZone ? curZone.icon + ' ' + (curAlt >= 0 ? '+' : '') + curAlt.toFixed(0) + '°' : '--'}</span>` +
    `<span class="dlevel">${curZone ? t('tw-' + curZone.cls.slice(3)) : ''}</span>` +
    `</div>` +
    svgStr +
    `<p class="pm-info" id="${infoId}">${curAlt != null ? t('sun-now') + ' ' + infoOf(curI) : ''}</p>` +
    `<h4 class="pm-sub">${t('sun-modal-segments')}</h4>` +
    `<div class="sun-seg">${zoneRows.map(r =>
      `<div class="sun-seg-row"><span>${r.icon} ${t(r.key)}</span><b>${r.time}</b></div>`).join('')}</div>` +
    `<p class="pm-note">${t('sun-modal-note')}</p>`;
  box.querySelector('.modal-close').addEventListener('click', closeModal);
  overlay.appendChild(box);
  document.body.appendChild(overlay);
  document.addEventListener('keydown', closeModalOnEsc);

  // ---- 指针交互 ----
  const svg = box.querySelector('.sun-alt-svg');
  const cursor = svg && svg.querySelector('.pc-cursor');
  const cursorLine = cursor && cursor.querySelector('line');
  const cursorDot = cursor && cursor.querySelector('circle');
  const infoEl = box.querySelector('#' + infoId);
  const onPoint = evt => {
    if (!svg || !cursor || !infoEl) return;
    const r = svg.getBoundingClientRect();
    const vx = (evt.clientX != null ? evt.clientX : evt.touches[0].clientX) - r.left;
    const unitX = vx / r.width * W;
    const ratio = (unitX - padX) / (W - padX - 10);
    const i = Math.round(Math.max(0, Math.min(1, ratio)) * (NPTS - 1));
    const x = xs(i), y = ys(pts[i]);
    cursor.style.display = '';
    cursorLine.setAttribute('x1', x.toFixed(1)); cursorLine.setAttribute('x2', x.toFixed(1));
    cursorDot.setAttribute('cx', x.toFixed(1)); cursorDot.setAttribute('cy', y.toFixed(1));
    infoEl.textContent = infoOf(i);
    evt.preventDefault();
  };
  if (svg) {
    svg.addEventListener('mousemove', onPoint);
    svg.addEventListener('touchmove', onPoint, { passive: false });
    svg.addEventListener('mouseleave', () => {
      cursor.style.display = 'none';
      infoEl.textContent = curAlt != null ? t('sun-now') + ' ' + infoOf(curI) : '';
    });
  }
}

function closeModalOnEsc(e) { if (e.key === 'Escape') closeModal(); }
function closeModal() {
  document.querySelectorAll('.modal-overlay').forEach(m => m.remove());
  document.removeEventListener('keydown', closeModalOnEsc);
}

function renderMoon(nowMs) {
  const age = moonAge(nowMs);
  const phase = age / MOON.synodic;
  const idx = Math.round(phase * 8) % 8;
  const mp = MOON_PHASES[idx];
  const pct = Math.round(moonIllum(age) * 100);
  setText('d-moon', LANG === 'zh' ? mp.zh : mp.en);
  setText('d-moon-level', `${t('moon-lit')} ${pct}%`);
  const viz = document.getElementById('d-moon-viz');
  if (viz) viz.innerHTML = moonSvg(38, phase);

  // 点击弹详情模态（事件只绑一次，时间每次刷新）
  const elCard = document.getElementById('d-moon-card');
  if (elCard && !elCard._moonBound) {
    elCard._moonBound = true;
    elCard.style.cursor = 'pointer';
    elCard.addEventListener('click', () => openMoonModal(Date.parse(lastCtx.weather.current.time)));
  }
}

/* ---------- 月相详情模态 ---------- */
/* 下一个主要相位（新月/上弦/满月/下弦）的时刻：在朔望周期内找下一个 0/.25/.5/.75 相位点 */
function nextPhaseDate(nowMs, target) {
  const age = moonAge(nowMs);
  const cur = age / MOON.synodic;
  let delta = target - cur;
  if (delta <= 0) delta += 1;   // 已过则推到下个周期
  return nowMs + delta * MOON.synodic * 86400000;
}

function openMoonModal(nowMs) {
  if (nowMs == null || Number.isNaN(nowMs)) return;
  closeModal();
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.addEventListener('click', closeModal);

  const age = moonAge(nowMs);
  const phase = age / MOON.synodic;
  const idx = Math.round(phase * 8) % 8;
  const mp = MOON_PHASES[idx];
  const pct = Math.round(moonIllum(age) * 100);
  const waxing = phase < 0.5;

  // 未来四个相位节点：四个相位各自找下一个时刻，按时间排序
  const order = [0.25, 0.5, 0.75, 0];   // 上弦/满月/下弦/新月
  const names = LANG === 'zh'
    ? ['上弦月', '满月', '下弦月', '新月']
    : ['First Quarter', 'Full Moon', 'Last Quarter', 'New Moon'];
  const upcoming = order
    .map((tp, i) => ({ name: names[i], ms: nextPhaseDate(nowMs, tp) }))
    .sort((a, b) => a.ms - b.ms);
  const nextFull = upcoming.find(u => u.name === (LANG === 'zh' ? '满月' : 'Full Moon'));
  const nextNew = upcoming.find(u => u.name === (LANG === 'zh' ? '新月' : 'New Moon'));

  const box = document.createElement('div');
  box.className = 'modal-box';
  box.addEventListener('click', e => e.stopPropagation());
  box.innerHTML =
    `<button class="modal-close" aria-label="${t('moon-modal-close')}">✕</button>` +
    `<h3 class="modal-title">${t('moon-modal-title')}</h3>` +
    `<div class="pm-now">` +
    /* 月相名是文字（数值型首值 34px 的类套文字会失衡，中英皆然），单独降档 */
    `<span class="pm-cur pm-cur-text">${LANG === 'zh' ? mp.zh : mp.en}</span>` +
    `<span class="dlevel">${t('moon-lit')} ${pct}% · ${waxing ? t('moon-modal-waxing') : t('moon-modal-waning')}</span>` +
    `</div>` +
    `<div class="moon-big">${moonSvg(56, phase)}</div>` +
    `<h4 class="pm-sub">${t('moon-modal-age')}</h4>` +
    `<div class="pm-stats">` +
    `<div><i>${t('moon-modal-age')} (${t('moon-modal-days')})</i><b>${age.toFixed(1)}</b></div>` +
    `<div><i>${t('moon-modal-cycle')}</i><b>${age.toFixed(0)}/${MOON.synodic.toFixed(1)}</b></div>` +
    `<div><i>${t('moon-lit')}</i><b>${pct}%</b></div>` +
    `<div><i>${t('moon-modal-next-full')}</i><b>${((nextFull.ms - nowMs) / 86400000).toFixed(1)}</b></div>` +
    `</div>` +
    `<h4 class="pm-sub">${t('moon-modal-upcoming')}</h4>` +
    `<div class="moon-next">${upcoming.map(u => {
      const greg = new Date(u.ms).toLocaleString(localeTag(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
      const lunar = LANG === 'zh' && lunarLabel(u.ms) ? ` <i class="moon-next-lunar">${lunarLabel(u.ms)}</i>` : '';
      return `<div class="moon-next-row"><span>${u.name}</span><b>${greg}${lunar}</b></div>`;
    }).join('')}</div>` +
    `<p class="pm-note">${t('moon-modal-note')}</p>`;
  box.querySelector('.modal-close').addEventListener('click', closeModal);
  overlay.appendChild(box);
  document.body.appendChild(overlay);
  document.addEventListener('keydown', closeModalOnEsc);
}

function renderDetails(c, d) {
  const uv = d.uv_index_max != null ? d.uv_index_max[0] : null;
  setDetail('d-humidity', `${c.relative_humidity_2m} %`, DETAIL_SCALES.humidity(c.relative_humidity_2m));
  renderHumidityGauge(c.relative_humidity_2m);
  // 点击弹湿度详情模态
  {
    const elCard = document.getElementById('d-humidity-card');
    if (elCard && !elCard._humBound) {
      elCard._humBound = true;
      elCard.style.cursor = 'pointer';
      elCard.addEventListener('click', () => openHumidityModal());
    }
  }
  // 风力合并卡：风级大字 + 风速/风向副行（罗盘箭头在下方风向段旋转）
  const wl = windLevel(c.wind_speed_10m);
  setText('d-wind', LANG === 'zh' ? `${wl} 级` : `Force ${wl}`);
  setText('d-wind-sub', `${c.wind_speed_10m} km/h · ${windDirLabel(c.wind_direction_10m)}${LANG === 'zh' ? '风' : ''}`);
  setDetail('d-pressure', `${Math.round(c.surface_pressure)} hPa`, DETAIL_SCALES.pressure(c.surface_pressure));
  renderPressureTrend(c);
  setDetail('d-uv', uv != null ? uv.toFixed(1) : '--', DETAIL_SCALES.uv(uv));
  // 副行补当前实时值（卡片主值是今日峰值，current 里另有实时 uv_index）
  {
    const curUv = c.uv_index;
    if (curUv != null && uv != null && Math.abs(curUv - uv) >= 0.05) {
      const lvEl = document.getElementById('d-uv-level');
      if (lvEl) lvEl.textContent = `${DETAIL_SCALES.uv(uv).text} · ${t('uv-now')} ${curUv.toFixed(1)}`;
    }
  }
  // 点击弹详情模态
  {
    const elCard = document.getElementById('d-uv-card');
    if (elCard && !elCard._uvBound) {
      elCard._uvBound = true;
      elCard.style.cursor = 'pointer';
      elCard.addEventListener('click', () => openUvModal());
    }
  }
  // 日出/日落（合并卡）：时间 + 昼长 + 太阳轨迹弧
  setText('d-sunrise', fmtTime(d.sunrise[0]));
  setText('d-sunset', fmtTime(d.sunset[0]));
  setText('d-daylen', `${t('daylen')} ${dayLength(d.sunrise[0], d.sunset[0])}`);
  renderSunArc(d.sunrise[0], d.sunset[0], c.time);
  // 点击弹日出日落详情模态
  {
    const elCard = document.getElementById('d-sun-card');
    if (elCard && !elCard._sunBound) {
      elCard._sunBound = true;
      elCard.style.cursor = 'pointer';
      elCard.addEventListener('click', () => openSunModal());
    }
  }
  renderMoon(Date.parse(c.time));   // 月相：城市当前时刻推算
  // 风向：MSN 风格刻度罗盘（箭头指向风吹去的方向 = 来向 + 180°）
  renderWindCompass(c.wind_direction_10m);
  // 点击弹风力详情模态
  {
    const elCard = document.getElementById('d-wind-card');
    if (elCard && !elCard._windBound) {
      elCard._windBound = true;
      elCard.style.cursor = 'pointer';
      elCard.addEventListener('click', () => openWindModal());
    }
  }
}

/* 昼长：日出-日落 */
function dayLength(sunriseIso, sunsetIso) {
  const toMin = t => {
    const [h, m] = t.split('T')[1].split(':').map(Number);
    return h * 60 + m;
  };
  const diff = toMin(sunsetIso) - toMin(sunriseIso);
  return LANG === 'zh'
    ? `${Math.floor(diff / 60)} 小时 ${String(diff % 60).padStart(2, '0')} 分`
    : `${Math.floor(diff / 60)}h ${String(diff % 60).padStart(2, '0')}m`;
}

function renderWeather(data, cityLabel) {
  const c = data.current, d = data.daily;

  // 城市名拆「主名 + 小灰字上级」，与搜索建议框一致（例：黄冈市 湖北省）
  {
    const sep = cityLabel.includes('，') ? '，' : (cityLabel.includes(', ') ? ', ' : '');
    if (sep) {
      const cut = cityLabel.lastIndexOf(sep);
      document.getElementById('city-name').innerHTML =
        escapeHtml(cityLabel.slice(0, cut)) +
        `<span class="city-region">${escapeHtml(cityLabel.slice(cut + sep.length))}</span>`;
    } else {
      setText('city-name', cityLabel);
    }
  }
  setText('current-date', new Date().toLocaleDateString(localeTag(),
    { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' }));
  setText('current-desc', wmoText(c.weather_code));
  setText('current-emoji', wmoEmoji(c.weather_code));
  setText('current-temp', `${Math.round(c.temperature_2m)}°`);
  setText('feels-like', `${t('feels-like')} ${Math.round(c.apparent_temperature)}°`);
  document.getElementById('temp-range').innerHTML =
    `<span class="t-low">${Math.round(d.temperature_2m_min[0])}°</span> ~ <span class="t-high">${Math.round(d.temperature_2m_max[0])}°</span>`;

  renderDetails(c, d);

  renderForecast(d);
  document.getElementById('current').classList.remove('skeleton');
  syncTrayWeather();   // 桌面版：刷新托盘天气图标/悬停弹窗（网页版 no-op）
}

/* ---------- 7 天预报：卡片 / 列表 双模式 ---------- */
let forecastData = null;   // 缓存最近一次预报数据，供模式切换时重绘
let forecastMode = localStorage.getItem('weather:fcMode') || 'cards';

function dayRelLabel(iso, i) {
  const date = new Date(iso + 'T00:00');
  if (i === 0) return t('today');
  if (i === 1) return t('tomorrow');
  if (i === 2 && LANG === 'zh') return t('day-after');
  return date.toLocaleDateString(localeTag(), { weekday: 'short' });
}
function dayMD(iso) {
  const d = new Date(iso + 'T00:00');
  return `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
}

function renderForecast(d) {
  forecastData = d;
  document.getElementById('fc-mode-btns').style.display = '';
  const cards = document.getElementById('forecast');
  const list = document.getElementById('forecast-list');
  cards.style.display = forecastMode === 'cards' ? '' : 'none';
  list.style.display = forecastMode === 'list' ? '' : 'none';
  // 切换按钮高亮
  document.querySelectorAll('#fc-mode-btns button').forEach(b => {
    b.classList.toggle('active', b.dataset.mode === forecastMode);
  });
  if (forecastMode === 'cards') renderForecastCards(d);
  else renderForecastList(d);
}

function renderForecastCards(d) {
  const row = document.getElementById('forecast');
  row.innerHTML = '';
  d.time.forEach((iso, i) => {
    const weekday = dayRelLabel(iso, i);
    const md = i === 0 ? '' : dayMD(iso);
    const pop = d.precipitation_probability_max[i];
    const el = document.createElement('div');
    el.className = 'fday';
    el.innerHTML =
      `<div class="fdate">${weekday}${md ? ' ' + md : ''}</div>` +
      `<div class="femoji">${wmoEmoji(d.weather_code[i])}</div>` +
      `<div class="ftemps"><span class="fhigh">${Math.round(d.temperature_2m_max[i])}°</span>` +
      ` <span class="flow">${Math.round(d.temperature_2m_min[i])}°</span></div>` +
      (pop != null ? `<div class="fpop">💧${pop}%</div>` : '');
    row.appendChild(el);
  });
}

/* 列表模式：仿墨迹 15 天预报，每行一天 */
function renderForecastList(d) {
  const list = document.getElementById('forecast-list');
  list.innerHTML = '';
  d.time.forEach((iso, i) => {
    const dir = d.wind_direction_10m_dominant != null ? windDirLabel(d.wind_direction_10m_dominant[i]) : '--';
    const spd = d.wind_speed_10m_max != null
      ? (LANG === 'zh' ? `${windLevel(d.wind_speed_10m_max[i])} 级` : `Force ${windLevel(d.wind_speed_10m_max[i])}`) : '--';
    const pop = d.precipitation_probability_max[i];
    const el = document.createElement('div');
    el.className = 'frow';
    el.innerHTML =
      `<div class="fr-left"><span class="fr-rel">${dayRelLabel(iso, i)}</span><span class="fr-date muted">${dayMD(iso)}</span></div>` +
      `<div class="fr-emoji">${wmoEmoji(d.weather_code[i])}</div>` +
      `<div class="fr-wx">${wmoText(d.weather_code[i])}${pop != null && pop > 0 ? `<span class="fr-pop">💧${pop}%</span>` : ''}</div>` +
      `<div class="fr-temps"><span class="fhigh">${Math.round(d.temperature_2m_max[i])}°</span>` +
      ` <span class="flow">${Math.round(d.temperature_2m_min[i])}°</span></div>` +
      `<div class="fr-wind muted">${dir}${LANG === 'zh' ? '风' : ''} ${spd}</div>`;
    list.appendChild(el);
  });
}

/* 模式切换 */
document.getElementById('fc-cards-btn').addEventListener('click', () => setForecastMode('cards'));
document.getElementById('fc-list-btn').addEventListener('click', () => setForecastMode('list'));
function setForecastMode(mode) {
  if (mode === forecastMode) return;
  forecastMode = mode;
  try { localStorage.setItem('weather:fcMode', mode); } catch {}
  if (forecastData) renderForecast(forecastData);
}

const EXTREME_CARDS = [
  { id: 'ext-precip', key: 'maxPrecip', unit: 'mm' },
  { id: 'ext-hot',    key: 'maxTemp',   unit: '°C' },
  { id: 'ext-cold',   key: 'minTemp',   unit: '°C' },
];
const ALL_EXT_IDS = ['ext-raindays', 'ext-precip', 'ext-hot', 'ext-cold'];

function renderRainDays(rd) {
  const el = document.getElementById('ext-raindays');
  el.classList.remove('loading');
  if (!rd || rd.total === 0) {
    el.querySelector('.ext-value').textContent = t('no-data');
    el.querySelector('.ext-year').textContent = '';
    el.querySelector('.ext-date').textContent = '';
    return;
  }
  el.querySelector('.ext-emoji').textContent = rd.isSnow ? '❄️' : '🌧️';
  el.querySelector('.ext-label').textContent = t(rd.isSnow ? 'ext-label-snowdays' : 'ext-label-raindays');
  el.querySelector('.ext-value').textContent = `${rd.count} / ${rd.total}`;
  el.querySelector('.ext-year').textContent = t(rd.isSnow ? 'ext-snow-sub' : 'ext-rain-sub');
  el.querySelector('.ext-date').textContent = t('ext-onthisdate');
}

function renderExtremes(data, cityLabel) {
  setText('extremes-window', LANG === 'zh'
    ? `${cityLabel} · 过去 30 年今日历史（${data.window.start} 至 ${data.window.end}）`
    : `${cityLabel} · History on this date, past 30 years (${data.window.start} to ${data.window.end})`);
  renderRainDays(data.rainDays);
  for (const id of ALL_EXT_IDS) document.getElementById(id).classList.add('ext-ready');
  for (const card of EXTREME_CARDS) {
    const el = document.getElementById(card.id);
    el.classList.remove('loading');
    const ex = data[card.key];
    el.querySelector('.ext-value').textContent = ex ? `${ex.value} ${card.unit}` : t('no-data');
    el.querySelector('.ext-year').textContent = ex ? `${ex.year}${t('year-suffix')}` : '';
    el.querySelector('.ext-date').textContent = ex ? formatDateZh(ex.date) : '';
  }
}

function showExtremesLoading() {
  for (const id of ALL_EXT_IDS) {
    const el = document.getElementById(id);
    el.classList.add('loading');
    el.classList.remove('ext-ready');
    el.querySelector('.ext-value').textContent = '';
    el.querySelector('.ext-year').textContent = '';
    el.querySelector('.ext-date').textContent = '';
  }
  setText('extremes-window', t('ext-loading'));
}

function showExtremesError(msg) {
  setText('extremes-window', msg);
  for (const id of ALL_EXT_IDS) {
    document.getElementById(id).classList.remove('loading');
    document.getElementById(id).classList.remove('ext-ready');
  }
}

/* ---------- 逐年当日历史图表（点极值卡弹详情模态） ---------- */
/* 图表系列色（已对模态表面 #1f2d38 过六项检查：亮度带/彩度/CVD 分离/对比度全过）：
   降水 #0ea5e9 · 高温 #ef4460 · 低温 #0aabc8。与卡片文字色 (--hot 等) 是两套体系，
   卡片色服务于文字强调，图表色服务于数据标记（文字一律用文本色，不穿系列色）。 */
const HM_COLORS = { rain: '#0ea5e9', hot: '#ef4460', cold: '#0aabc8' };
const HM_SURFACE = '#1f2d38';   // 模态表面色（标记表面缝隙/描边圈用）

/* 逐年「这一天」序列：统计口径 = 最近 30 个完整年份（不含今年；极值/均值均为纯历史）。
   todayRow（今年今天，含今年且非缺测才有）单独返回，图表右侧作「今天」参考列，不参与统计。 */
function yearlySeries(hist, todayMMdd) {
  const idxs = [];
  for (let i = 0; i < hist.times.length; i++) {
    if (hist.times[i].slice(5, 10) === todayMMdd) idxs.push(i);
  }
  const nowYear = new Date().getFullYear();
  const thisYearIdx = idxs.findIndex(i => +hist.times[i].slice(0, 4) === nowYear);
  const histIdxs = thisYearIdx >= 0 ? idxs.slice(0, thisYearIdx) : idxs;   // 今年之前的历史年份
  const recent = histIdxs.length > 30 ? histIdxs.slice(histIdxs.length - 30) : histIdxs;
  const mk = i => ({
    year: +hist.times[i].slice(0, 4),
    rain: hist.precip[i],
    snow: hist.snow ? hist.snow[i] : null,
    tmax: hist.tmax[i],
    tmin: hist.tmin[i],
  });
  const years = recent.map(mk);
  const todayRow = thisYearIdx >= 0 ? mk(idxs[thisYearIdx]) : null;
  return { years, todayRow };
}

/* 轴最大值取整到 1/2/5×10^k 量级，避免顶格 */
function niceCeil(v) {
  if (!(v > 0)) return 1;
  const step = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 2, 5, 10]) if (v <= m * step) return m * step;
  return 10 * step;
}
/* 轴刻度步长取整到 1/2/5×10^k */
function niceStep(v) {
  if (!(v > 0)) return 1;
  const step = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 2, 5, 10]) if (v <= m * step) return m * step;
  return 10 * step;
}

/* 逐年降水柱状图（30 年主体 + 右端「今天」参考列）。
   wetMode=true（来自降水天数卡）时：仅降水(雨或雪)年份着色，干旱年份灰刻度贴基线；
   有降雪的年份柱顶加 ❄ 标记（字形做第二编码，不引入第二色）。
   todayRow 存在时右端加一列（柱白描边 +「今天」标签），不参与极值/轴范围统计口径。 */
function histPrecipSvg(years, wetMode, todayRow) {
  const W = 440, H = 250, padL = 34, padR = 12, padT = 26, axisH = 20;
  const plotW = W - padL - padR, plotH = H - padT - axisH;
  const n = years.length;
  const hasToday = !!todayRow;
  const cols = n + (hasToday ? 1 : 0);   // 总列数（含今天参考列）
  const maxV = niceCeil(Math.max(0.5, ...years.map(y => y.rain || 0), ...(hasToday ? [todayRow.rain || 0] : [])));
  const y0 = padT + plotH;
  const ys = v => y0 - plotH * (v / maxV);
  const slot = plotW / cols;
  const bw = Math.max(2, Math.min(slot - 2, 24));   // 柱宽 ≤24px，邻柱留 2px 表面缝隙
  const xc = i => padL + slot * (i + 0.5);

  let grid = '';
  for (let g = 0; g <= 4; g++) {
    const v = maxV * g / 4, y = ys(v);
    const lab = maxV < 10 ? Math.round(v * 10) / 10 : Math.round(v);
    grid += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="rgba(255,255,255,.08)" stroke-width="1"/>` +
      `<text x="${padL - 6}" y="${(y + 3.5).toFixed(1)}" class="hmv-lab" text-anchor="end">${lab}</text>`;
  }

  const barOf = (y, i, today) => {
    const x = xc(i) - bw / 2;
    const v = y.rain || 0;
    const wet = v > 0 || (y.snow != null && y.snow > 0);
    const edge = today ? ` stroke="#fff" stroke-width="1.6"` : '';
    if (v > 0) {
      const h = Math.max(plotH * v / maxV, 2.5), yt = y0 - h, r = Math.min(3, bw / 2, h);
      return `<path class="hm-bar${today ? ' hm-today' : ''}" data-i="${i}" fill="${HM_COLORS.rain}"${edge} d="` +
        `M ${x.toFixed(1)} ${y0} L ${x.toFixed(1)} ${(yt + r).toFixed(1)} Q ${x.toFixed(1)} ${yt.toFixed(1)} ${(x + r).toFixed(1)} ${yt.toFixed(1)} ` +
        `L ${(x + bw - r).toFixed(1)} ${yt.toFixed(1)} Q ${(x + bw).toFixed(1)} ${yt.toFixed(1)} ${(x + bw).toFixed(1)} ${(yt + r).toFixed(1)} ` +
        `L ${(x + bw).toFixed(1)} ${y0} Z"/>`;
    }
    if (wet && wetMode) {
      return `<rect class="hm-bar${today ? ' hm-today' : ''}" data-i="${i}" x="${x.toFixed(1)}" y="${(y0 - 4).toFixed(1)}" width="${bw.toFixed(1)}" height="4" fill="${HM_COLORS.rain}"${edge} opacity=".55"/>`;
    }
    return `<rect class="hm-bar${today ? ' hm-today' : ''}" data-i="${i}" x="${x.toFixed(1)}" y="${(y0 - 2.5).toFixed(1)}" width="${bw.toFixed(1)}" height="2.5" fill="rgba(255,255,255,.16)"${today ? ' stroke="#fff" stroke-width="1.2"' : ''}/>`;
  };

  let bars = '', snows = '';
  years.forEach((y, i) => {
    bars += barOf(y, i, false);
    const v = y.rain || 0;
    if (y.snow != null && y.snow > 0) {
      snows += `<text x="${xc(i).toFixed(1)}" y="${(Math.min(ys(v), y0 - 4) - 5).toFixed(1)}" class="hmv-snow" text-anchor="middle">❄</text>`;
    }
  });

  // 最大柱（选择性标注的极值；仅统计 30 年，今天列不参与）
  let hi = -1, hiV = 0;
  years.forEach((y, i) => { if ((y.rain || 0) > hiV) { hiV = y.rain || 0; hi = i; } });
  const hiSnow = hi >= 0 && years[hi].snow != null && years[hi].snow > 0;
  const labels = (hi >= 0 && hiV > 0 && !wetMode)
    ? `<text x="${xc(hi).toFixed(1)}" y="${(ys(hiV) - 6 - (hiSnow ? 12 : 0)).toFixed(1)}" class="hmv-val" text-anchor="middle">${Math.round(hiV * 10) / 10} mm</text>` : '';

  // 「今天」参考列：白描边柱 + 顶部标签 + 数值（若有降水）；淡背景列见 todayBg（最底层）
  let todayMark = '';
  if (hasToday) {
    const ti = n;   // 第 n+1 列
    bars += barOf(todayRow, ti, true);
    const v = todayRow.rain || 0;
    const snowUp = todayRow.snow != null && todayRow.snow > 0 ? 12 : 0;
    if (v > 0) {
      const val = Math.round(v * 10) / 10;
      todayMark = `<text x="${xc(ti).toFixed(1)}" y="${(Math.min(ys(v), y0 - 4) - 5 - 4 - snowUp).toFixed(1)}" class="hmv-val" text-anchor="middle">${val} mm</text>`;
    }
    // 「今天」标签放数值上方（无降水时直接在柱顶上方）
    const valH = v > 0 ? 12 : 0;
    const labelY = Math.max(Math.min(ys(v), y0 - 4) - 5 - 4 - snowUp - valH - 12, 9);
    todayMark += `<text x="${xc(ti).toFixed(1)}" y="${labelY.toFixed(1)}" class="hmv-today" text-anchor="middle">${t('today-tag')}</text>`;
    if (todayRow.snow != null && todayRow.snow > 0) {
      snows += `<text x="${xc(ti).toFixed(1)}" y="${(Math.min(ys(v), y0 - 4) - 5).toFixed(1)}" class="hmv-snow" text-anchor="middle">❄</text>`;
    }
  }

  // 年份刻度：首、末年 + 约每 5 年（今天列刻度写「今天」不在年份行重复）
  const k = n > 20 ? 5 : Math.max(1, Math.ceil(n / 6));
  let ticks = '';
  years.forEach((y, i) => {
    if (i === 0 || i === n - 1 || i % k === 0) {
      ticks += `<text x="${xc(i).toFixed(1)}" y="${H - 5}" class="hmv-lab" text-anchor="middle">${y.year}</text>`;
    }
  });

  // 今天淡背景列挪到最底层（柱子之外的列区可见）
  const todayBg = hasToday
    ? `<rect x="${(xc(n) - slot * 0.38).toFixed(1)}" y="${padT}" width="${(slot * 0.76).toFixed(1)}" height="${plotH}" fill="rgba(255,255,255,.05)" rx="3"/>` : '';
  const svg = `<svg viewBox="0 0 ${W} ${H}" class="hm-svg" tabindex="0">${grid}${todayBg}${bars}${snows}${labels}${todayMark}${ticks}</svg>`;
  return { svg, geo: { W, padL, slot, n: cols } };
}

/* 逐年温度双系列折线（最高/最低），focus='hot'|'cold' 高亮对应系列极值点。
   缺测年份断线不插值；标记 8px+2px 表面描边圈。
   todayRow 存在时右端「今天」参考列：两点白圈（焦点系列标数值），不连入历史折线、
   不参与极值/轴范围统计口径。 */
function histTempSvg(years, focus, todayRow) {
  const W = 440, H = 270, padL = 34, padR = 12, padT = 24, axisH = 20;
  const plotW = W - padL - padR, plotH = H - padT - axisH;
  const n = years.length;
  const hasToday = !!todayRow;
  const cols = n + (hasToday ? 1 : 0);
  // 轴范围：今天两点必须落在轴内（参考列出界就没意义了），但不改变 30 年统计口径
  const todayTemps = hasToday ? [todayRow.tmax, todayRow.tmin].filter(v => v != null) : [];
  const temps = years.flatMap(y => [y.tmax, y.tmin].filter(v => v != null));
  const allTemps = [...temps, ...todayTemps];
  let min = allTemps.length ? Math.min(...allTemps) : 0, max = allTemps.length ? Math.max(...allTemps) : 1;
  const pad = Math.max((max - min) * 0.12, 1);
  min -= pad; max += pad;
  const ys = v => padT + plotH * (1 - (v - min) / (max - min));
  const slot = plotW / cols;
  const xc = i => padL + slot * (i + 0.5);

  // 网格 + 刻度：步长取整，从下限向上取整步数铺满
  let grid = '';
  const st = niceStep((max - min) / 4);
  for (let v = Math.ceil(min / st) * st; v <= max + 1e-9; v += st) {
    const y = ys(v);
    grid += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="rgba(255,255,255,.08)" stroke-width="1"/>` +
      `<text x="${padL - 6}" y="${(y + 3.5).toFixed(1)}" class="hmv-lab" text-anchor="end">${Math.round(v)}</text>`;
  }

  // 折线（缺测处断笔，不插值；仅 30 年，今天列不连入）
  const lineOf = (vals, color) => {
    let d = '', pen = false;
    vals.forEach((v, i) => {
      if (v == null) { pen = false; return; }
      d += (pen ? ` L ` : ` M `) + xc(i).toFixed(1) + ' ' + ys(v).toFixed(1);
      pen = true;
    });
    return d.trim()
      ? `<path d="${d}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>` : '';
  };
  // 标记（≥8px 圆 + 2px 表面描边圈）
  const dots = (vals, color) => vals.map((v, i) => v == null ? '' :
    `<circle cx="${xc(i).toFixed(1)}" cy="${ys(v).toFixed(1)}" r="4" fill="${color}" stroke="${HM_SURFACE}" stroke-width="2"/>`).join('');

  // focus 极值点：放大标记 + 光环 + 数值直接标注（仅 30 年，今天列不参与）
  let fIdx = -1, fVal = null;
  years.forEach((y, i) => {
    const v = focus === 'hot' ? y.tmax : y.tmin;
    if (v == null) return;
    if (fVal == null || (focus === 'hot' ? v > fVal : v < fVal)) { fVal = v; fIdx = i; }
  });
  const fColor = focus === 'hot' ? HM_COLORS.hot : HM_COLORS.cold;
  const emph = fIdx >= 0
    ? `<circle cx="${xc(fIdx).toFixed(1)}" cy="${ys(fVal).toFixed(1)}" r="9" fill="${fColor}" opacity=".18"/>` +
      `<circle cx="${xc(fIdx).toFixed(1)}" cy="${ys(fVal).toFixed(1)}" r="5" fill="${fColor}" stroke="${HM_SURFACE}" stroke-width="2"/>` +
      `<text x="${xc(fIdx).toFixed(1)}" y="${(ys(fVal) - 10).toFixed(1)}" class="hmv-val" text-anchor="middle">${Math.round(fVal * 10) / 10}°C</text>`
    : '';

  // 「今天」参考列：温度杆（顶红底青渐变细杆 = 今日高低温区间）+ 端点数值；淡背景列（最底层）见 todayBg
  let todayMark = '';
  if (hasToday) {
    const ti = n;
    const tx = xc(ti);
    const yT = todayRow.tmax == null ? null : ys(todayRow.tmax);
    const yB = todayRow.tmin == null ? null : ys(todayRow.tmin);
    if (yT != null && yB != null) {
      // 温度杆：上红下青的垂直渐变细杆（高低端点即今日高低温）
      const gid = 'hmTodayGrad';
      todayMark += `<defs><linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1">` +
        `<stop offset="0" stop-color="${HM_COLORS.hot}"/><stop offset="1" stop-color="${HM_COLORS.cold}"/></linearGradient></defs>` +
        `<rect x="${(tx - 1.6).toFixed(1)}" y="${yT.toFixed(1)}" width="3.2" height="${Math.max(yB - yT, 3).toFixed(1)}" fill="url(#${gid})" rx="1.6"/>` +
        // 杆两端小圆帽（红/青），与折线点同体量但白描边突出
        `<circle cx="${tx.toFixed(1)}" cy="${yT.toFixed(1)}" r="4.5" fill="${HM_COLORS.hot}" stroke="#fff" stroke-width="1.8"/>` +
        `<circle cx="${tx.toFixed(1)}" cy="${yB.toFixed(1)}" r="4.5" fill="${HM_COLORS.cold}" stroke="#fff" stroke-width="1.8"/>`;
      // 数值：杆顶上方/杆底下方（今日高/低），焦点系列的那个加重
      const valTxt = (v, y, strong) => v == null ? '' :
        `<text x="${tx.toFixed(1)}" y="${y.toFixed(1)}" class="hmv-val${strong ? ' hmv-val-strong' : ''}" text-anchor="middle">${Math.round(v * 10) / 10}°C</text>`;
      const strongTop = focus === 'hot', strongBot = focus === 'cold';
      todayMark += valTxt(todayRow.tmax, yT - 9, strongTop) + valTxt(todayRow.tmin, Math.min(yB + 14, padT + plotH - 2), strongBot);
    }
    todayMark += `<text x="${tx.toFixed(1)}" y="${padT - 8}" class="hmv-today" text-anchor="middle">${t('today-tag')}</text>`;
  }

  // 年份刻度
  const k = n > 20 ? 5 : Math.max(1, Math.ceil(n / 6));
  let ticks = '';
  years.forEach((y, i) => {
    if (i === 0 || i === n - 1 || i % k === 0) {
      ticks += `<text x="${xc(i).toFixed(1)}" y="${H - 5}" class="hmv-lab" text-anchor="middle">${y.year}</text>`;
    }
  });

  // 指针交互层（垂直参考线 + 两个系列高亮点，初始隐藏）
  const cursor =
    `<g class="hm-cursor" style="display:none">` +
    `<line x1="0" y1="${padT}" x2="0" y2="${padT + plotH}" stroke="rgba(255,255,255,.5)" stroke-width="1" stroke-dasharray="2 2"/>` +
    `<circle class="hm-cur-hot" cx="0" cy="0" r="5" fill="${HM_COLORS.hot}" stroke="${HM_SURFACE}" stroke-width="2"/>` +
    `<circle class="hm-cur-cold" cx="0" cy="0" r="5" fill="${HM_COLORS.cold}" stroke="${HM_SURFACE}" stroke-width="2"/>` +
    `</g>`;

  // 今天淡背景列（最底层，杆之外的列区可见）
  const todayBg = hasToday
    ? `<rect x="${(xc(n) - slot * 0.38).toFixed(1)}" y="${padT}" width="${(slot * 0.76).toFixed(1)}" height="${plotH}" fill="rgba(255,255,255,.05)" rx="3"/>` : '';
  const svg = `<svg viewBox="0 0 ${W} ${H}" class="hm-svg" tabindex="0">` +
    grid + todayBg + lineOf(years.map(y => y.tmax), HM_COLORS.hot) + lineOf(years.map(y => y.tmin), HM_COLORS.cold) +
    dots(years.map(y => y.tmax), HM_COLORS.hot) + dots(years.map(y => y.tmin), HM_COLORS.cold) +
    emph + todayMark + ticks + cursor + `</svg>`;
  return { svg, geo: { W, padL, slot, n: cols, padT, plotH, min, max } };
}

/* ---------- 逐年历史详情模态 ---------- */
/* kind: 'raindays' | 'precip' | 'hot' | 'cold' —— 来源卡决定强调哪一侧的故事 */
function openHistModal(kind) {
  const { hist, extremes } = lastCtx;
  if (!hist || !extremes) return;      // 数据未就绪（加载中/失败）时不响应
  const { years, todayRow } = yearlySeries(hist, extremes.today);
  if (!years.length) return;
  const n = years.length;                     // 30 年主体（统计口径）
  const cols = n + (todayRow ? 1 : 0);        // 含今天参考列
  const isTemp = kind === 'hot' || kind === 'cold';

  closeModal();   // 防重复
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.addEventListener('click', closeModal);

  // ---- 统计行（随来源卡变化的那个故事）----
  let stat = '', defIdx = n - 1;
  if (kind === 'raindays') {
    const wet = years.filter(y => (y.rain || 0) > 0 || (y.snow || 0) > 0).length;
    stat = `${wet} / ${n} ${t('hm-years-wet')}`;
  } else if (kind === 'precip') {
    let hi = -1, hiV = 0;
    years.forEach((y, i) => { if ((y.rain || 0) > hiV) { hiV = y.rain || 0; hi = i; } });
    stat = hi >= 0 && hiV > 0
      ? `${t('ext-label-precip')} ${Math.round(hiV * 10) / 10} mm · ${years[hi].year}${LANG === 'zh' ? ' 年' : ''}` : t('no-data');
    if (hi >= 0) defIdx = hi;
  } else if (kind === 'hot') {
    let hi = -1, hiV = null;
    years.forEach((y, i) => { if (y.tmax != null && (hiV == null || y.tmax > hiV)) { hiV = y.tmax; hi = i; } });
    stat = hiV != null ? `${t('hm-hottest')} ${Math.round(hiV * 10) / 10}°C · ${years[hi].year}${LANG === 'zh' ? ' 年' : ''}` : t('no-data');
    if (hi >= 0) defIdx = hi;
  } else {
    let lo = -1, loV = null;
    years.forEach((y, i) => { if (y.tmin != null && (loV == null || y.tmin < loV)) { loV = y.tmin; lo = i; } });
    stat = loV != null ? `${t('hm-coldest')} ${Math.round(loV * 10) / 10}°C · ${years[lo].year}${LANG === 'zh' ? ' 年' : ''}` : t('no-data');
    if (lo >= 0) defIdx = lo;
  }

  const sub = LANG === 'zh'
    ? `${cityLabel()} · ${t('hm-per-year')}（${extremes.today}）· 过去 ${n} 年${todayRow ? ' + 今天' : ''}`
    : `${cityLabel()} · ${t('hm-per-year')} (${extremes.today}) · past ${n} years${todayRow ? ' + today' : ''}`;

  const chart = isTemp ? histTempSvg(years, kind, todayRow) : histPrecipSvg(years, kind === 'raindays', todayRow);

  // 表格视图（图表的 WCAG 对等物；缺测显示 –；今天行置顶并加标记）
  const dash = '–';
  const rowOf = (y, today) => isTemp
    ? `<tr${today ? ' class="hm-row-today"' : ''}><td>${today ? t('today-tag') : y.year}</td><td>${y.tmax == null ? dash : y.tmax.toFixed(1)}</td><td>${y.tmin == null ? dash : y.tmin.toFixed(1)}</td></tr>`
    : `<tr${today ? ' class="hm-row-today"' : ''}><td>${today ? t('today-tag') : y.year}</td><td>${y.rain == null ? dash : y.rain.toFixed(1)}</td><td>${y.snow == null ? dash : y.snow.toFixed(1)}</td></tr>`;
  const rows = (todayRow ? rowOf(todayRow, true) : '') + years.map(y => rowOf(y, false)).join('');
  const tableHtml = isTemp
    ? `<div class="hm-tablewrap" hidden><table class="hm-table"><thead><tr><th>${t('year-hm')}</th><th>${t('hm-high')} °C</th><th>${t('hm-low')} °C</th></tr></thead><tbody>${rows}</tbody></table></div>`
    : `<div class="hm-tablewrap" hidden><table class="hm-table"><thead><tr><th>${t('year-hm')}</th><th>${t('hm-rain')} mm</th><th>${t('hm-snow')} cm</th></tr></thead><tbody>${rows}</tbody></table></div>`;

  const legendHtml = isTemp
    ? `<div class="hm-legend">` +
      `<span class="hm-legend-item"><i class="hm-k" style="background:${HM_COLORS.hot}"></i>${t('ext-label-hot')}</span>` +
      `<span class="hm-legend-item"><i class="hm-k" style="background:${HM_COLORS.cold}"></i>${t('ext-label-cold')}</span></div>`
    : '';

  const box = document.createElement('div');
  box.className = 'modal-box hm-box';
  box.addEventListener('click', e => e.stopPropagation());

  // ---- 指针信息行：指向哪个年份就显示哪年两系列数值（值为主、标签为辅）----
  const infoEl = box.ownerDocument.createElement('p');   // 先建元素，稍后插入
  infoEl.className = 'hm-info';
  infoEl.id = 'hm-info';
  const infoOf = i => {
    if (i < 0) i = defIdx;
    if (i === n && todayRow) {   // 今天参考列
      const y = todayRow;
      if (isTemp) {
        const hi = y.tmax == null ? t('hm-no-value') : `${y.tmax.toFixed(1)}°C`;
        const lo = y.tmin == null ? t('hm-no-value') : `${y.tmin.toFixed(1)}°C`;
        return `${t('today-tag')} · <i class="hm-k" style="background:${HM_COLORS.hot}"></i>${t('hm-high')} <b>${hi}</b> · <i class="hm-k" style="background:${HM_COLORS.cold}"></i>${t('hm-low')} <b>${lo}</b>`;
      }
      const r = y.rain == null ? t('hm-no-value') : `${y.rain.toFixed(1)} mm`;
      const s = y.snow == null ? '' : ` · ${t('hm-snow')} ${y.snow.toFixed(1)} cm`;
      return `${t('today-tag')} · ${t('hm-rain')} <b>${r}</b>${s}`;
    }
    const y = years[i];
    if (isTemp) {
      const hi = y.tmax == null ? t('hm-no-value') : `${y.tmax.toFixed(1)}°C`;
      const lo = y.tmin == null ? t('hm-no-value') : `${y.tmin.toFixed(1)}°C`;
      return `${y.year} · <i class="hm-k" style="background:${HM_COLORS.hot}"></i>${t('hm-high')} <b>${hi}</b> · <i class="hm-k" style="background:${HM_COLORS.cold}"></i>${t('hm-low')} <b>${lo}</b>`;
    }
    const r = y.rain == null ? t('hm-no-value') : `${y.rain.toFixed(1)} mm`;
    const s = y.snow == null ? '' : ` · ${t('hm-snow')} ${y.snow.toFixed(1)} cm`;
    return `${y.year} · ${t('hm-rain')} <b>${r}</b>${s}`;
  };
  infoEl.innerHTML = infoOf(-1);

  box.innerHTML =
    `<button class="modal-close" aria-label="${t('hm-close')}">✕</button>` +
    `<h3 class="modal-title">${isTemp ? t('hm-title-temp') : t('hm-title-precip')}</h3>` +
    `<p class="hm-sub muted small">${sub}</p>` +
    `<p class="hm-stat">${stat}</p>` +
    `<button class="hm-toggle" aria-pressed="false">${t('hm-table')}</button>` +
    legendHtml +
    `<div class="hm-chartwrap">${chart.svg}</div>` +
    tableHtml +
    `<p class="hm-note muted small">${t('hm-note')}</p>`;
  box.insertBefore(infoEl, box.querySelector('.hm-tablewrap') || box.querySelector('.hm-note'));
  box.querySelector('.modal-close').addEventListener('click', closeModal);
  overlay.appendChild(box);
  document.body.appendChild(overlay);
  document.addEventListener('keydown', closeModalOnEsc);

  // ---- 图表/表格切换 ----
  const toggleBtn = box.querySelector('.hm-toggle');
  const chartWrap = box.querySelector('.hm-chartwrap');
  const tableWrap = box.querySelector('.hm-tablewrap');
  toggleBtn.addEventListener('click', () => {
    const showTable = tableWrap.hidden;
    tableWrap.hidden = !showTable;
    chartWrap.hidden = showTable;
    toggleBtn.textContent = showTable ? t('hm-chart') : t('hm-table');
    toggleBtn.setAttribute('aria-pressed', String(showTable));
  });

  // ---- 指针/键盘交互：吸附最近年份，信息行 + 柱高亮/参考线 ----
  const svg = box.querySelector('.hm-svg');
  svg.setAttribute('aria-label', (isTemp ? t('hm-title-temp') : t('hm-title-precip')) + ', ' + sub);
  const geo = chart.geo;
  let cur = -1;
  const clearHi = () => {
    if (isTemp) {
      const g = svg.querySelector('.hm-cursor');
      if (g) g.style.display = 'none';
    } else {
      const prev = svg.querySelector('.hm-bar.hv');
      if (prev) prev.classList.remove('hv');
    }
    infoEl.innerHTML = infoOf(-1);
    cur = -1;
  };
  const setIdx = i => {
    if (i < 0 || i >= cols || i === cur) return;
    const row = i === n ? todayRow : years[i];   // n = 今天参考列
    if (isTemp) {
      const g = svg.querySelector('.hm-cursor');
      const line = g && g.querySelector('line');
      const dotH = g && g.querySelector('.hm-cur-hot');
      const dotC = g && g.querySelector('.hm-cur-cold');
      if (!g || !row) return;
      const x = geo.padL + geo.slot * (i + 0.5);
      const yOf = v => geo.padT + geo.plotH * (1 - (v - geo.min) / (geo.max - geo.min));
      g.style.display = '';
      line.setAttribute('x1', x.toFixed(1)); line.setAttribute('x2', x.toFixed(1));
      const yh = row.tmax == null ? null : yOf(row.tmax);
      const yc = row.tmin == null ? null : yOf(row.tmin);
      dotH.style.display = yh == null ? 'none' : '';
      dotC.style.display = yc == null ? 'none' : '';
      if (yh != null) { dotH.setAttribute('cx', x.toFixed(1)); dotH.setAttribute('cy', yh.toFixed(1)); }
      if (yc != null) { dotC.setAttribute('cx', x.toFixed(1)); dotC.setAttribute('cy', yc.toFixed(1)); }
    } else {
      const prev = svg.querySelector('.hm-bar.hv');
      if (prev) prev.classList.remove('hv');
      const bar = svg.querySelector(`.hm-bar[data-i="${i}"]`);
      if (bar) bar.classList.add('hv');
    }
    infoEl.innerHTML = infoOf(i);
    cur = i;
  };
  const fromEvt = evt => {
    const r = svg.getBoundingClientRect();
    const vx = (evt.clientX - r.left) / r.width * geo.W;
    const i = Math.max(0, Math.min(cols - 1, Math.floor((vx - geo.padL) / geo.slot)));
    setIdx(i);
  };
  svg.addEventListener('pointermove', fromEvt);
  svg.addEventListener('pointerleave', clearHi);
  svg.addEventListener('focus', () => setIdx(defIdx));
  svg.addEventListener('blur', clearHi);
  svg.addEventListener('keydown', e => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      setIdx(Math.max(0, Math.min(cols - 1, (cur < 0 ? defIdx : cur) + (e.key === 'ArrowRight' ? 1 : -1))));
    }
  });
}

/* ---------- 定位（浏览器 Geolocation + BigDataCloud 反查地名） ---------- */
const GEO_KEY = CACHE_PREFIX + 'savedPos';          // 上次查看的位置：{ lat, lon, zhName, enName }
const GEO_POS_TTL = 365 * 24 * 60 * 60 * 1000;     // 一年未更新则过期，实际由每次选城覆写
const RGEO_URL = 'https://api.bigdatacloud.net/data/reverse-geocode-client';

/* 反查地名：BigDataCloud 免费客户端接口（免 key、开放 CORS），中英并行各取一份 */
async function reverseGeocodeName(lat, lon, lang) {
  const url = `${RGEO_URL}?latitude=${lat}&longitude=${lon}&localityLanguage=${lang}`;
  const d = await fetch(url).then(r => r.json());
  return d.city || d.locality || d.principalSubdivision || null;
}
async function reverseGeocode(lat, lon) {
  const fallback = t('loc-mylocation');
  const names = await Promise.all(['zh', 'en'].map(l => reverseGeocodeName(lat, lon, l).catch(() => null)));
  return { zhName: names[0] || fallback, enName: names[1] || fallback };
}

function locBtnSetLoading(on) {
  const btn = document.getElementById('loc-btn');
  if (btn) btn.classList.toggle('loading', on);
}

/* 请求浏览器定位：成功后反查地名并加载，返回 'ok' | 'denied' | 'fail' | 'unsupported'。
   isStartup 时不弹 toast（由调用方统一提示后回退北京），非启动场景直接提示 */
async function locateMe({ isStartup = false } = {}) {
  const finish = (result, msg) => {
    locBtnSetLoading(false);
    if (msg && !isStartup) showToast(msg);
    return result;
  };
  if (!('geolocation' in navigator)) return finish('unsupported', t('loc-unsupported'));
  locBtnSetLoading(true);
  return new Promise(resolve => {
    // 注意：WebKitGTK（Linux 桌面壳）在 geoclue 不可用时会在 getCurrentPosition 调用
    // 本身同步抛错（表现为 'append' on 'FormData' 之类的内部异常），必须用 try/catch 兜住，
    // 否则整个启动流程中断、页面停在骨架屏；浏览器上永远不会走到这个分支。
    try {
      navigator.geolocation.getCurrentPosition(
        async pos => {
          // 与各数据缓存 key 一致的 ~1km 精度
          const lat = roundCoord(pos.coords.latitude);
          const lon = roundCoord(pos.coords.longitude);
          try {
            const { zhName, enName } = await reverseGeocode(lat, lon);
            // selectCity 内部自带错误处理（toast），不 await：定位成功、开始加载即结束按钮动画
            selectCity(lat, lon, zhName, enName);
            resolve(finish('ok'));
          } catch (e) {
            showToast(t('weather-err') + e.message);
            resolve(finish('fail'));
          }
        },
        err => {
          const denied = err.code === err.PERMISSION_DENIED;
          resolve(finish(denied ? 'denied' : 'fail', denied ? t('loc-denied') : t('loc-fail')));
        },
        { timeout: 8000, maximumAge: 600000 },   // 10 分钟内的缓存位置可直接复用
      );
    } catch (e) {
      resolve(finish('fail', t('loc-fail')));
    }
  });
}

/* ---------- 历史查询城市（方案 A：搜索框下方一行 chips） ----------
   selectCity 时记录（去重、最新在前、截断 8 条），localStorage 持久化；
   点击 chip 走 selectCity 重新加载；当前城市高亮。语言切换时随 applyLang 重渲染。 */
const HISTORY_KEY = CACHE_PREFIX + 'cityHistory';
const HISTORY_MAX = 8;

function readCityHistory() {
  try {
    const list = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
    return Array.isArray(list) ? list.filter(c => c && c.lat != null && c.zhName) : [];
  } catch { return []; }
}

function recordCityHistory(lat, lon, zhName, enName) {
  const list = readCityHistory();
  const idx = list.findIndex(c =>
    Math.abs(c.lat - lat) < 0.02 && Math.abs(c.lon - lon) < 0.02);   // 同城判定（~2km）
  if (idx >= 0) {
    // 已在历史：只刷新名字（可能来自更准的来源），不调整顺序——
    // 点历史里的旧城市不应把它提到队首，位置固定才好找
    list[idx] = { lat, lon, zhName, enName: enName || zhName };
  } else {
    list.unshift({ lat, lon, zhName, enName: enName || zhName });
  }
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, HISTORY_MAX))); } catch {}
  renderHistoryBar();
}

function renderHistoryBar() {
  const bar = document.getElementById('history-bar');
  const box = document.getElementById('history-chips');
  if (!bar || !box) return;
  const list = readCityHistory();
  if (!list.length) { bar.hidden = true; return; }
  bar.hidden = false;
  // 主卡标题同款拆法：全名「主名，上级」取主名展示，hover 见全名
  const shortName = name => {
    const cut = name.lastIndexOf('，') >= 0 ? name.lastIndexOf('，') : name.lastIndexOf(', ');
    return cut > 0 ? name.slice(0, cut) : name;
  };
  box.innerHTML = list.map(c => {
    const zhShort = shortName(c.zhName), enShort = shortName(c.enName || c.zhName);
    const cur = Math.abs(c.lat - lastCtx.lat) < 0.02 && Math.abs(c.lon - lastCtx.lon) < 0.02;
    return `<span class="chip${cur ? ' chip-cur' : ''}"` +
      ` title="${escapeHtml(c.zhName)} / ${escapeHtml(c.enName || '')}"` +
      ` data-lat="${c.lat}" data-lon="${c.lon}"` +
      ` data-zh="${escapeHtml(c.zhName)}" data-en="${escapeHtml(c.enName || c.zhName)}">` +
      `<button type="button" class="chip-btn">${escapeHtml(LANG === 'zh' ? zhShort : enShort)}</button>` +
      `<button type="button" class="chip-del" title="${escapeHtml(t('history-del'))}">✕</button>` +
      `</span>`;
  }).join('');
  box.querySelectorAll('.chip-btn').forEach(b => {
    b.addEventListener('click', () => {
      const chip = b.parentElement;
      selectCity(parseFloat(chip.dataset.lat), parseFloat(chip.dataset.lon), chip.dataset.zh, chip.dataset.en);
    });
  });
  box.querySelectorAll('.chip-del').forEach(d => {
    d.addEventListener('click', e => {
      e.stopPropagation();
      const chip = d.parentElement;
      removeCityHistory(parseFloat(chip.dataset.lat), parseFloat(chip.dataset.lon));
    });
  });
}

function removeCityHistory(lat, lon) {
  const list = readCityHistory().filter(c =>
    !(Math.abs(c.lat - lat) < 0.02 && Math.abs(c.lon - lon) < 0.02));
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(list)); } catch {}
  renderHistoryBar();
}

/* 启动：优先用记忆位置；首次访问先定位（最多 8 秒），拒绝/失败 Toast 后回退北京 */
async function loadInitialCity() {
  const saved = cacheGet(GEO_KEY, GEO_POS_TTL);
  if (saved && saved.lat != null && saved.lon != null) {
    selectCity(saved.lat, saved.lon, saved.zhName, saved.enName);
    return;
  }
  showExtremesLoading();
  const result = await locateMe({ isStartup: true });
  if (result !== 'ok') {
    showToast(result === 'denied' ? t('loc-denied') : t('loc-fail'));
    selectCity(DEFAULT_CITY.lat, DEFAULT_CITY.lon, DEFAULT_CITY.zhName, DEFAULT_CITY.enName);
  }
}

/* ---------- 主流程 ---------- */
/* 最近一次加载的上下文：语言切换时用缓存数据整体重渲染，不重新请求 */
const DEFAULT_CITY = { lat: 39.9075, lon: 116.39723, zhName: '北京', enName: 'Beijing' };
let lastCtx = {
  lat: DEFAULT_CITY.lat, lon: DEFAULT_CITY.lon, zhName: DEFAULT_CITY.zhName, enName: DEFAULT_CITY.enName,
  weather: null, aqi: null, extremes: null, hist: null,
};
function cityLabel() { return LANG === 'zh' ? lastCtx.zhName : lastCtx.enName; }

/* selectCity 代际：每次切换城市 +1。历史归档要拉约 10 秒，期间用户再切城市时，
   旧城市的迟到响应若照常渲染，会盖到新城市标题下（新区块渲染的是旧城市的极值）；
   各 await 之后校验代际，不一致即丢弃 */
let cityGen = 0;

async function selectCity(lat, lon, zhName, enName) {
  const gen = ++cityGen;
  lastCtx = {
    lat, lon,
    zhName: zhName || lastCtx.zhName, enName: enName || zhName || lastCtx.enName,
    weather: null, aqi: null, extremes: null, hist: null,
  };
  // 记住本次查看的位置（无论来自定位还是搜索），下次打开直接加载
  cacheSet(GEO_KEY, { lat, lon, zhName: lastCtx.zhName, enName: lastCtx.enName });
  // 记入历史查询城市（去重、最新在前、截断 8 条），并渲染历史行
  recordCityHistory(lat, lon, lastCtx.zhName, lastCtx.enName);
  showExtremesLoading();

  // 天气 / 历史 / 空气质量并行拉取（历史是慢的那个，约 10 秒）
  const weatherP = loadWeather(lat, lon);
  const historyP = loadHistoryData(lat, lon);
  const aqiP = loadAQI(lat, lon).then(d => {
    if (gen !== cityGen) return;   // 期间已切到别的城市：丢弃
    lastCtx.aqi = d; renderAQI(d); syncTrayWeather();
  }).catch(e => {
    if (gen !== cityGen) return;
    setText('d-aqi', '--');
    setText('d-aqi-level', t('aqi-err'));
  });

  // "今天"取所选城市当地日期（来自预报 daily.time[0]，已按城市时区）
  let todayMMdd = fmtDate(new Date()).slice(5, 10); // 兜底：浏览器本地今天
  try {
    const data = await weatherP;
    if (gen !== cityGen) return;
    lastCtx.weather = data;
    if (data && data.daily && data.daily.time[0]) {
      todayMMdd = data.daily.time[0].slice(5, 10);
    }
    renderWeather(data, cityLabel());
  } catch (e) {
    if (gen !== cityGen) return;
    showToast(t('weather-err') + e.message);
  }

  try {
    const hist = await historyP;
    if (gen !== cityGen) return;
    const extremes = computeExtremes(hist, todayMMdd, lat);
    lastCtx.extremes = extremes;
    lastCtx.hist = hist;
    renderExtremes(extremes, cityLabel());
  } catch (e) {
    if (gen !== cityGen) return;
    showExtremesError(t('history-err') + e.message);
  }
}

/* ---------- 桌面版：外部链接走系统浏览器（网页版由浏览器原生处理） ----------
   Tauri 2 的 webview 默认拦截外部导航（点页脚 GitHub/Open-Meteo 无反应），
   opener 插件的 open_url 放行。全局捕获 http(s) 点击，__TAURI__ 未就绪时重试。 */
document.addEventListener('click', e => {
  if (!isTauriShell()) return;
  const a = e.target.closest && e.target.closest('a[href^="http"]');
  if (!a || a.dataset.localNav) return;
  e.preventDefault();
  const url = a.href;
  invokeTray('plugin:opener|open_url', { url });
});

/* ---------- 静默刷新：页面隐藏时一直挂着的窗口不再停留在旧快照 ----------
   只重拉天气 + 空气质量（历史归档本质静态，缓存 30 天，不参与）。
   两个触发器：
   1. visibilitychange：切回标签页 / 主窗口重新可见时（网页+桌面通用）；
   2. 桌面版 10 分钟定时器：常驻托盘应用的主窗口哪怕一直不被打开，
      托盘/任务栏/弹窗的快照也随周期更新（网页版不启定时器）。
   并发保护：刷新进行中不叠加触发；loadWeather/loadAQI 内部各有缓存
   TTL（10/30 分钟），未超龄时直接命中缓存不发请求。 */
let refreshing = false;
async function refreshWeatherSilently() {
  if (refreshing || !lastCtx.weather) return;
  refreshing = true;
  const { lat, lon } = lastCtx;
  // 整体 try/finally 复位：刷新期间换了城市时中途 return，若不复位 refreshing，
  // 此后定时器/可见性触发的刷新全部被挡掉，托盘与任务栏天气永久停在旧快照
  try {
    try {
      const w = await loadWeather(lat, lon);
      if (lastCtx.lat !== lat || lastCtx.lon !== lon) return; // 期间用户换了城市
      lastCtx.weather = w;
      renderWeather(w, cityLabel());
      syncTrayWeather();
    } catch { /* 静默失败：保留旧数据 */ }
    if (lastCtx.lat !== lat || lastCtx.lon !== lon) return;
    try {
      const a = await loadAQI(lat, lon);
      if (lastCtx.lat !== lat || lastCtx.lon !== lon) return;   // 请求期间换了城市
      lastCtx.aqi = a;
      renderAQI(a);
      syncTrayWeather();
    } catch { setText('d-aqi', '--'); }
  } finally { refreshing = false; }
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refreshWeatherSilently();
});
if (isTauriShell()) {
  setInterval(refreshWeatherSilently, 10 * 60 * 1000); // 10 分钟
}

/* 语言切换：静态文案 + 已缓存数据整体重渲染 */
function setLang(lang) {
  if (lang === LANG) return;
  LANG = lang;
  try { localStorage.setItem('weather:lang', lang); } catch {}
  applyLang();
  syncTrayLang();   // 桌面版：托盘菜单跟随语言（网页版为 no-op）
  if (lastCtx.weather) { renderWeather(lastCtx.weather, cityLabel()); syncTrayWeather(); }
  if (lastCtx.aqi) renderAQI(lastCtx.aqi);
  if (lastCtx.extremes) renderExtremes(lastCtx.extremes, cityLabel());
  else showExtremesLoading();  // 历史仍在后台拉取，完成时会按新语言渲染
  renderHistoryBar();   // 历史城市 chips 跟随语言
}
document.querySelectorAll('#lang-switch button').forEach(b => {
  b.addEventListener('click', () => setLang(b.dataset.lang));
});

/* ---------- 搜索框交互 ---------- */
let searchTimer;
let searchSeq = 0;   // 搜索序号：防抖只拦得住未发出的请求，已发出的迟到响应靠序号丢弃
const searchInput = document.getElementById('search');
const suggBox = document.getElementById('suggestions');

searchInput.addEventListener('input', () => {
  clearTimeout(searchTimer);
  const q = searchInput.value.trim();
  const seq = ++searchSeq;
  if (!q) { suggBox.hidden = true; return; }
  searchTimer = setTimeout(async () => {
    try {
      // 中文输入：本地行政区划库（省市区县全层级，覆盖 Open-Meteo 缺失的县级）
      // 独占结果——不再请求远程（其中文覆盖本就稀疏，且无益于补充）
      const hasZh = /[一-鿿]/.test(q);
      if (hasZh) {
        await loadCityZh();
        const local = searchCityLocal(q);
        if (local.length) {
          // 期间输入已变：旧关键词的结果会盖掉新结果，丢弃
          if (seq !== searchSeq) return;
          renderSuggestions({ zh: local, en: [] });
          return;
        }
      }
      // 英文/拼音输入或本地未命中：双语并行远程搜索
      const [zh, en] = await Promise.all([searchCity(q, 'zh'), searchCity(q, 'en')]);
      if (seq !== searchSeq) return;
      renderSuggestions({ zh, en });
    } catch { if (seq === searchSeq) suggBox.hidden = true; }
  }, 300);
});

searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    const first = suggBox.querySelector('li');
    if (first && !suggBox.hidden) first.click();
  } else if (e.key === 'Escape') {
    suggBox.hidden = true;
  }
});

function renderSuggestions(results) {
  const list = results[LANG] || [];
  if (!list.length) { suggBox.hidden = true; return; }
  suggBox.innerHTML = list.map(r => {
    // 本地库结果：name=短名 admin1=省市区全名 country=空（避免多余分隔符）
    const sub = r._local
      ? (r.admin1 ? `<span class="country"> ${escapeHtml(r.admin1)}</span>` : '')
      : (r.admin1 ? `<span class="country"> ${escapeHtml(r.admin1)}${LANG === 'zh' ? '，' : ', '}${escapeHtml(r.country)}</span>` : '');
    // 按地理 id 找另一语言的结果，找不到则退回当前名字
    const zh = (results.zh || []).find(x => x.id === r.id) || (LANG === 'zh' ? r : null);
    const en = (results.en || []).find(x => x.id === r.id) || (LANG === 'en' ? r : null);
    const zhName = zh ? fullName(zh, 'zh') : r.name;
    const enName = en ? fullName(en, 'en') : r.name;
    return `<li data-lat="${r.latitude}" data-lon="${r.longitude}" data-zh="${escapeHtml(zhName)}" data-en="${escapeHtml(enName)}">` +
      `<span>${escapeHtml(r.name)}${sub}</span></li>`;
  }).join('');
  suggBox.hidden = false;
  suggBox.querySelectorAll('li').forEach(li => {
    li.addEventListener('click', () => {
      searchInput.value = LANG === 'zh' ? li.dataset.zh : li.dataset.en;
      suggBox.hidden = true;
      selectCity(parseFloat(li.dataset.lat), parseFloat(li.dataset.lon), li.dataset.zh, li.dataset.en);
    });
  });
}

document.addEventListener('click', (e) => {
  if (!e.target.closest('.search-wrap')) suggBox.hidden = true;
});

/* ---------- Toast ---------- */
let toastTimer;
function showToast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3500);
}

/* ---------- 启动：优先记忆位置，首次访问自动定位，失败回退北京 ---------- */
applyLang();
syncTrayLang();   // 桌面版：启动即用记忆语言重建托盘菜单（网页版为 no-op）
document.getElementById('loc-btn').addEventListener('click', () => locateMe());
renderHistoryBar();   // 历史查询城市行（无记录时自动隐藏）

/* 极值卡点击/回车 → 逐年历史图表模态（数据未就绪时 openHistModal 内部静默返回） */
const HIST_CARD_KINDS = { 'ext-raindays': 'raindays', 'ext-precip': 'precip', 'ext-hot': 'hot', 'ext-cold': 'cold' };
for (const [id, kind] of Object.entries(HIST_CARD_KINDS)) {
  const el = document.getElementById(id);
  el.setAttribute('role', 'button');
  el.setAttribute('tabindex', '0');
  el.addEventListener('click', () => openHistModal(kind));
  el.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openHistModal(kind); }
  });
}

loadInitialCity();
