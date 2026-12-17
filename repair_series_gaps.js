const puppeteer = require('puppeteer-core');
const https = require('https');
const os = require('os');
const fs = require('fs');
const { spawn, execSync } = require('child_process');
const { uploadToR2: uploadToR2Node } = require('./upload_to_r2');

// ============================================================
// REPAIR SERIES GAPS — repair_series_gaps.js
// Audita y repara automáticamente en Supabase + Cloudflare R2:
//   1. Episodios duplicados (mismo series_id + season_number + number)
//   2. Series con capítulos saltados/faltantes (ej. 1 -> 3, falta el 2)
//   3. Series completamente vacías (0 episodios, ej. lupin)
//   4. Temporadas faltantes anteriores (opcional)
// ============================================================

const SUPABASE_URL = process.env.SUPABASE_PREMIUM_URL || 'https://pdvdnjmqgcprwntabvia.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_PREMIUM_ANON_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InBkdmRuam1xZ2NwcndudGFidmlhIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODI1NTgwNjIsImV4cCI6MjA5ODEzNDA2Mn0.8qcpYfWH9bwDrEQSKzbYvKOqlYpBQmqNWgykTQBXO60';
const R2_PUBLIC_URL = 'https://pub-77522f1e717f46bead2250b84f1ca547.r2.dev';
const CUEVANA_HOSTS = ['https://cuevana3q.pro', 'https://cuevana3i.sbs', 'https://cuevana3w.pro'];

const XOR_KEY = 'a45f04ce-2394-47c3-b718-0ecd97ce51d6';
const SERVERS = {
    '1': 'https://tiktokshopping.xyz/v/',
    '2': 'https://filemoon.sx/e/',
    '3': 'https://martinshop.xyz/e/',
    '4': 'https://dood.li/e/'
};

function getChromePath() {
    if (os.platform() === 'win32') {
        const paths = [
            'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
            'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
            process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe'
        ];
        for (const p of paths) { if (fs.existsSync(p)) return p; }
    } else if (os.platform() === 'linux') {
        const paths = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
        for (const p of paths) { if (fs.existsSync(p)) return p; }
    }
    return null;
}

function fetchHtmlWithMeta(url, maxRedirects = 5) {
    return new Promise((resolve, reject) => {
        if (maxRedirects <= 0) return reject(new Error('Demasiados redireccionamientos'));
        https.get(url, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' }
        }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                let redirectUrl = res.headers.location;
                if (!redirectUrl.startsWith('http')) {
                    const parsed = new URL(url);
                    redirectUrl = `${parsed.protocol}//${parsed.host}${redirectUrl}`;
                }
                res.resume();
                return fetchHtmlWithMeta(redirectUrl, maxRedirects - 1).then(resolve).catch(reject);
            }
            let data = '';
            res.on('data', (chunk) => data += chunk);
            res.on('end', () => resolve({ html: data, finalUrl: url, statusCode: res.statusCode }));
        }).on('error', (err) => reject(err));
    });
}

function makeSupabaseRequest(endpoint, method, data = null) {
    return new Promise((resolve) => {
        const url = `${SUPABASE_URL}/rest/v1/${endpoint}`;
        const options = {
            method,
            headers: {
                'apikey': SUPABASE_KEY,
                'Authorization': `Bearer ${SUPABASE_KEY}`,
                'Content-Type': 'application/json',
                ...(method === 'POST' ? { 'Prefer': 'resolution=merge-duplicates' } : {})
            }
        };
        const req = https.request(url, options, (res) => {
            let body = '';
            res.on('data', (chunk) => body += chunk);
            res.on('end', () => {
                try { resolve({ status: res.statusCode, data: body ? JSON.parse(body) : [] }); }
                catch (_) { resolve({ status: res.statusCode, data: [] }); }
            });
        });
        req.on('error', (e) => resolve({ status: 500, error: e.message, data: [] }));
        if (data) req.write(JSON.stringify(data));
        req.end();
    });
}

async function fetchAllRows(table, select) {
    const rows = [];
    let offset = 0;
    const limit = 1000;
    while (true) {
        const res = await makeSupabaseRequest(`${table}?select=${encodeURIComponent(select)}&limit=${limit}&offset=${offset}`, 'GET');
        const chunk = Array.isArray(res.data) ? res.data : [];
        if (chunk.length === 0) break;
        rows.push(...chunk);
        if (chunk.length < limit) break;
        offset += limit;
    }
    return rows;
}

function reFindAll(text, regex) {
    const matches = [];
    let match;
    while ((match = regex.exec(text)) !== null) {
        matches.push(match[1]);
    }
    return matches;
}

function resolveRelativeUrl(link, baseOrigin) {
    if (!link) return link;
    if (link.startsWith('http://') || link.startsWith('https://')) return link;
    if (link.startsWith('//')) return 'https:' + link;
    return baseOrigin + (link.startsWith('/') ? link : '/' + link);
}

function decryptToken(tokenString) {
    try {
        if (tokenString.includes('token=') && tokenString.startsWith('http')) {
            return tokenString;
        }
        if (tokenString.includes('token=')) {
            const token = tokenString.split('token=')[1].split('&')[0];
            const serverIndex = token[0];
            const encoded = token.substring(1);
            const decoded = Buffer.from(encoded, 'base64').toString('utf-8');
            let decrypted = '';
            for (let i = 0; i < decoded.length; i++) {
                decrypted += String.fromCharCode(decoded.charCodeAt(i) ^ XOR_KEY.charCodeAt(i % XOR_KEY.length));
            }
            return SERVERS[serverIndex] ? SERVERS[serverIndex] + decrypted : null;
        }
        if (tokenString.includes('v=')) {
            return Buffer.from(tokenString.split('v=')[1].split('&')[0], 'base64').toString('utf-8');
        }
        return null;
    } catch (_) {
        return null;
    }
}

async function extractM3u8(playerUrl, chromePath) {
    console.log(`[Puppeteer] Abriendo reproductor: ${playerUrl}`);
    let browser;
    try {
        browser = await puppeteer.launch({
            executablePath: chromePath || undefined,
            headless: true,
            args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-web-security', '--disable-features=IsolateOrigins,site-per-process']
        });
    } catch (err) {
        console.error('Error al iniciar Puppeteer:', err.message);
        return [];
    }

    const page = await browser.newPage();
    browser.on('targetcreated', async (target) => {
        if (target.type() !== 'page') return;
        try { const p = await target.page(); if (p && p !== page) await p.close(); } catch (_) {}
    });
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');

    const streams = [];
    const seen = new Set();
    let activeEmbedReferer = playerUrl;

    const captureStream = (u, referer) => {
        if (!u || seen.has(u)) return;
        let pathname = '';
        try { pathname = new URL(u).pathname; } catch (_) { return; }
        if (/\.m3u8$/i.test(pathname) || /\.mp4$/i.test(pathname)) {
            seen.add(u);
            const ref = referer || activeEmbedReferer || playerUrl;
            streams.push({ url: u, referer: ref, isMaster: /master/i.test(pathname) });
            console.log(`✨ Stream capturado: ${u}`);
        }
    };

    page.on('request', req => {
        const ref = req.headers()['referer'] || (req.frame() && req.frame().url()) || activeEmbedReferer;
        captureStream(req.url(), ref);
    });
    page.on('response', res => {
        const ref = res.request().headers()['referer'] || activeEmbedReferer;
        captureStream(res.url(), ref);
    });

    try {
        await page.goto(playerUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
        await new Promise(r => setTimeout(r, 2500));

        if (!streams.length) {
            let iframeUrl = null;
            for (const frame of page.frames()) {
                const fu = frame.url();
                if (fu && fu !== playerUrl && (fu.includes('morencius.com') || fu.includes('/v/') || fu.includes('/e/'))) {
                    iframeUrl = fu;
                    break;
                }
            }
            if (iframeUrl) {
                activeEmbedReferer = iframeUrl;
                console.log(`[Puppeteer] Navegando al embed directo: ${iframeUrl}`);
                await page.goto(iframeUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
                await new Promise(r => setTimeout(r, 2000));
                await page.evaluate(() => {
                    if (window.jwplayer && window.jwplayer()) window.jwplayer().play();
                }).catch(() => {});
                for (let i = 0; i < 12 && !streams.length; i++) {
                    await new Promise(r => setTimeout(r, 1000));
                }
            }
        }

        for (let i = 0; i < 5 && !streams.length; i++) {
            await page.evaluate(() => {
                if (window.jwplayer && window.jwplayer()) window.jwplayer().play();
            }).catch(() => {});
            await new Promise(r => setTimeout(r, 2500));
            try { await page.mouse.click(640, 360); } catch (_) {}
        }
        if (streams.length) await new Promise(r => setTimeout(r, 1500));
    } catch (e) {
        console.log('[Puppeteer] Error:', e.message);
    } finally {
        await browser.close();
    }

    streams.sort((a, b) => (b.isMaster - a.isMaster) || (/\.m3u8/i.test(b.url) - /\.m3u8/i.test(a.url)));
    return streams;
}

function runYtDlp(args) {
    return new Promise((resolve) => {
        const child = spawn('yt-dlp', args, { stdio: 'inherit' });
        child.on('close', (code) => resolve(code === 0));
        child.on('error', () => resolve(false));
    });
}

async function downloadAndRemux(streamObj, playerUrl, filename) {
    const streamUrl = streamObj.url;
    const rawReferer = streamObj.referer || playerUrl;
    const refererCandidates = [];
    if (rawReferer) refererCandidates.push(rawReferer);
    try {
        const originRef = new URL(rawReferer || playerUrl).origin + '/';
        if (!refererCandidates.includes(originRef)) refererCandidates.push(originRef);
    } catch (_) {}

    const tempTs = `temp_repair_${Date.now()}.ts`;
    let downloadedOk = false;
    for (const ref of refererCandidates) {
        const attempts = [
            ['--no-update', '--concurrent-fragments', '5', '--referer', ref, '-o', tempTs, streamUrl],
            ['--no-update', '--referer', ref, '--extractor-args', 'generic:impersonate', '-o', tempTs, streamUrl]
        ];
        for (const args of attempts) {
            if (fs.existsSync(tempTs)) { try { fs.unlinkSync(tempTs); } catch (_) {} }
            const ok = await runYtDlp(args);
            if (ok && fs.existsSync(tempTs) && fs.statSync(tempTs).size > 100000) {
                downloadedOk = true;
                break;
            }
        }
        if (downloadedOk) break;
    }

    if (!downloadedOk) {
        if (fs.existsSync(tempTs)) { try { fs.unlinkSync(tempTs); } catch (_) {} }
        return false;
    }

    try {
        let isFakePng = false;
        try {
            const fd = fs.openSync(tempTs, 'r');
            const header = Buffer.alloc(4);
            fs.readSync(fd, header, 0, 4, 0);
            fs.closeSync(fd);
            isFakePng = (header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4E && header[3] === 0x47);
        } catch (_) {}

        const cmd = isFakePng
            ? `ffmpeg -y -f mpegts -i "${tempTs}" -c copy -movflags +faststart "${filename}"`
            : `ffmpeg -y -i "${tempTs}" -c copy -movflags +faststart "${filename}"`;
        execSync(cmd, { stdio: 'inherit' });
        if (fs.existsSync(tempTs)) fs.unlinkSync(tempTs);
        if (!fs.existsSync(filename)) return false;

        const fdOut = fs.openSync(filename, 'r');
        const probe = Buffer.alloc(65536);
        const bytesRead = fs.readSync(fdOut, probe, 0, probe.length, 0);
        fs.closeSync(fdOut);
        const probeStr = probe.subarray(0, bytesRead).toString('latin1');
        if (probeStr.includes('mp4v') && !probeStr.includes('avc1')) {
            console.error('❌ MP4 con códec mp4v (PNG falso). Descartando.');
            try { fs.unlinkSync(filename); } catch (_) {}
            return false;
        }
        return true;
    } catch (err) {
        console.error('❌ Error al remuxar:', err.message);
        if (fs.existsSync(tempTs)) { try { fs.unlinkSync(tempTs); } catch (_) {} }
        if (fs.existsSync(filename)) { try { fs.unlinkSync(filename); } catch (_) {} }
        return false;
    }
}

async function uploadFileToR2(filename) {
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            await uploadToR2Node(filename);
            return true;
        } catch (err) {
            console.error(`⚠️ Error R2 Node intento ${attempt}/3:`, err.message);
            if (attempt < 3) await new Promise(r => setTimeout(r, 8000));
        }
    }
    try {
        execSync(`python upload_to_r2.py "${filename}"`, { stdio: 'inherit' });
        return true;
    } catch (_) {
        return false;
    }
}

async function resolveSeriesSource(seriesSlug) {
    for (const host of CUEVANA_HOSTS) {
        const candidateUrl = `${host}/serie/${seriesSlug}`;
        try {
            const { html, finalUrl, statusCode } = await fetchHtmlWithMeta(candidateUrl);
            if (statusCode === 200 && html && /temporada-\d+/.test(html)) {
                const origin = new URL(finalUrl || candidateUrl).origin;
                return { html, finalUrl, origin };
            }
        } catch (_) {}
    }
    return null;
}

async function fetchCuevanaEpisodesMap(seriesSlug) {
    const resolved = await resolveSeriesSource(seriesSlug);
    if (!resolved) return null;

    const rawSeasonLinks = Array.from(new Set(
        reFindAll(resolved.html, /href=["']?([^"'\s>]*(?:temporada-\d+))["']?/g)
            .map(l => resolveRelativeUrl(l, resolved.origin))
    ));

    const seasons = rawSeasonLinks
        .map(link => {
            const m = link.match(/temporada-(\d+)/);
            return m ? { link, seasonNum: parseInt(m[1], 10) } : null;
        })
        .filter(Boolean)
        .sort((a, b) => a.seasonNum - b.seasonNum);

    const epMap = new Map();
    const seenSeasons = new Set();

    for (const { link, seasonNum } of seasons) {
        if (seenSeasons.has(seasonNum)) continue;
        seenSeasons.add(seasonNum);
        try {
            const { html: sHtml, finalUrl: sFinal } = await fetchHtmlWithMeta(link);
            const sOrigin = new URL(sFinal || link).origin;
            const epLinks = Array.from(new Set(
                reFindAll(sHtml, /href=["']?([^"'\s>]*(?:episodio-\d+x\d+))["']?/g)
                    .map(l => resolveRelativeUrl(l, sOrigin))
            ));
            for (const eLink of epLinks) {
                const m = eLink.match(/episodio-(\d+)x(\d+)/);
                if (!m) continue;
                const season = parseInt(m[1], 10);
                const number = parseInt(m[2], 10);
                const key = `${season}x${number}`;
                if (!epMap.has(key)) {
                    epMap.set(key, { epUrl: eLink, season, number });
                }
            }
        } catch (err) {
            console.warn(`⚠️ Error leyendo temporada ${seasonNum} de '${seriesSlug}':`, err.message);
        }
    }
    return epMap;
}

async function downloadAndRegisterMissingEpisode(seriesSlug, season, number, epUrl, chromePath) {
    console.log(`\n🔧 Reparando '${seriesSlug}' S${season}E${number} (${epUrl})`);
    let epHtml;
    try {
        const res = await fetchHtmlWithMeta(epUrl);
        epHtml = res.html;
    } catch (e) {
        console.error('❌ Error al obtener HTML del episodio:', e.message);
        return false;
    }

    const regexServer = /data-server="([^"]+)"/g;
    let matchServer;
    const playerUrls = [];
    while ((matchServer = regexServer.exec(epHtml)) !== null) {
        const dec = decryptToken(matchServer[1]);
        if (dec && !playerUrls.includes(dec)) playerUrls.push(dec);
    }
    if (playerUrls.length === 0) {
        console.log(`⚠️ Sin servidores para '${seriesSlug}' S${season}E${number}.`);
        return false;
    }

    const filename = `${seriesSlug}_S${season}E${number}.mp4`;
    for (const playerUrl of playerUrls) {
        const streams = await extractM3u8(playerUrl, chromePath);
        if (!streams.length) continue;

        let downloaded = false;
        for (const streamObj of streams) {
            downloaded = await downloadAndRemux(streamObj, playerUrl, filename);
            if (downloaded) break;
        }
        if (!downloaded) continue;

        const uploaded = await uploadFileToR2(filename);
        if (fs.existsSync(filename)) { try { fs.unlinkSync(filename); } catch (_) {} }
        if (!uploaded) continue;

        const epRecord = {
            series_id: seriesSlug,
            season_number: season,
            number: number,
            title: `Episodio ${number}`,
            url: `${R2_PUBLIC_URL}/${filename}`,
            duration: '45m',
            description: `Temporada ${season} - Episodio ${number}`,
            created_at: new Date().toISOString()
        };
        const res = await makeSupabaseRequest('premium_episodes', 'POST', epRecord);
        if (res.status === 200 || res.status === 201 || res.status === 204) {
            console.log(`✅ Reparado '${seriesSlug}' S${season}E${number}`);
            return true;
        }
        console.error(`❌ Error guardando en Supabase (status ${res.status}):`, res.data);
    }

    console.log(`❌ No se pudo reparar '${seriesSlug}' S${season}E${number}.`);
    return false;
}

async function main() {
    const targetSlugEnv = (process.env.SERIES_SLUG || process.argv[2] || '').trim();
    const mode = (process.env.REPAIR_MODE || 'all').toLowerCase(); // 'all' | 'gaps' | 'empty'
    const includeMissingSeasons = String(process.env.INCLUDE_MISSING_SEASONS || 'false').toLowerCase() === 'true';
    const maxEpisodes = Math.max(1, parseInt(process.env.MAX_EPISODES || '20', 10) || 20);
    const dryRun = String(process.env.DRY_RUN || 'false').toLowerCase() === 'true';

    console.log('======================================================');
    console.log('🛠️  REPAIR SERIES GAPS & EMPTY SERIES ENGINE');
    console.log(`   Modo: ${mode} | Máx episodios: ${maxEpisodes} | DryRun: ${dryRun} | Target: ${targetSlugEnv || 'ALL'}`);
    console.log('======================================================');

    const [allSeries, allEpisodes] = await Promise.all([
        fetchAllRows('premium_series', 'id,title,created_at'),
        fetchAllRows('premium_episodes', 'id,series_id,season_number,number,url,created_at')
    ]);

    const targetSlugs = targetSlugEnv
        ? new Set(targetSlugEnv.split(',').map(s => s.trim()).filter(Boolean))
        : null;

    // 1. Detectar y limpiar episodios duplicados (mismo series_id + season_number + number)
    const dedupGroups = new Map();
    for (const ep of allEpisodes) {
        if (targetSlugs && !targetSlugs.has(String(ep.series_id))) continue;
        const key = `${ep.series_id}::S${ep.season_number || 1}::E${ep.number}`;
        if (!dedupGroups.has(key)) dedupGroups.set(key, []);
        dedupGroups.get(key).push(ep);
    }

    let duplicatesRemoved = 0;
    for (const [key, list] of dedupGroups.entries()) {
        if (list.length <= 1) continue;
        list.sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
        const toDelete = list.slice(1);
        console.log(`🧹 Duplicado detectado en ${key}: manteniendo ${list[0].id}, eliminando ${toDelete.map(d => d.id).join(', ')}`);
        if (!dryRun) {
            for (const dup of toDelete) {
                const delRes = await makeSupabaseRequest(`premium_episodes?id=eq.${encodeURIComponent(dup.id)}`, 'DELETE');
                if (delRes.status >= 200 && delRes.status < 300) duplicatesRemoved++;
            }
        }
    }

    // 2. Agrupar episodios actuales por serie y temporada
    const bySeries = new Map();
    for (const ep of allEpisodes) {
        const sid = String(ep.series_id);
        if (!bySeries.has(sid)) bySeries.set(sid, new Map());
        const sn = Number(ep.season_number) || 1;
        if (!bySeries.get(sid).has(sn)) bySeries.get(sid).set(sn, new Set());
        bySeries.get(sid).get(sn).add(Number(ep.number));
    }

    // 3. Construir cola de reparación ordenada por prioridad:
    //    (a) Series con huecos dentro de temporadas existentes (ej. 1 -> 3)
    //    (b) Series vacías (0 episodios, ej. lupin)
    const gapTasks = [];
    const emptySeriesList = [];

    for (const s of allSeries) {
        const sid = String(s.id);
        if (targetSlugs && !targetSlugs.has(sid)) continue;

        const seasonMap = bySeries.get(sid);
        if (!seasonMap || seasonMap.size === 0) {
            emptySeriesList.push({ sid, title: s.title });
            continue;
        }

        const missingItems = [];
        const seasons = Array.from(seasonMap.keys()).sort((a, b) => a - b);

        for (const sn of seasons) {
            const epSet = seasonMap.get(sn);
            const maxEp = Math.max(...epSet);
            for (let e = 1; e <= maxEp; e++) {
                if (!epSet.has(e)) {
                    missingItems.push({ season: sn, number: e });
                }
            }
        }

        if (missingItems.length > 0) {
            gapTasks.push({ sid, title: s.title, missingItems, seasons });
        } else if (includeMissingSeasons && seasons[0] > 1) {
            gapTasks.push({ sid, title: s.title, missingItems: [], seasons, needsEarlierSeasons: true });
        }
    }

    // Priorizar series con MENOS huecos primero para completar la mayor cantidad de series rápidamente
    gapTasks.sort((a, b) => a.missingItems.length - b.missingItems.length);

    console.log(`📊 Diagnóstico:`);
    console.log(`   - Series totales: ${allSeries.length}`);
    console.log(`   - Series vacías (0 episodios): ${emptySeriesList.length}`);
    console.log(`   - Series con capítulos saltados: ${gapTasks.length}`);
    console.log(`   - Duplicados eliminados: ${duplicatesRemoved}`);

    if (dryRun) {
        console.log('\n[DRY RUN] Primeras 15 series con huecos:');
        for (const t of gapTasks.slice(0, 15)) {
            console.log(`  - ${t.sid}: faltan ${t.missingItems.map(m => `S${m.season}E${m.number}`).join(', ')}`);
        }
        console.log('\n[DRY RUN] Series vacías:');
        for (const e of emptySeriesList) {
            console.log(`  - ${e.sid} (${e.title})`);
        }
        return;
    }

    const chromePath = getChromePath();
    let repaired = 0;
    let failed = 0;

    // Fase A: Reparar capítulos saltados dentro de temporadas existentes
    if (mode === 'all' || mode === 'gaps') {
        for (const task of gapTasks) {
            if (repaired >= maxEpisodes) break;
            console.log(`\n🔍 Buscando fuente en Cuevana para '${task.sid}' (${task.missingItems.length} huecos)...`);
            const cuevanaMap = await fetchCuevanaEpisodesMap(task.sid);
            if (!cuevanaMap || cuevanaMap.size === 0) {
                console.log(`⚠️ No se encontró '${task.sid}' en Cuevana. Saltando...`);
                continue;
            }

            let targets = task.missingItems;
            if (includeMissingSeasons && task.needsEarlierSeasons) {
                const firstExistingSeason = task.seasons[0];
                targets = Array.from(cuevanaMap.values())
                    .filter(ep => ep.season < firstExistingSeason)
                    .sort((a, b) => (a.season - b.season) || (a.number - b.number));
            }

            for (const missing of targets) {
                if (repaired >= maxEpisodes) break;
                const key = `${missing.season}x${missing.number}`;
                const sourceEp = cuevanaMap.get(key);
                if (!sourceEp) {
                    console.log(`⚠️ Cuevana tampoco tiene ${task.sid} S${missing.season}E${missing.number}.`);
                    continue;
                }
                const ok = await downloadAndRegisterMissingEpisode(
                    task.sid,
                    missing.season,
                    missing.number,
                    sourceEp.epUrl,
                    chromePath
                );
                if (ok) repaired++;
                else failed++;
            }
        }
    }

    // Fase B: Poblar series completamente vacías (ej. lupin) en estricto orden numérico
    if ((mode === 'all' || mode === 'empty') && repaired < maxEpisodes) {
        for (const empty of emptySeriesList) {
            if (repaired >= maxEpisodes) break;
            console.log(`\n🆕 Poblando serie vacía '${empty.sid}' (${empty.title})...`);
            const cuevanaMap = await fetchCuevanaEpisodesMap(empty.sid);
            if (!cuevanaMap || cuevanaMap.size === 0) {
                console.log(`⚠️ No se encontró '${empty.sid}' en Cuevana. Saltando...`);
                continue;
            }
            const sortedEps = Array.from(cuevanaMap.values())
                .sort((a, b) => (a.season - b.season) || (a.number - b.number));

            for (const ep of sortedEps) {
                if (repaired >= maxEpisodes) break;
                const ok = await downloadAndRegisterMissingEpisode(
                    empty.sid,
                    ep.season,
                    ep.number,
                    ep.epUrl,
                    chromePath
                );
                if (ok) repaired++;
                else failed++;
            }
        }
    }

    console.log('\n======================================================');
    console.log(`🏁 REPARACIÓN FINALIZADA | ✅ Reparados: ${repaired} | ❌ Fallidos: ${failed} | 🧹 Duplicados: ${duplicatesRemoved}`);
    console.log('======================================================');
}

main()
    .then(() => process.exit(0))
    .catch((err) => { console.error(err); process.exit(1); });
