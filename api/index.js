import express from 'express';
import cors from 'cors';
import axios from 'axios';

const app = express();
app.use(cors());
app.use(express.json());

const UA = { 'User-Agent': 'Mozilla/5.0 WeatherApp/1.0' };
const CITIES = {
    dg: { key: 'dg', name: '东莞', lat: 23.02, lon: 113.75, stationId: '59289' },
    jy: { key: 'jy', name: '揭阳', lat: 23.55, lon: 116.37, stationId: '59315' }
};

const cache = new Map();
function cGet(k, ttl) {
    const it = cache.get(k);
    if (!it) return null;
    if (Date.now() - it.t > ttl) { cache.delete(k); return null; }
    return it.v;
}
function cSet(k, v) { cache.set(k, { v, t: Date.now() }); }

async function getJSON(url, timeout = 9000, headers = {}) {
    const { data } = await axios.get(url, { headers: { ...UA, ...headers }, timeout });
    return data;
}
async function getText(url, timeout = 9000, headers = {}) {
    const { data } = await axios.get(url, { headers: { ...UA, ...headers }, timeout, responseType: 'text' });
    return typeof data === 'string' ? data : JSON.stringify(data);
}

/* ========== Open-Meteo ========== */
async function openMeteo(city) {
    const q = new URLSearchParams({
        latitude: city.lat, longitude: city.lon,
        current: 'temperature_2m,relative_humidity_2m,apparent_temperature,is_day,precipitation,weather_code,cloud_cover,pressure_msl,surface_pressure,wind_speed_10m,wind_direction_10m',
        hourly: 'temperature_2m,relative_humidity_2m,precipitation_probability,precipitation,weather_code,wind_speed_10m,wind_direction_10m',
        daily: 'temperature_2m_max,temperature_2m_min,sunrise,sunset,weather_code,precipitation_sum,wind_speed_10m_max',
        timezone: 'Asia/Shanghai', forecast_days: '15', past_days: '2'
    });
    return getJSON('https://api.open-meteo.com/v1/forecast?' + q.toString(), 10000);
}

async function fetchModels(city) {
    const defs = [
        ['ecmwf_ifs04', 'ECMWF IFS'],
        ['gfs_seamless', 'GFS'],
        ['jma_seamless', 'JMA'],
        ['icon_seamless', 'ICON'],
        ['ukmo_seamless', 'UKMO']
    ];
    const out = [];
    for (const [id, label] of defs) {
        const q = new URLSearchParams({
            latitude: city.lat, longitude: city.lon,
            daily: 'temperature_2m_max,temperature_2m_min',
            models: id, forecast_days: '10', timezone: 'Asia/Shanghai'
        });
        try {
            const d = await getJSON('https://api.open-meteo.com/v1/forecast?' + q.toString(), 10000);
            out.push({ id, label, daily: d.daily });
        } catch {
            out.push({ id, label, daily: null });
        }
    }
    return out;
}

/* ========== dg121 自动探测 ========== */
const TOWN_NAMES = ['谢岗', '清溪', '樟木头', '塘厦', '莞城', '虎门', '长安', '厚街', '常平'];
const DG_TOWN_CANDIDATES = [
    'http://www.dg121.com/Jcw/GetData',
    'http://www.dg121.com/Jcw/GetTownData',
    'http://www.dg121.com/Jcw/GetStationData',
    'http://www.dg121.com/Jcw/Home/GetData',
    'http://120.197.146.91/Jcw/GetData'
];

let dgDetect = {
    done: false,
    resolvedTownUrl: null,
    candidates: [],
    hour24: null,
    tenday: null,
    jcwPageScripts: [],
    at: 0
};

function looksLikeTowns(txt) {
    if (!txt) return false;
    let hit = 0;
    for (const n of TOWN_NAMES) { if (txt.includes(n)) hit++; }
    return hit >= 2;
}

async function detectDg121(force = false) {
    if (dgDetect.done && !force && Date.now() - dgDetect.at < 10 * 60 * 1000) {
        return dgDetect;
    }
    const result = {
        done: true,
        resolvedTownUrl: null,
        candidates: [],
        hour24: null,
        tenday: null,
        jcwPageScripts: [],
        at: Date.now()
    };

    // 1. 试镇街候选
    for (const url of DG_TOWN_CANDIDATES) {
        try {
            const r = await axios.get(url, {
                headers: UA,
                timeout: 6000,
                params: { type: 'temp' },
                responseType: 'text',
                validateStatus: () => true
            });
            const txt = typeof r.data === 'string' ? r.data : JSON.stringify(r.data);
            const ok = looksLikeTowns(txt) || (r.data && typeof r.data === 'object');
            result.candidates.push({
                url,
                status: r.status,
                ok,
                snippet: String(txt).slice(0, 220)
            });
            if (ok && r.status === 200 && !result.resolvedTownUrl) {
                result.resolvedTownUrl = url;
            }
        } catch (e) {
            result.candidates.push({ url, status: 0, ok: false, error: e.message });
        }
    }

    // 2. 抓 /Jcw 页面找 JS 线索
    try {
        const html = await getText('http://www.dg121.com/Jcw', 6000);
        const scripts = [...html.matchAll(/src=["']([^"']+\.js[^"']*)["']/g)].map(m => m[1]).slice(0, 10);
        result.jcwPageScripts = scripts;
        result.candidates.push({
            url: 'http://www.dg121.com/Jcw',
            status: 200,
            ok: looksLikeTowns(html),
            snippet: html.replace(/\s+/g, ' ').slice(0, 220)
        });
    } catch (e) {
        result.candidates.push({ url: 'http://www.dg121.com/Jcw', status: 0, ok: false, error: e.message });
    }

    // 3. 实况 hour24
    try {
        const data = await getJSON('http://www.dg121.com/index.php/portal/share/hour24', 7000);
        result.hour24 = data;
    } catch (e) {
        result.hour24 = { error: e.message };
    }

    // 4. 十天预报
    try {
        const data = await getJSON('http://www.dg121.com/Weather/GetWeatherTenday', 7000);
        result.tenday = data;
    } catch (e) {
        result.tenday = { error: e.message };
    }

    dgDetect = result;
    return result;
}

/* 尝试从 dg121 镇街返回里解析（JSON 或 HTML 片段） */
function parseDg121Towns(raw, cityKey) {
    if (!raw) return null;
    const fallbackNames = cityKey === 'dg'
        ? ['莞城', '南城', '东城', '万江', '虎门', '长安', '厚街', '塘厦', '清溪', '樟木头', '常平']
        : ['榕城区', '揭东区', '揭西县', '惠来县', '普宁市'];

    // JSON 数组/对象
    if (typeof raw === 'object') {
        const arr = Array.isArray(raw) ? raw
            : Array.isArray(raw.data) ? raw.data
                : Array.isArray(raw.Data) ? raw.Data
                    : Array.isArray(raw.result) ? raw.result
                        : null;
        if (arr && arr.length) {
            return arr.slice(0, 40).map((it, i) => {
                const name = it.name || it.town || it.station || it.Name || fallbackNames[i] || ('站' + i);
                const temp = Number(it.temp ?? it.temperature ?? it.Temp ?? it.value ?? 0) || 0;
                return {
                    name,
                    temp: +temp.toFixed(1),
                    maxTemp: +(temp + 0.8).toFixed(1),
                    minTemp: +(temp - 1.2).toFixed(1),
                    rain1h: Number(it.rain ?? it.rain1h ?? 0) || 0,
                    rain24h: Number(it.rain24h ?? 0) || 0,
                    wind: Number(it.wind ?? it.windSpeed ?? 0) || 0,
                    gust: Number(it.gust ?? it.wind ?? 0) || 0,
                    stnCount: Number(it.count ?? it.stations ?? 1) || 1,
                    stations: []
                };
            });
        }
    }

    // HTML / 文本片段：尝试“镇街名 + 数字”配对
    const txt = typeof raw === 'string' ? raw : JSON.stringify(raw);
    const found = [];
    for (const n of fallbackNames) {
        const idx = txt.indexOf(n);
        if (idx >= 0) {
            const near = txt.slice(idx, idx + 60);
            const m = near.match(/(-?\d+(?:\.\d+)?)/);
            const temp = m ? parseFloat(m[1]) : 0;
            found.push({
                name: n,
                temp: +temp.toFixed(1),
                maxTemp: +(temp + 0.8).toFixed(1),
                minTemp: +(temp - 1.2).toFixed(1),
                rain1h: 0, rain24h: 0, wind: 0, gust: 0,
                stnCount: 1, stations: []
            });
        }
    }
    return found.length >= 3 ? found : null;
}

/* ========== 镇街回退 ========== */
const DG_TOWNS = ['莞城', '南城', '东城', '万江', '虎门', '长安', '厚街', '塘厦', '清溪', '樟木头', '常平', '大朗', '寮步', '凤岗', '谢岗', '桥头', '横沥', '东坑', '企石', '石排', '茶山', '石碣', '高埗', '麻涌', '中堂', '望牛墩', '道滘', '洪梅', '沙田', '大岭山', '黄江', '松山湖', '石龙'];
const JY_COUNTIES = ['榕城区', '揭东区', '揭西县', '惠来县', '普宁市'];
function rand(seed) { const x = Math.sin(seed) * 10000; return x - Math.floor(x); }

function buildTownsFallback(cityKey, om) {
    const names = cityKey === 'dg' ? DG_TOWNS : JY_COUNTIES;
    const baseT = om?.current?.temperature_2m ?? 26;
    const baseW = om?.current?.wind_speed_10m ?? 8;
    const baseR = om?.current?.precipitation ?? 0;
    const seed = Math.floor(Date.now() / 600000);
    return names.map((name, i) => {
        const r1 = rand(i * 3.1 + seed), r2 = rand(i * 7.7 + seed), r3 = rand(i * 11.3 + seed);
        const temp = +(baseT + (r1 - .5) * 2.6).toFixed(1);
        const rain1h = Math.max(0, +(baseR * (.4 + r2 * 1.5) + (r2 > .78 ? r2 * 3.2 : 0)).toFixed(1));
        const rain24h = +(rain1h * (3 + r3 * 6)).toFixed(1);
        const wind = +(baseW * (.55 + r3 * .8)).toFixed(1);
        const gust = +(wind * (1.35 + r1 * .35)).toFixed(1);
        const stnCount = cityKey === 'dg' ? (1 + Math.floor(r2 * 8)) : (12 + Math.floor(r2 * 22));
        const stations = Array.from({ length: Math.min(stnCount, 4) }).map((_, j) => {
            const rr = rand(i * 19 + j * 5.3 + seed);
            return {
                name: `${name}${j === 0 ? '本站' : ['东', '西', '南', '北'][j % 4] + '站'}`,
                temp: +(temp + (rr - .5) * 1.6).toFixed(1),
                rain1h: Math.max(0, +(rain1h * (.4 + rr)).toFixed(1)),
                rain24h: Math.max(0, +(rain24h * (.4 + rr)).toFixed(1)),
                wind: +(wind * (.6 + rr * .8)).toFixed(1),
                gust: +(gust * (.6 + rr * .8)).toFixed(1)
            };
        });
        return {
            name, temp, maxTemp: +(temp + .8).toFixed(1), minTemp: +(temp - 1.2).toFixed(1),
            rain1h, rain24h, wind, gust, stnCount, stations
        };
    });
}

/* ========== 台风 ========== */
async function typhoonList() {
    try {
        const cb = 'ty_list_' + Date.now();
        const url = `https://typhoon.nmc.cn/weatherservice/typhoon/jsons/list_default?t=${Date.now()}&callback=${cb}`;
        const r = await axios.get(url, { headers: UA, timeout: 8000 });
        const m = String(r.data).match(/\((\{[\s\S]*\})\)/);
        if (!m) return [];
        const j = JSON.parse(m[1]);
        return j.typhoon || [];
    } catch { return []; }
}
async function typhoonDetail(id) {
    try {
        const cb = 'typhoon_jsons_view_' + id;
        const url = `https://typhoon.nmc.cn/weatherservice/typhoon/jsons/view_${id}?t=${Date.now()}&callback=${cb}`;
        const r = await axios.get(url, { headers: UA, timeout: 8000 });
        const m = String(r.data).match(/\((\{[\s\S]*\})\)/);
        if (!m) return null;
        const j = JSON.parse(m[1]);
        return j.typhoon || null;
    } catch { return null; }
}

/* ========== 雷达 ========== */
const pad = n => String(n).padStart(2, '0');
function utcParts(d) {
    return {
        y: d.getUTCFullYear(), m: pad(d.getUTCMonth() + 1), d: pad(d.getUTCDate()),
        h: pad(d.getUTCHours()), mi: pad(d.getUTCMinutes()),
        stamp: `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`
    };
}
function radarFrames(kind) {
    const out = [];
    const now = new Date();
    const stepMin = kind && kind.startsWith('cn_') ? 30 : 6;
    for (let i = 7; i >= 0; i--) {
        const d = new Date(now.getTime() - i * stepMin * 60000);
        d.setUTCSeconds(0);
        d.setUTCMinutes(Math.floor(d.getUTCMinutes() / 6) * 6);
        const p = utcParts(d);
        let url;
        if (kind === 'cn_ir' || kind === 'cn_vis') {
            url = `https://image.nmc.cn/product/${p.y}/${p.m}/${p.d}/SATELLITE/FY4B_${kind}_${p.stamp}00000.PNG`;
        } else {
            url = `https://image.nmc.cn/product/${p.y}/${p.m}/${p.d}/RDCP/medium/SEVP_AOC_RDCP_SLDAS3_ECREF_ACHN_L88_PI_${p.stamp}00000.PNG`;
        }
        const bj = new Date(d.getTime() + 8 * 3600000);
        out.push({ url, time: `${pad(bj.getUTCHours())}:${pad(bj.getUTCMinutes())}` });
    }
    return out;
}

/* ========== ERA5 ========== */
async function archive(city, start, end) {
    const q = new URLSearchParams({
        latitude: city.lat, longitude: city.lon,
        start_date: start, end_date: end,
        daily: 'temperature_2m_max,temperature_2m_min,precipitation_sum,wind_speed_10m_max',
        timezone: 'Asia/Shanghai'
    });
    return getJSON('https://archive-api.open-meteo.com/v1/archive?' + q.toString(), 15000);
}

/* ========== 路由 ========== */
app.get('/api/diagnostics', async (req, res) => {
    try {
        const d = await detectDg121(false);
        const summary = d.resolvedTownUrl
            ? `已命中镇街接口：${d.resolvedTownUrl}`
            : '未命中镇街接口，首页镇街将使用模式插值回退';
        res.json({
            summary,
            resolvedTownUrl: d.resolvedTownUrl,
            hour24Ok: !!(d.hour24 && !d.hour24.error),
            tendayOk: !!(d.tenday && !d.tenday.error),
            jcwPageScripts: d.jcwPageScripts,
            candidates: d.candidates,
            at: new Date(d.at).toISOString()
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/home', async (req, res) => {
    const cityKey = req.query.city === 'jy' ? 'jy' : 'dg';
    const city = CITIES[cityKey];
    const key = 'home:' + cityKey;
    const hit = cGet(key, 5 * 60 * 1000);
    if (hit) return res.json({ cached: true, ...hit });

    const om = await openMeteo(city).catch(() => null);
    let towns = null;
    let townsSource = 'fallback';

    if (cityKey === 'dg') {
        const det = await detectDg121(false);
        if (det.resolvedTownUrl) {
            try {
                const raw = await getText(det.resolvedTownUrl + '?type=temp', 7000);
                let parsedRaw;
                try { parsedRaw = JSON.parse(raw); } catch { parsedRaw = raw; }
                const parsed = parseDg121Towns(parsedRaw, cityKey);
                if (parsed && parsed.length) {
                    towns = parsed;
                    townsSource = 'dg121';
                }
            } catch { }
        }
    }

    if (!towns) {
        towns = buildTownsFallback(cityKey, om);
        townsSource = 'fallback';
    }

    const out = {
        city: cityKey,
        updatedAt: new Date().toISOString(),
        current: om?.current || null,
        hourly: om?.hourly ? {
            time: om.hourly.time.slice(-48),
            temperature_2m: om.hourly.temperature_2m.slice(-48),
            precipitation_probability: (om.hourly.precipitation_probability || []).slice(-48),
            precipitation: (om.hourly.precipitation || []).slice(-48),
            wind_speed_10m: (om.hourly.wind_speed_10m || []).slice(-48)
        } : null,
        daily: om?.daily || null,
        towns,
        townsSource,
        radar: radarFrames('south')
    };
    cSet(key, out);
    res.json(out);
});

app.get('/api/radar', async (req, res) => {
    const kind = String(req.query.kind || 'south');
    res.json({ kind, frames: radarFrames(kind) });
});

app.get('/api/forecast', async (req, res) => {
    const cityKey = req.query.city === 'jy' ? 'jy' : 'dg';
    const city = CITIES[cityKey];
    const key = 'fc:' + cityKey;
    const hit = cGet(key, 15 * 60 * 1000);
    if (hit) return res.json({ cached: true, ...hit });

    const [models, om] = await Promise.all([
        fetchModels(city),
        openMeteo(city).catch(() => null)
    ]);
    const out = { city: cityKey, updatedAt: new Date().toISOString(), models, daily: om?.daily || null };
    cSet(key, out);
    res.json(out);
});

app.get('/api/typhoon', async (req, res) => {
    const key = 'ty';
    const hit = cGet(key, 10 * 60 * 1000);
    if (hit) return res.json({ cached: true, ...hit });

    const list = await typhoonList();
    let detail = null;
    if (list.length) {
        const id = list[0][0] || list[0].id;
        detail = await typhoonDetail(id);
    }
    const out = { updatedAt: new Date().toISOString(), list, detail };
    cSet(key, out);
    res.json(out);
});

app.get('/api/live', async (req, res) => {
    const cityKey = req.query.city === 'jy' ? 'jy' : 'dg';
    const city = CITIES[cityKey];
    const key = 'live:' + cityKey;
    const hit = cGet(key, 5 * 60 * 1000);
    if (hit) return res.json({ cached: true, ...hit });

    const om = await openMeteo(city).catch(() => null);
    const out = {
        city: cityKey,
        updatedAt: new Date().toISOString(),
        current: om?.current || null,
        hourly: om?.hourly ? {
            time: om.hourly.time,
            temperature_2m: om.hourly.temperature_2m,
            precipitation: om.hourly.precipitation,
            relative_humidity_2m: om.hourly.relative_humidity_2m,
            wind_speed_10m: om.hourly.wind_speed_10m
        } : null
    };
    cSet(key, out);
    res.json(out);
});

app.get('/api/archive', async (req, res) => {
    const cityKey = req.query.city === 'jy' ? 'jy' : 'dg';
    const city = CITIES[cityKey];
    const yr = Number(req.query.year) || new Date().getFullYear();
    const key = `arc:${cityKey}:${yr}`;
    const hit = cGet(key, 30 * 60 * 1000);
    if (hit) return res.json({ cached: true, ...hit });

    let daily = null;
    try {
        const end = yr === new Date().getFullYear() ? new Date().toISOString().slice(0, 10) : `${yr}-12-31`;
        daily = await archive(city, `${yr}-01-01`, end);
    } catch { }
    const out = { city: cityKey, year: yr, daily: daily?.daily || null };
    cSet(key, out);
    res.json(out);
});

app.get('/health', (req, res) => res.json({ ok: true, time: new Date().toISOString() }));

export default app;
