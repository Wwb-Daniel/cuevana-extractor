const puppeteer = require('puppeteer-core');
const https = require('https');
const { spawn, execSync } = require('child_process');
const os = require('os');
const fs = require('fs');
const { uploadToR2: uploadToR2Node } = require('./upload_to_r2');
const { cleanTitle, cleanDescription } = require('./metadata_cleaner');

// Configuración de descifrado del sitio
const XOR_KEY = 'a45f04ce-2394-47c3-b718-0ecd97ce51d6';
const SERVERS = {
    '1': 'https://tiktokshopping.xyz/v/',
    '2': 'https://filemoon.sx/e/',
    '3': 'https://martinshop.xyz/e/',
    '4': 'https://dood.li/e/'
};

const SUPABASE_URL = process.env.SUPABASE_PREMIUM_URL || 'https://pdvdnjmqgcprwntabvia.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_PREMIUM_ANON_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InBkdmRuam1xZ2NwcndudGFidmlhIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODI1NTgwNjIsImV4cCI6MjA5ODEzNDA2Mn0.8qcpYfWH9bwDrEQSKzbYvKOqlYpBQmqNWgykTQBXO60';

const R2_PUBLIC_URL = 'https://pub-77522f1e717f46bead2250b84f1ca547.r2.dev';

function getChromePath() {
    if (os.platform() === 'win32') {
        const paths = [
            'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
            'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
            process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe'
        ];
        for (const p of paths) {
            if (fs.existsSync(p)) return p;
        }
    } else if (os.platform() === 'linux') {
        const paths = [
            '/usr/bin/google-chrome',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser'
        ];
        for (const p of paths) {
            if (fs.existsSync(p)) return p;
        }
    }
    return null;
}

function fetchHtmlWithMeta(url, maxRedirects = 5) {
    return new Promise((resolve, reject) => {
        if (maxRedirects <= 0) return reject(new Error('Demasiados redireccionamientos'));
        https.get(url, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
            }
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

async function fetchHtml(url, maxRedirects = 5) {
    const res = await fetchHtmlWithMeta(url, maxRedirects);
    return res.html;
}

function decryptToken(tokenString) {
    try {
        // Los servidores con token (Hyper/Nebula) rotan de dominio constantemente
        // (tiktokshopping.xyz / martinshop.xyz ya no existen). Se usa el wrapper
        // oficial de Cuevana, que siempre embebe el dominio vigente en un iframe.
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
            const encodedVideo = tokenString.split('v=')[1].split('&')[0];
            return Buffer.from(encodedVideo, 'base64').toString('utf-8');
        }
        
        return null;
    } catch (e) {
        return null;
    }
}

// Referer real con el que el reproductor pidió cada stream
const STREAM_REFERERS = new Map();

async function extractM3u8(playerUrl) {
    console.log(`\n[Puppeteer] Abriendo el reproductor: ${playerUrl}...`);
    let browser;
    try {
        browser = await puppeteer.connect({
            browserURL: 'http://127.0.0.1:9222',
            defaultViewport: null
        });
        console.log('🤖 Conectado a Chrome existente en el puerto 9222.');
    } catch (err) {
        const chromePath = getChromePath();
        browser = await puppeteer.launch({
            executablePath: chromePath || undefined,
            headless: true,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--disable-web-security',
                '--disable-features=IsolateOrigins,site-per-process'
            ]
        });
    }

    let page;
    const streams = [];
    const seen = new Set();
    let activeEmbedReferer = playerUrl;

    try {
        page = await browser.newPage();
        await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');

        const captureStream = (url, referer) => {
            if (!url || seen.has(url)) return;
            let __pathname = '';
            try { __pathname = new URL(url).pathname; } catch (_) { return; }
            if (/\.m3u8$/i.test(__pathname) || /\.mp4$/i.test(__pathname)) {
                seen.add(url);
                const ref = referer || activeEmbedReferer || playerUrl;
                STREAM_REFERERS.set(url, ref);
                streams.push({ url, referer: ref, isMaster: /master/i.test(__pathname) });
                console.log(`✨ [Capturado] URL de Stream encontrada: ${url}`);
            }
        };

        page.on('request', request => {
            const url = request.url();
            const ref = request.headers()['referer'] || (request.frame() && request.frame().url()) || activeEmbedReferer;
            captureStream(url, ref);
        });

        page.on('response', response => {
            const url = response.url();
            const ref = response.request().headers()['referer'] || activeEmbedReferer;
            captureStream(url, ref);
        });

        try {
            await page.goto(playerUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
        } catch (e) {
            // Ignorar timeouts
        }

        await new Promise(resolve => setTimeout(resolve, 2500));

        // Si el wrapper embebe el reproductor real en un iframe (ej. morencius.com /v/ /e/), navegar directo a él
        if (streams.length === 0) {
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
                try {
                    await page.goto(iframeUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
                    await new Promise(resolve => setTimeout(resolve, 2000));
                    await page.evaluate(() => {
                        if (window.jwplayer && window.jwplayer()) {
                            window.jwplayer().play();
                        }
                    }).catch(() => {});
                    for (let i = 0; i < 12 && streams.length === 0; i++) {
                        await new Promise(resolve => setTimeout(resolve, 1000));
                    }
                } catch (e) {
                    console.log('[Puppeteer] Error en embed directo:', e.message);
                }
            }
        }

        if (streams.length === 0) {
            console.log('[Puppeteer] Intentando simular clicks...');
            try {
                await page.evaluate(() => {
                    if (window.jwplayer && window.jwplayer()) {
                        window.jwplayer().play();
                    }
                    const elements = [
                        document.querySelector('video'),
                        document.querySelector('.jw-video'),
                        document.querySelector('.jw-display-icon-container'),
                        document.querySelector('.play-button'),
                        document.body
                    ];
                    for (const el of elements) {
                        if (el) el.click();
                    }
                });
                const width = await page.evaluate(() => window.innerWidth);
                const height = await page.evaluate(() => window.innerHeight);
                await page.mouse.click(width / 2, height / 2);
                for (let i = 0; i < 8 && streams.length === 0; i++) {
                    await new Promise(resolve => setTimeout(resolve, 1000));
                }
            } catch (e) {
                console.log('Error al simular clicks:', e.message);
            }
        }
        if (streams.length > 0) {
            await new Promise(resolve => setTimeout(resolve, 1500));
        }
    } catch (e) {
        console.error('❌ Error en extracción de Puppeteer:', e.message);
    } finally {
        if (page) {
            try { await page.close(); } catch (_) {}
        }
        try {
            if (browser.process() !== null) {
                await browser.close();
            } else {
                await browser.disconnect();
            }
        } catch (_) {}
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

async function downloadAndRemux(stream, playerUrl, filename) {
    const streamUrl = (stream && typeof stream === 'object') ? stream.url : stream;
    const rawReferer = (stream && typeof stream === 'object' && stream.referer)
        ? stream.referer
        : (STREAM_REFERERS.get(streamUrl) || playerUrl);

    const refererCandidates = [];
    if (rawReferer) refererCandidates.push(rawReferer);
    try {
        const originRef = new URL(rawReferer || playerUrl).origin + '/';
        if (!refererCandidates.includes(originRef)) refererCandidates.push(originRef);
    } catch (_) {}

    const tempTs = `temp_episode_${Date.now()}.ts`;
    console.log(`\n📥 Descargando HLS a TS: ${tempTs}...`);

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
        console.error(`❌ Error en yt-dlp al descargar ${streamUrl}`);
        if (fs.existsSync(tempTs)) { try { fs.unlinkSync(tempTs); } catch (_) {} }
        return false;
    }

    console.log(`\n🔄 Remuxando con ffmpeg + faststart a ${filename}...`);
    try {
        let isFakePng = false;
        try {
            const fd = fs.openSync(tempTs, 'r');
            const header = Buffer.alloc(4);
            fs.readSync(fd, header, 0, 4, 0);
            fs.closeSync(fd);
            isFakePng = (header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4E && header[3] === 0x47);
        } catch (readErr) {
            console.log("Error leyendo cabecera del archivo temporal:", readErr.message);
        }

        if (isFakePng) {
            console.log("Detectada firma PNG falsa en los segmentos. Forzando demuxer mpegts...");
            execSync(`ffmpeg -y -f mpegts -i "${tempTs}" -c copy -movflags +faststart "${filename}"`, { stdio: 'inherit' });
        } else {
            console.log("Formato estándar detectado (auto-detect)...");
            execSync(`ffmpeg -y -i "${tempTs}" -c copy -movflags +faststart "${filename}"`, { stdio: 'inherit' });
        }

        if (fs.existsSync(tempTs)) fs.unlinkSync(tempTs);
        if (!fs.existsSync(filename)) return false;

        // Validar que el MP4 no tenga códec mp4v (PNG falso sin demuxear)
        const fdOut = fs.openSync(filename, 'r');
        const probe = Buffer.alloc(65536);
        const bytesRead = fs.readSync(fdOut, probe, 0, probe.length, 0);
        fs.closeSync(fdOut);
        const probeStr = probe.subarray(0, bytesRead).toString('latin1');
        if (probeStr.includes('mp4v') && !probeStr.includes('avc1')) {
            console.error('❌ El MP4 resultante contiene códec mp4v (PNG falso). Descartando.');
            try { fs.unlinkSync(filename); } catch (_) {}
            return false;
        }

        console.log(`✅ Remuxing exitoso.`);
        return true;
    } catch (err) {
        console.error(`❌ Error al remuxar con ffmpeg:`, err.message);
        if (fs.existsSync(tempTs)) { try { fs.unlinkSync(tempTs); } catch (_) {} }
        if (fs.existsSync(filename)) { try { fs.unlinkSync(filename); } catch (_) {} }
        return false;
    }
}

async function uploadToR2(filename) {
    console.log(`🤖 Subiendo a R2: ${filename}...`);
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            await uploadToR2Node(filename);
            return true;
        } catch (e) {
            console.error(`⚠️ Error en subida Node R2 (intento ${attempt}/3):`, e.message);
            if (attempt < 3) {
                await new Promise(r => setTimeout(r, 8000));
            }
        }
    }
    try {
        execSync(`python upload_to_r2.py "${filename}"`, { stdio: 'inherit' });
        return true;
    } catch (e) {
        console.error("❌ Falló la subida a R2 (fallback Python):", e.message);
        return false;
    }
}

function registerSeriesToSupabase(seriesData) {
    return new Promise((resolve, reject) => {
        const url = `${SUPABASE_URL}/rest/v1/premium_series`;
        const data = JSON.stringify(seriesData);
        
        const req = https.request(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'apikey': SUPABASE_KEY,
                'Authorization': `Bearer ${SUPABASE_KEY}`,
                'Prefer': 'resolution=merge-duplicates'
            }
        }, (res) => {
            res.on('end', () => resolve(true));
            res.resume();
        });
        
        req.on('error', () => resolve(false));
        req.write(data);
        req.end();
    });
}

// Función para registrar un episodio en Supabase, manejando duplicados
function registerEpisodeToSupabase(episodeData) {
    return new Promise((resolve, reject) => {
        const url = `${SUPABASE_URL}/rest/v1/premium_episodes`;
        const data = JSON.stringify(episodeData);
        
        const req = https.request(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'apikey': SUPABASE_KEY,
                'Authorization': `Bearer ${SUPABASE_KEY}`,
                'Prefer': 'resolution=merge-duplicates'
            }
        }, (res) => {
            res.on('end', () => resolve(true));
            res.resume();
        });
        
        req.on('error', () => resolve(false));
        req.write(data);
        req.end();
    });
}

function checkEpisodeExists(seriesId, season, episodeNum) {
    return new Promise((resolve) => {
        const url = `${SUPABASE_URL}/rest/v1/premium_episodes?series_id=eq.${encodeURIComponent(seriesId)}&season_number=eq.${season}&number=eq.${episodeNum}`;
        https.get(url, {
            headers: {
                'apikey': SUPABASE_KEY,
                'Authorization': `Bearer ${SUPABASE_KEY}`
            }
        }, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(data);
                    resolve(parsed && parsed.length > 0);
                } catch(e) {
                    resolve(false);
                }
            });
        }).on('error', () => resolve(false));
    });
}

// Extrae metadatos de la serie
async function getSeriesMetadata(seriesUrl, seriesSlug) {
    console.log(`\n🔍 Obteniendo metadatos de la serie...`);
    try {
        const html = await fetchHtml(seriesUrl);
        
        // 1. Título
        let title = seriesSlug.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
        const titleMatch = html.match(/<h1[^>]*>([^<]+)<\/h1>/);
        if (titleMatch) {
            title = titleMatch[1].replace('Serie', '').trim();
        }
        
        // 2. Poster y Backdrop
        let poster = '';
        let backdrop = '';
        const imgTags = reFindAll(html, /<img[^>]*src=["']?([^"'\s>]+)["']?/g);
        const tmdbPoster = imgTags.find(img => img.includes('image.tmdb.org/t/p/w1280/') || img.includes('image.tmdb.org/t/p/w200/'));
        if (tmdbPoster) {
            poster = tmdbPoster;
            backdrop = tmdbPoster;
        }
        
        // 3. Resumen — Múltiples estrategias de extracción
        let description = '';

        // 3a. Selector HTML directo: <div class="resumen"> o variantes
        const descMatch = html.match(/<div[^>]*class="[^"]*resumen[^"]*"[^>]*>([\s\S]*?)<\/div>/i)
            || html.match(/<p[^>]*class="[^"]*resumen[^"]*"[^>]*>([\s\S]*?)<\/p>/i)
            || html.match(/<div[^>]*class="[^"]*sinopsis[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
        if (descMatch) {
            description = descMatch[1].replace(/<[^>]*>/g, '').trim();
        }

        // 3b. Fallback: og:description meta tag
        if (!description || description.length < 30) {
            const ogMatch = html.match(/<meta[^>]*property="og:description"[^>]*content="([^"]{50,})"[^>]*>/i)
                || html.match(/<meta[^>]*content="([^"]{50,})"[^>]*property="og:description"[^>]*>/i);
            if (ogMatch) description = ogMatch[1].trim();
        }

        // 3c. Fallback: meta name="description"
        if (!description || description.length < 30) {
            const metaMatch = html.match(/<meta[^>]*name="description"[^>]*content="([^"]{50,})"[^>]*>/i)
                || html.match(/<meta[^>]*content="([^"]{50,})"[^>]*name="description"[^>]*>/i);
            if (metaMatch) description = metaMatch[1].trim();
        }

        
        // 4. Géneros
        const genres = [];
        const genreRegex = /href=["']?[^"'\s>]*genero=([^"'\s>]+)["']?/g;
        let match;
        while ((match = genreRegex.exec(html)) !== null) {
            const gen = decodeURIComponent(match[1]).trim();
            if (gen && !genres.includes(gen)) genres.push(gen);
        }
        
        // 5. Año
        let year = new Date().getFullYear();
        const yearMatch = html.match(/a?o de estreno<\/h2><p>La primera temporada fue publicada en el a?o (\d{4})/i) || html.match(/(\d{4})/);
        if (yearMatch) {
            year = parseInt(yearMatch[1]);
        }
        
        // 6. Actores
        let cast = '';
        const castMatch = html.match(/Actores<\/h2><p>([\s\S]*?)<\/p>/i);
        if (castMatch) {
            cast = castMatch[1].trim();
        }

        // 7. Rating real (score de TMDB que Cuevana muestra en la página)
        const rating = extractRating(html);
        const { title: cleanedTitle, extractedRating } = cleanTitle(title, { isSeries: true, slug: seriesSlug });
        const cleanedDescription = cleanDescription(description, cleanedTitle);
        
        return {
            id: seriesSlug,
            title: cleanedTitle,
            poster,
            backdrop,
            year,
            description: cleanedDescription,
            genres,
            cast,
            rating: rating || extractedRating || null
        };
    } catch(e) {
        console.error("Error al extraer metadatos de la serie:", e.message);
        return null;
    }
}

function reFindAll(text, regex) {
    const matches = [];
    let match;
    while ((match = regex.exec(text)) !== null) {
        matches.push(match[1]);
    }
    return matches;
}

/**
 * Extrae el rating/score real de la página HTML de Cuevana.
 * Cuevana muestra el score de TMDB como un número (ej. 8.2, 7.5).
 * Intenta múltiples patrones para mayor robustez.
 */
function extractRating(html) {
    if (!html) return null;

    // 1. Atributo data-score o data-rating (algunos temas lo usan)
    const dataScore = html.match(/data-score=["']([\d.]+)["']/i)
        || html.match(/data-rating=["']([\d.]+)["']/i);
    if (dataScore) {
        const val = parseFloat(dataScore[1]);
        if (!isNaN(val) && val > 0 && val <= 10) return val.toFixed(1);
    }

    // 2. Span/div con clase que contenga 'score', 'rating', 'nota', 'puntuacion'
    const classScore = html.match(/<[^>]*class="[^"]*(?:score|rating|nota|puntuacion|vote)[^"]*"[^>]*>\s*([\d.]+)\s*<\/[^>]+>/i);
    if (classScore) {
        const val = parseFloat(classScore[1]);
        if (!isNaN(val) && val > 0 && val <= 10) return val.toFixed(1);
    }

    // 3. Patron: "Puntuacion" o "Calificacion" seguido del número
    const labelScore = html.match(/(?:puntuaci[oó]n|calificaci[oó]n|vote[_\s]average|score)[^\d]*([\d.]{3,4})/i);
    if (labelScore) {
        const val = parseFloat(labelScore[1]);
        if (!isNaN(val) && val > 0 && val <= 10) return val.toFixed(1);
    }

    // 4. Patron generico: número decimal entre 5 y 9.9 junto a '/10' o '★'
    const genericScore = html.match(/([5-9]\.[0-9])\s*(?:\/\s*10|★|<\/span>\s*<span[^>]*>\s*\/\s*10)/i);
    if (genericScore) return parseFloat(genericScore[1]).toFixed(1);

    return null; // No encontrado — se guardará como null en la DB
}

// Procesa un episodio
async function processEpisode(episodeUrl, seriesId, season, episodeNum, ensureSeriesRegistered) {
    console.log(`\n================================================================`);
    const filename = `${seriesId}_S${season}E${episodeNum}.mp4`;
    console.log(`📺 PROCESANDO EPISODIO: Temporada ${season}, Episodio ${episodeNum}`);
    console.log(`URL: ${episodeUrl}`);
    console.log(`Archivo destino: ${filename}`);
    console.log(`================================================================`);
    
    // 1. Verificar si ya existe en Supabase
    const exists = await checkEpisodeExists(seriesId, season, episodeNum);
    if (exists) {
        console.log(`⏭️ Episodio ya registrado. Saltando descarga.`);
        return {
            series_id: seriesId,
            season_number: season,
            number: episodeNum,
            title: `Episodio ${episodeNum}`,
            url: `${R2_PUBLIC_URL}/${filename}`
        };
    }
    
    // 2. Extraer reproductores
    let html;
    try {
        html = await fetchHtml(episodeUrl);
    } catch (e) {
        console.error("❌ No se pudo cargar el HTML del episodio:", e.message);
        return null;
    }
    
    const regex = /data-server="([^"]+)"/g;
    let match;
    const playerUrls = [];
    while ((match = regex.exec(html)) !== null) {
        const decrypted = decryptToken(match[1]);
        if (decrypted && !playerUrls.includes(decrypted)) {
            playerUrls.push(decrypted);
        }
    }
    
    if (playerUrls.length === 0) {
        console.log(`⚠️ No se encontraron servidores en el episodio ${season}x${episodeNum}.`);
        return null;
    }
    
    console.log(`Se encontraron ${playerUrls.length} servidores de video.`);
    
    // 3. Intentar extraer de reproductores (probando TODOS los streams capturados por servidor)
    let downloaded = false;
    for (const playerUrl of playerUrls) {
        console.log(`🎯 Extrayendo de: ${playerUrl}`);
        const streams = await extractM3u8(playerUrl);
        if (streams && streams.length > 0) {
            for (const streamObj of streams) {
                console.log(`✨ Probando stream: ${streamObj.url}`);
                downloaded = await downloadAndRemux(streamObj, playerUrl, filename);
                if (downloaded) break;
            }
            if (downloaded) break;
        }
    }
    
    if (!downloaded) {
        console.error(`❌ Falló la descarga de este episodio en todos los servidores.`);
        return null;
    }
    
    // 4. Subir a R2
    const uploaded = await uploadToR2(filename);
    if (!uploaded) {
        if (fs.existsSync(filename)) { try { fs.unlinkSync(filename); } catch (_) {} }
        return null;
    }
    
    // Eliminar archivo local
    if (fs.existsSync(filename)) fs.unlinkSync(filename);

    // 4b. Asegurar que la serie exista en premium_series SOLO cuando ya tenemos un episodio listo
    if (typeof ensureSeriesRegistered === 'function') {
        await ensureSeriesRegistered();
    }
    
    const episodeData = {
        series_id: seriesId,
        season_number: season,
        number: episodeNum,
        title: `Episodio ${episodeNum}`,
        url: `${R2_PUBLIC_URL}/${filename}`,
        duration: '45m',
        description: `Temporada ${season} - Episodio ${episodeNum}`,
        created_at: new Date().toISOString()
    };
    
    // 5. Registrar en Supabase
    const registered = await registerEpisodeToSupabase(episodeData);
    if (registered) {
        console.log(`✅ Episodio registrado con éxito en la base de datos.`);
        return episodeData;
    } else {
        console.error(`❌ Error al registrar el episodio en Supabase.`);
        return null;
    }
}

function resolveRelativeUrl(link, baseOrigin) {
    if (!link) return link;
    if (link.startsWith('http://') || link.startsWith('https://')) return link;
    if (link.startsWith('//')) return 'https:' + link;
    return baseOrigin + (link.startsWith('/') ? link : '/' + link);
}

async function main() {
    const seriesUrl = process.argv[2];
    const seasonsArg = process.argv[3] || 'all'; // 'all' o '1' o '1,2'
    const episodesArg = process.argv[4] || 'all'; // 'all' o '1' o '1-3'
    
    if (!seriesUrl) {
        console.log('Uso: node cuevana_series_extractor.js [URL_SERIE] [SEASONS_OPCIONAL] [EPISODES_OPCIONAL]');
        console.log('Ejemplos:');
        console.log('  node cuevana_series_extractor.js https://cuevana3q.pro/serie/lupin all all');
        console.log('  node cuevana_series_extractor.js https://cuevana3q.pro/serie/lupin 1 1-3');
        process.exit(1);
    }
    
    const seriesSlug = seriesUrl.split('/serie/')[1].split('/')[0].split('?')[0];
    console.log(`🤖 Iniciando extractor de series para: ${seriesSlug}`);
    
    // 1. Obtener HTML (siguiendo redirecciones 301/302) y metadatos de la serie
    const { html, finalUrl } = await fetchHtmlWithMeta(seriesUrl);
    const baseOrigin = new URL(finalUrl || seriesUrl).origin;
    console.log(`🌐 URL efectiva tras redirecciones: ${finalUrl}`);

    const seriesMetadata = await getSeriesMetadata(finalUrl || seriesUrl, seriesSlug);
    if (!seriesMetadata) {
        console.error("❌ No se pudieron obtener metadatos de la serie. Abortando.");
        process.exit(1);
    }
    
    // Registrar serie en Supabase de forma diferida (solo al subir al menos 1 episodio válido)
    let seriesRegistered = false;
    const ensureSeriesRegistered = async () => {
        if (seriesRegistered) return;
        console.log(`💾 Registrando serie '${seriesMetadata.title}' en premium_series...`);
        await registerSeriesToSupabase(seriesMetadata);
        seriesRegistered = true;
    };
    
    // 2. Obtener lista de temporadas disponibles y ordenarlas NUMÉRICAMENTE
    const rawSeasonLinks = Array.from(new Set(
        reFindAll(html, /href=["']?([^"'\s>]*(?:temporada-\d+))["']?/g)
            .map(l => resolveRelativeUrl(l, baseOrigin))
    ));
    const seasonEntries = rawSeasonLinks
        .map(link => {
            const m = link.match(/temporada-(\d+)/);
            return m ? { link, seasonNum: parseInt(m[1], 10) } : null;
        })
        .filter(Boolean)
        .sort((a, b) => a.seasonNum - b.seasonNum);

    // Deduplicar por seasonNum
    const uniqueSeasons = [];
    const seenSeasons = new Set();
    for (const s of seasonEntries) {
        if (!seenSeasons.has(s.seasonNum)) {
            seenSeasons.add(s.seasonNum);
            uniqueSeasons.push(s);
        }
    }
    console.log(`Se encontraron ${uniqueSeasons.length} temporadas disponibles.`);
    
    // Filtrar temporadas según el argumento
    const seasonsFilter = seasonsArg.toLowerCase() === 'all' 
        ? null 
        : seasonsArg.split(',').map(s => parseInt(s.trim(), 10));
        
    for (const { link: seasonLink, seasonNum } of uniqueSeasons) {
        if (seasonsFilter && !seasonsFilter.includes(seasonNum)) {
            console.log(`⏭️ Saltando Temporada ${seasonNum} por filtro.`);
            continue;
        }
        
        console.log(`\n=========================================`);
        console.log(`📂 PROCESANDO TEMPORADA ${seasonNum}`);
        console.log(`URL de Temporada: ${seasonLink}`);
        console.log(`=========================================`);
        
        // Obtener episodios de la temporada (siguiendo redirecciones)
        const { html: seasonHtml, finalUrl: finalSeasonUrl } = await fetchHtmlWithMeta(seasonLink);
        const seasonOrigin = new URL(finalSeasonUrl || seasonLink).origin;
        const episodeLinks = Array.from(new Set(
            reFindAll(seasonHtml, /href=["']?([^"'\s>]*(?:episodio-\d+x\d+))["']?/g)
                .map(l => resolveRelativeUrl(l, seasonOrigin))
        ));
        console.log(`Se encontraron ${episodeLinks.length} episodios en la Temporada ${seasonNum}.`);
        
        // Parsear filtros de episodios
        let allowedEpisodes = null;
        if (episodesArg.toLowerCase() !== 'all') {
            allowedEpisodes = [];
            if (episodesArg.includes('-')) {
                const parts = episodesArg.split('-');
                const start = parseInt(parts[0], 10);
                const end = parseInt(parts[1], 10);
                for (let i = start; i <= end; i++) allowedEpisodes.push(i);
            } else {
                allowedEpisodes = episodesArg.split(',').map(e => parseInt(e.trim(), 10));
            }
        }
        
        // Ordenar episodios NUMÉRICAMENTE y deduplicar por (season, number)
        const parsedMap = new Map();
        for (const link of episodeLinks) {
            const m = link.match(/episodio-(\d+)x(\d+)/);
            if (!m) continue;
            const season = parseInt(m[1], 10);
            const number = parseInt(m[2], 10);
            const key = `${season}x${number}`;
            if (!parsedMap.has(key)) {
                parsedMap.set(key, { url: link, season, number });
            }
        }
        const parsedEpisodes = Array.from(parsedMap.values())
            .sort((a, b) => (a.season - b.season) || (a.number - b.number));
        
        // Descargar episodios secuencialmente en estricto orden numérico
        for (const ep of parsedEpisodes) {
            if (allowedEpisodes && !allowedEpisodes.includes(ep.number)) {
                console.log(`⏭️ Saltando Episodio ${ep.season}x${ep.number} por filtro.`);
                continue;
            }
            
            try {
                await processEpisode(ep.url, seriesSlug, ep.season, ep.number, ensureSeriesRegistered);
            } catch (epError) {
                console.error(`❌ Error crítico procesando episodio ${ep.season}x${ep.number}:`, epError.message);
                console.log('Esperando 5 segundos para que Puppeteer se limpie antes de continuar...');
                await new Promise(resolve => setTimeout(resolve, 5000));
            }
        }
    }
    
    console.log(`\n🎉 Extracción de la serie "${seriesMetadata.title}" completada.`);
}

function sortedUnique(arr) {
    return Array.from(new Set(arr)).sort();
}

// Salir explícitamente: handles abiertos (Chrome/sockets keep-alive) impedían que el proceso terminara
main()
    .then(() => process.exit(0))
    .catch((err) => { console.error(err); process.exit(1); });
