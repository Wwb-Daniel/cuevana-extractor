const puppeteer = require('puppeteer-core');
const os = require('os');
const fs = require('fs');
const https = require('https');
const { spawn, execSync } = require('child_process');
const { uploadToR2: uploadToR2Node } = require('./upload_to_r2');
const { cleanTitle, cleanDescription, cleanDuration } = require('./metadata_cleaner');

// Cargar .env.local si existe para facilitar la ejecución local
try {
    const path = require('path');
    const envPath = path.resolve(__dirname, '../Cinema-main/Cinema-main/.env.local');
    if (fs.existsSync(envPath)) {
        const envContent = fs.readFileSync(envPath, 'utf-8');
        envContent.split('\n').forEach(line => {
            const match = line.match(/^\s*([\w.-]+)\s*=\s*(.*)?\s*$/);
            if (match) {
                const key = match[1];
                let value = match[2] || '';
                if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
                if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1);
                
                // Mapear variables para compatibilidad
                if (key.includes('SUPABASE_PREMIUM_URL')) {
                    process.env.SUPABASE_PREMIUM_URL = value;
                }
                if (key.includes('SUPABASE_PREMIUM_ANON_KEY')) {
                    process.env.SUPABASE_PREMIUM_ANON_KEY = value;
                }
            }
        });
    }
} catch (e) {
    // Silencioso
}

const XOR_KEY = 'a45f04ce-2394-47c3-b718-0ecd97ce51d6';
const SERVERS = {
    '1': 'https://tiktokshopping.xyz/v/',
    '2': 'https://filemoon.sx/e/',
    '3': 'https://martinshop.xyz/e/',
    '4': 'https://dood.li/e/'
};

const SUPABASE_URL = process.env.SUPABASE_PREMIUM_URL || 'https://pdvdnjmqgcprwntabvia.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_PREMIUM_ANON_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InBkdmRuam1xZ2NwcndudGFidmlhIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODI1NTgwNjIsImV4cCI6MjA5ODEzNDA2Mn0.8qcpYfWH9bwDrEQSKzbYvKOqlYpBQmqNWgykTQBXO60';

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

function fetchHtml(url, maxRedirects = 5) {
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
                return fetchHtml(redirectUrl, maxRedirects - 1).then(resolve).catch(reject);
            }
            let data = '';
            res.on('data', (chunk) => data += chunk);
            res.on('end', () => resolve(data));
        }).on('error', (err) => reject(err));
    });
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

async function extractM3u8(playerUrl, chromePath) {
    console.log(`[Puppeteer] Abriendo el reproductor: ${playerUrl}...`);
    let browser;
    try {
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
    } catch (err) {
        console.error("Error al iniciar Puppeteer:", err.message);
        return [];
    }

    const page = await browser.newPage();
    // Cerrar popups de publicidad (sin tocar la página principal)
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
            console.log(`✨ [Capturado] URL de Stream encontrada: ${u}`);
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
        console.log('[Puppeteer] Error en navegación de reproductor:', e.message);
    } finally {
        await browser.close();
    }
    // Priorizar master.m3u8, luego otros m3u8, luego mp4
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
    const rawReferer = (stream && typeof stream === 'object' && stream.referer) ? stream.referer : playerUrl;

    const refererCandidates = [];
    if (rawReferer) refererCandidates.push(rawReferer);
    try {
        const originRef = new URL(rawReferer || playerUrl).origin + '/';
        if (!refererCandidates.includes(originRef)) refererCandidates.push(originRef);
    } catch (_) {}

    const tempTs = `temp_${Date.now()}.ts`;
    console.log(`\n📥 Descargando HLS a TS temporal: ${tempTs}...`);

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

        const fdOut = fs.openSync(filename, 'r');
        const probe = Buffer.alloc(65536);
        const bytesRead = fs.readSync(fdOut, probe, 0, probe.length, 0);
        fs.closeSync(fdOut);
        const probeStr = probe.subarray(0, bytesRead).toString('latin1');
        if (probeStr.includes('mp4v') && !probeStr.includes('avc1')) {
            console.error('❌ MP4 resultante con códec mp4v (PNG falso). Descartando.');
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

async function uploadFileToR2(filename) {
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            console.log(`📤 Subiendo a R2 vía Node (intento ${attempt}/3)...`);
            await uploadToR2Node(filename);
            return true;
        } catch (uploadErr) {
            console.error(`⚠️ Error en intento ${attempt} de subida a R2:`, uploadErr.message);
            if (attempt < 3) {
                await new Promise(r => setTimeout(r, 8000));
            }
        }
    }
    try {
        execSync(`python upload_to_r2.py "${filename}"`, { stdio: 'inherit' });
        return true;
    } catch (pyErr) {
        console.error('❌ Falló subida a R2 (fallback Python):', pyErr.message);
        return false;
    }
}

// REST API Helpers
function makeSupabaseRequest(path, method, data = null) {
    return new Promise((resolve) => {
        const url = `${SUPABASE_URL}/rest/v1/${path}`;
        const options = {
            method: method,
            headers: {
                'apikey': SUPABASE_KEY,
                'Authorization': `Bearer ${SUPABASE_KEY}`,
                'Content-Type': 'application/json'
            }
        };
        if (method === 'POST') {
            options.headers['Prefer'] = 'resolution=merge-duplicates';
        }
        
        const req = https.request(url, options, (res) => {
            let body = '';
            res.on('data', (chunk) => body += chunk);
            res.on('end', () => {
                try {
                    resolve({ status: res.statusCode, data: body ? JSON.parse(body) : [] });
                } catch (e) {
                    resolve({ status: res.statusCode, data: [] });
                }
            });
        });
        req.on('error', (e) => {
            resolve({ status: 500, error: e.message });
        });
        if (data) req.write(JSON.stringify(data));
        req.end();
    });
}

const generateSlug = (title) => {
    return title
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[^a-z0-9\s-]/g, "")
        .replace(/\s+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "");
}

/**
 * Extrae el rating/score real desde el HTML de Cuevana.
 * Prueba múltiples patrones para cubrir variaciones del tema.
 */
function extractRatingFromHtml(html) {
    if (!html) return null;
    // 1. data-score o data-rating como atributo HTML
    const dataAttr = html.match(/data-(?:score|rating)=["']([\d.]+)["']/i);
    if (dataAttr) { const v = parseFloat(dataAttr[1]); if (v > 0 && v <= 10) return v.toFixed(1); }
    // 2. Clase que sugiere calificación
    const classEl = html.match(/<[^>]*class="[^"]*(?:score|rating|nota|puntuacion|vote)[^"]*"[^>]*>\s*([\d.]+)\s*<\/[^>]+>/i);
    if (classEl) { const v = parseFloat(classEl[1]); if (v > 0 && v <= 10) return v.toFixed(1); }
    // 3. Etiqueta de texto + número
    const labelEl = html.match(/(?:puntuaci[oó]n|calificaci[oó]n|vote[_\s]average|score)[^\d]*([\d.]{3,4})/i);
    if (labelEl) { const v = parseFloat(labelEl[1]); if (v > 0 && v <= 10) return v.toFixed(1); }
    // 4. Número decimal junto a /10 o estrella
    const generic = html.match(/([5-9]\.[0-9])\s*(?:\/\s*10|★)/i);
    if (generic) return parseFloat(generic[1]).toFixed(1);
    return null;
}

async function scrapeSeriesMetadata(seriesUrl, chromePath) {
    console.log(`[Puppeteer] Obteniendo metadatos de serie: ${seriesUrl}`);
    let browser;
    try {
        browser = await puppeteer.launch({
            executablePath: chromePath || undefined,
            headless: true,
            args: ['--no-sandbox', '--disable-setuid-sandbox']
        });
        const page = await browser.newPage();
        await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');
        await page.goto(seriesUrl, { waitUntil: 'networkidle2', timeout: 30000 });
        
        const metadata = await page.evaluate(() => {
            const title = (document.querySelector('h1')?.innerText?.trim() || '').replace(/\s+\d{1,2}\.\d\s*$/, '').trim(); // quitar rating final

            // 1. Sinopsis: Intentar selectores específicos primero
            let description = '';
            const resumenEl = document.querySelector('.resumen, [class*="resumen"], .sinopsis, [class*="sinopsis"]');
            if (resumenEl && resumenEl.innerText.trim().length > 50) {
                description = resumenEl.innerText.trim();
            }
            // 2. Fallback: og:description (meta tag - muy confiable)
            if (!description) {
                const ogDesc = document.querySelector('meta[property="og:description"]');
                if (ogDesc && ogDesc.content && ogDesc.content.trim().length > 50) {
                    description = ogDesc.content.trim();
                }
            }
            // 3. Fallback: meta description
            if (!description) {
                const metaDesc = document.querySelector('meta[name="description"]');
                if (metaDesc && metaDesc.content && metaDesc.content.trim().length > 50) {
                    description = metaDesc.content.trim();
                }
            }
            // 4. Último recurso: primer párrafo con suficiente texto que no sea nav
            if (!description) {
                const paragraphs = Array.from(document.querySelectorAll('article p, main p, .content p'));
                const descriptionEl = paragraphs.find(p => p.innerText && p.innerText.trim().length > 100);
                description = descriptionEl ? descriptionEl.innerText.trim() : '';
            }
            
            const imgs = Array.from(document.querySelectorAll('img'));
            const posterImg = imgs.find(img => img.src && img.src.includes('image.tmdb.org/t/p/w200/'));
            const backdropImg = imgs.find(img => img.src && img.src.includes('image.tmdb.org/t/p/w1280/'));
            
            const poster = posterImg ? posterImg.src : '';
            const backdrop = backdropImg ? backdropImg.src : (posterImg ? posterImg.src : '');
            
            const genres = [];
            document.querySelectorAll('a').forEach(el => {
                if (el.href && el.href.includes('genero=')) genres.push(el.innerText.trim());
            });
            
            let year = null;
            const allElements = Array.from(document.querySelectorAll('*'));
            const yearBlock = allElements.find(el => el.innerText && el.innerText.includes('Año de estreno'));
            if (yearBlock) {
                const nextSibling = yearBlock.nextElementSibling;
                if (nextSibling) {
                    const m = nextSibling.innerText.match(/\b(19\d{2}|20\d{2})\b/);
                    if (m) year = parseInt(m[1]);
                }
                if (!year) {
                    const m = yearBlock.innerText.match(/\b(19\d{2}|20\d{2})\b/);
                    if (m) year = parseInt(m[1]);
                }
            }
            if (!year) {
                const titleMatch = document.title.match(/\((19\d{2}|20\d{2})\)/);
                if (titleMatch) year = parseInt(titleMatch[1]);
            }
            if (!year) {
                const metaText = document.querySelector('.meta, .info, .entry-content')?.innerText || '';
                const m = metaText.match(/\b(19\d{2}|20\d{2})\b/);
                if (m) year = parseInt(m[1]);
            }
            if (!year) year = new Date().getFullYear();

            // Rating: buscar en el DOM (score de TMDB que muestra Cuevana)
            let rating = null;
            // a) atributo data-score/data-rating
            const scoreEl = document.querySelector('[data-score], [data-rating], [class*="score"], [class*="rating"], [class*="nota"], [class*="puntuacion"]');
            if (scoreEl) {
                const raw = scoreEl.dataset.score || scoreEl.dataset.rating || scoreEl.innerText.trim();
                const parsed = parseFloat(raw);
                if (!isNaN(parsed) && parsed > 0 && parsed <= 10) rating = parsed.toFixed(1);
            }
            // b) Texto con /10
            if (!rating) {
                const allText = document.body.innerText;
                const m = allText.match(/([5-9]\.[0-9])\s*\/\s*10/);
                if (m) rating = parseFloat(m[1]).toFixed(1);
            }
            
            return { title, description, poster, backdrop, genres, year, rating };
        });
        
        await browser.close();
        const urlSlug = (() => { try { return new URL(seriesUrl).pathname.split('/').filter(Boolean).pop() || ''; } catch (_) { return ''; } })();
        const { title: cleanedTitle, extractedRating } = cleanTitle(metadata.title, { isSeries: true, slug: urlSlug });
        return {
            ...metadata,
            title: cleanedTitle,
            description: cleanDescription(metadata.description, cleanedTitle),
            rating: metadata.rating || extractedRating || null
        };
    } catch (e) {
        console.error("Error al extraer metadatos de serie:", e.message);
        if (browser) await browser.close();
        return null;
    }
}

async function scrapeMovieMetadata(movieUrl, chromePath) {
    console.log(`[Puppeteer] Obteniendo metadatos de película: ${movieUrl}`);
    let browser;
    try {
        browser = await puppeteer.launch({
            executablePath: chromePath || undefined,
            headless: true,
            args: ['--no-sandbox', '--disable-setuid-sandbox']
        });
        const page = await browser.newPage();
        await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');
        await page.goto(movieUrl, { waitUntil: 'networkidle2', timeout: 30000 });
        
        const metadata = await page.evaluate(() => {
            const title = (document.querySelector('h1')?.innerText?.trim() || '').replace(/\s+\d{1,2}\.\d\s*$/, '').trim(); // quitar rating final

            // 1. Sinopsis: Intentar selectores específicos primero
            let description = '';
            const resumenEl = document.querySelector('.resumen, [class*="resumen"], .sinopsis, [class*="sinopsis"]');
            if (resumenEl && resumenEl.innerText.trim().length > 50) {
                description = resumenEl.innerText.trim();
            }
            // 2. Fallback: og:description (meta tag)
            if (!description) {
                const ogDesc = document.querySelector('meta[property="og:description"]');
                if (ogDesc && ogDesc.content && ogDesc.content.trim().length > 50) {
                    description = ogDesc.content.trim();
                }
            }
            // 3. Fallback: meta description
            if (!description) {
                const metaDesc = document.querySelector('meta[name="description"]');
                if (metaDesc && metaDesc.content && metaDesc.content.trim().length > 50) {
                    description = metaDesc.content.trim();
                }
            }
            // 4. Último recurso: primer párrafo largo
            if (!description) {
                const paragraphs = Array.from(document.querySelectorAll('article p, main p, .content p'));
                const descriptionEl = paragraphs.find(p => p.innerText && p.innerText.trim().length > 100);
                description = descriptionEl ? descriptionEl.innerText.trim() : '';
            }
            
            const imgs = Array.from(document.querySelectorAll('img'));
            const posterImg = imgs.find(img => img.src && img.src.includes('image.tmdb.org/t/p/w200/'));
            const backdropImg = imgs.find(img => img.src && img.src.includes('image.tmdb.org/t/p/w1280/'));
            
            const poster = posterImg ? posterImg.src : '';
            const backdrop = backdropImg ? backdropImg.src : (posterImg ? posterImg.src : '');
            
            const genres = [];
            document.querySelectorAll('a').forEach(el => {
                if (el.href && el.href.includes('genero=')) genres.push(el.innerText.trim());
            });
            
            let duration = '1h 45m';
            document.querySelectorAll('p, span, div').forEach(el => {
                const text = el.innerText || '';
                const match = text.match(/\b(\d+h\s*\d*m)\b/);
                if (match) duration = match[1];
            });
            
            let year = null;
            const allElements = Array.from(document.querySelectorAll('*'));
            const yearBlock = allElements.find(el => el.innerText && el.innerText.includes('Año de estreno'));
            if (yearBlock) {
                const nextSibling = yearBlock.nextElementSibling;
                if (nextSibling) {
                    const m = nextSibling.innerText.match(/\b(19\d{2}|20\d{2})\b/);
                    if (m) year = parseInt(m[1]);
                }
                if (!year) {
                    const m = yearBlock.innerText.match(/\b(19\d{2}|20\d{2})\b/);
                    if (m) year = parseInt(m[1]);
                }
            }
            if (!year) {
                const titleMatch = document.title.match(/\((19\d{2}|20\d{2})\)/);
                if (titleMatch) year = parseInt(titleMatch[1]);
            }
            if (!year) {
                const metaText = document.querySelector('.meta, .info, .entry-content')?.innerText || '';
                const m = metaText.match(/\b(19\d{2}|20\d{2})\b/);
                if (m) year = parseInt(m[1]);
            }
            if (!year) year = new Date().getFullYear();

            // Rating: buscar en el DOM
            let rating = null;
            const scoreEl = document.querySelector('[data-score], [data-rating], [class*="score"], [class*="rating"], [class*="nota"], [class*="puntuacion"]');
            if (scoreEl) {
                const raw = scoreEl.dataset.score || scoreEl.dataset.rating || scoreEl.innerText.trim();
                const parsed = parseFloat(raw);
                if (!isNaN(parsed) && parsed > 0 && parsed <= 10) rating = parsed.toFixed(1);
            }
            if (!rating) {
                const allText = document.body.innerText;
                const m = allText.match(/([5-9]\.[0-9])\s*\/\s*10/);
                if (m) rating = parseFloat(m[1]).toFixed(1);
            }
            
            return { title, description, poster, backdrop, genres, duration, year, rating };
        });
        
        await browser.close();
        const urlSlug = (() => { try { return new URL(movieUrl).pathname.split('/').filter(Boolean).pop() || ''; } catch (_) { return ''; } })();
        const { title: cleanedTitle, extractedRating } = cleanTitle(metadata.title, { isSeries: false, slug: urlSlug });
        return {
            ...metadata,
            title: cleanedTitle,
            description: cleanDescription(metadata.description, cleanedTitle),
            duration: cleanDuration(metadata.duration, '1h 45m'),
            rating: metadata.rating || extractedRating || null
        };
    } catch (e) {
        console.error("Error al extraer metadatos de película:", e.message);
        if (browser) await browser.close();
        return null;
    }
}

async function syncMovies(chromePath) {
    console.log("\n==========================================");
    console.log("🎬 INICIANDO SINCRO DE PELÍCULAS NUEVAS");
    console.log("==========================================");
    
    let html;
    try {
        html = await fetchHtml('https://cuevana3i.sbs/peliculas');
    } catch (e) {
        console.error("Error al obtener catálogo de películas:", e.message);
        return;
    }
    
    const regexLink = /href=["']?([^"'\s>]*\/pelicula\/[^"'\s>]+)["']?[^>]*>[\s\S]*?<div class="item-detail"><p>([^<]+)<\/p><\/div>/g;
    let match;
    const candidates = [];
    
    while ((match = regexLink.exec(html)) !== null) {
        let url = match[1];
        const title = match[2].trim();
        if (!url.startsWith('http')) url = 'https://cuevana3i.sbs' + url;
        if (!candidates.some(c => c.url === url)) {
            candidates.push({ url, title });
        }
    }
    
    console.log(`Se encontraron ${candidates.length} películas en portada.`);
    
    let added = 0;
    for (const candidate of candidates) {
        if (added >= 3) {
            console.log("⚠️ Se alcanzó el límite de 3 películas agregadas por ejecución. Terminando...");
            break;
        }
        const slug = generateSlug(candidate.title || candidate.url.split('/').pop());
        
        // Verificar existencia en DB
        const check = await makeSupabaseRequest(`premium_movies?id=eq.${slug}`, 'GET');
        if (check.data && check.data.length > 0) {
            console.log(`⏭️ La película '${candidate.title}' ya existe. Saltando...`);
            continue;
        }
        
        console.log(`📥 Procesando nueva película: ${candidate.title}`);
        
        // Obtener metadatos
        const metadata = await scrapeMovieMetadata(candidate.url, chromePath);
        if (!metadata || !metadata.title) {
            console.log("⚠️ Falló extracción de metadatos. Saltando...");
            continue;
        }
        
        // Obtener reproductores
        let movieHtml;
        try {
            movieHtml = await fetchHtml(candidate.url);
        } catch (e) {
            console.error("Error al obtener reproductores:", e.message);
            continue;
        }
        
        const regexServer = /data-server="([^"]+)"/g;
        let matchServer;
        const playerUrls = [];
        while ((matchServer = regexServer.exec(movieHtml)) !== null) {
            const decrypted = decryptToken(matchServer[1]);
            if (decrypted && !playerUrls.includes(decrypted)) playerUrls.push(decrypted);
        }
        
        let success = false;
        for (const playerUrl of playerUrls) {
            const streams = await extractM3u8(playerUrl, chromePath);
            if (streams && streams.length > 0) {
                const cleanTitle = slug.replace(/[^a-zA-Z0-9]/g, '_') + '.mp4';
                const downloaded = await downloadAndRemux(streams[0], playerUrl, cleanTitle);
                
                if (downloaded) {
                    console.log(`📤 Subiendo '${cleanTitle}' a Cloudflare R2...`);
                    try {
                        let uploadSuccess = false;
                        for (let attempt = 1; attempt <= 3; attempt++) {
                            try {
                                console.log(`📤 Subiendo a R2 (intento ${attempt}/3)...`);
                                execSync(`python upload_to_r2.py "${cleanTitle}"`, { stdio: 'inherit' });
                                uploadSuccess = true;
                                break;
                            } catch (uploadErr) {
                                console.error(`⚠️ Error en intento ${attempt} de subida a R2:`, uploadErr.message);
                                if (attempt < 3) {
                                    console.log('Esperando 10 segundos antes de reintentar...');
                                    await new Promise(r => setTimeout(r, 10000));
                                }
                            }
                        }
                        
                        if (!uploadSuccess) {
                            throw new Error(`Command failed: python upload_to_r2.py "${cleanTitle}"`);
                        }
                        
                        if (fs.existsSync(cleanTitle)) fs.unlinkSync(cleanTitle);
                        
                        const movieRecord = {
                            id: slug,
                            title: metadata.title,
                            url: `https://pub-77522f1e717f46bead2250b84f1ca547.r2.dev/${cleanTitle}`,
                            poster: metadata.poster || 'https://cuevana3i.sbs/cuevana3.png',
                            backdrop: metadata.backdrop || metadata.poster || 'https://cuevana3i.sbs/cuevana3.png',
                            year: metadata.year || new Date().getFullYear(),
                            duration: metadata.duration,
                            genres: metadata.genres,
                            cast: '',
                            description: metadata.description || 'Sin descripción disponible.',
                            rating: metadata.rating || null,
                            quality: '4K Ultra HD',
                            is_featured: false,
                            created_at: new Date().toISOString()
                        };
                        
                        const res = await makeSupabaseRequest('premium_movies', 'POST', movieRecord);
                        if (res.status === 201 || res.status === 200 || res.status === 204) {
                            console.log(`🎉 Película '${metadata.title}' registrada con éxito.`);
                            success = true;
                            added++;
                            break;
                        } else {
                            console.error(`❌ Error al registrar película en Supabase (status ${res.status}):`, res.data);
                        }
                    } catch (err) {
                        console.error("Error al subir o registrar película:", err.message);
                    }
                }
            }
        }
        if (!success) {
            console.log(`❌ No se pudo descargar la película '${candidate.title}' en ningún servidor.`);
        }
    }
}

async function syncSeriesAndEpisodes(chromePath) {
    console.log("\n==========================================");
    console.log("📺 INICIANDO SINCRO DE SERIES Y CAPÍTULOS");
    console.log("==========================================");
    
    let html;
    try {
        html = await fetchHtml('https://cuevana3i.sbs/episodios/recientes');
    } catch (e) {
        console.error("Error al obtener lista de episodios recientes:", e.message);
        return;
    }
    
    // Captura links con formato: /serie/<slug>/episodio-<season>x<episode>
    const regexEp = /href=["']?([^"'\s>]*\/serie\/([^"'\s>]+)\/episodio-(\d+)x(\d+))["']?/g;
    let match;
    const candidates = [];
    
    while ((match = regexEp.exec(html)) !== null) {
        const epUrl = match[1];
        const seriesSlug = match[2];
        const season = parseInt(match[3]);
        const episode = parseInt(match[4]);
        
        if (!candidates.some(c => c.seriesSlug === seriesSlug && c.season === season && c.episode === episode)) {
            candidates.push({ epUrl, seriesSlug, season, episode });
        }
    }
    
    // Ordenar candidatos en estricto orden numérico por serie (evita saltos 1 -> 3 o 1x10 antes de 1x2)
    candidates.sort((a, b) => {
        if (a.seriesSlug === b.seriesSlug) {
            return (a.season - b.season) || (a.episode - b.episode);
        }
        return 0;
    });

    console.log(`Se encontraron ${candidates.length} episodios recientes en la lista.`);
    
    let added = 0;
    for (const candidate of candidates) {
        if (added >= 5) {
            console.log("⚠️ Se alcanzó el límite de 5 episodios agregados por ejecución. Terminando...");
            break;
        }
        // a. Verificar si el episodio ya existe
        const epCheck = await makeSupabaseRequest(`premium_episodes?series_id=eq.${candidate.seriesSlug}&season_number=eq.${candidate.season}&number=eq.${candidate.episode}`, 'GET');
        if (epCheck.data && epCheck.data.length > 0) {
            console.log(`⏭️ S${candidate.season}E${candidate.episode} de '${candidate.seriesSlug}' ya existe. Saltando...`);
            continue;
        }
        
        console.log(`\n⚡ Nuevo Episodio Detectado: S${candidate.season}E${candidate.episode} de '${candidate.seriesSlug}'`);
        
        // b. Verificar si la serie existe (NO crear entrada vacía antes de tener episodios)
        const seriesCheck = await makeSupabaseRequest(`premium_series?id=eq.${candidate.seriesSlug}`, 'GET');
        const seriesExists = Boolean(seriesCheck.data && seriesCheck.data.length > 0);
        if (!seriesExists) {
            let workflowDispatched = false;
            try {
                const ghToken = process.env.GITHUB_TOKEN;
                if (ghToken) {
                    const epOrigin = (() => { try { return new URL(candidate.epUrl).origin; } catch (_) { return 'https://cuevana3i.sbs'; } })();
                    const targetSeriesUrl = `${epOrigin}/serie/${candidate.seriesSlug}`;
                    console.log(`🚀 Disparando descarga completa en segundo plano para la nueva serie: ${candidate.seriesSlug}...`);
                    const cmd = `gh workflow run download_series.yml -f series_url="${targetSeriesUrl}" -f seasons="all" -f episodes="all"`;
                    execSync(cmd, { env: { ...process.env, GH_TOKEN: ghToken }, stdio: 'inherit' });
                    console.log(`✅ Workflow disparado para ${candidate.seriesSlug}.`);
                    workflowDispatched = true;
                } else {
                    console.log("⚠️ GITHUB_TOKEN no disponible, se descargará el episodio en línea.");
                }
            } catch (triggerErr) {
                console.error(`❌ Error al disparar workflow de descarga completa:`, triggerErr.message);
            }

            if (workflowDispatched) {
                console.log(`⏭️ La serie '${candidate.seriesSlug}' es nueva y ya se mandó a download_series.yml. Saltando descarga individual.`);
                continue;
            }
        }
        
        // c. Descargar episodio
        let epHtml;
        try {
            epHtml = await fetchHtml(candidate.epUrl);
        } catch (e) {
            console.error("Error al obtener HTML del episodio:", e.message);
            continue;
        }
        
        const regexServer = /data-server="([^"]+)"/g;
        let matchServer;
        const playerUrls = [];
        while ((matchServer = regexServer.exec(epHtml)) !== null) {
            const decrypted = decryptToken(matchServer[1]);
            if (decrypted && !playerUrls.includes(decrypted)) playerUrls.push(decrypted);
        }
        
        let success = false;
        for (const playerUrl of playerUrls) {
            const streams = await extractM3u8(playerUrl, chromePath);
            if (streams && streams.length > 0) {
                const filename = `${candidate.seriesSlug}_S${candidate.season}E${candidate.episode}.mp4`;
                let downloaded = false;
                for (const streamObj of streams) {
                    downloaded = await downloadAndRemux(streamObj, playerUrl, filename);
                    if (downloaded) break;
                }
                
                if (downloaded) {
                    console.log(`📤 Subiendo '${filename}' a Cloudflare R2...`);
                    try {
                        const uploadSuccess = await uploadFileToR2(filename);
                        if (!uploadSuccess) {
                            throw new Error(`No se pudo subir "${filename}" a R2`);
                        }

                        if (fs.existsSync(filename)) fs.unlinkSync(filename);

                        if (!seriesExists) {
                            const epOrigin = (() => { try { return new URL(candidate.epUrl).origin; } catch (_) { return 'https://cuevana3i.sbs'; } })();
                            const seriesUrl = `${epOrigin}/serie/${candidate.seriesSlug}`;
                            const sMeta = await scrapeSeriesMetadata(seriesUrl, chromePath);
                            const seriesRecord = (sMeta && sMeta.title) ? {
                                id: candidate.seriesSlug,
                                title: sMeta.title,
                                poster: sMeta.poster || 'https://cuevana3i.sbs/cuevana3.png',
                                backdrop: sMeta.backdrop || sMeta.poster || 'https://cuevana3i.sbs/cuevana3.png',
                                year: sMeta.year || new Date().getFullYear(),
                                description: sMeta.description || 'Sin descripción disponible.',
                                genres: sMeta.genres || [],
                                cast: '',
                                rating: sMeta.rating || null
                            } : {
                                id: candidate.seriesSlug,
                                title: candidate.seriesSlug.replace(/-/g, ' ').toUpperCase(),
                                poster: 'https://cuevana3i.sbs/cuevana3.png',
                                backdrop: 'https://cuevana3i.sbs/cuevana3.png',
                                year: new Date().getFullYear(),
                                description: 'Sin descripción.',
                                genres: [],
                                cast: '',
                                rating: null
                            };
                            await makeSupabaseRequest('premium_series', 'POST', seriesRecord);
                            console.log(`✅ Serie '${seriesRecord.title}' creada tras subir episodio.`);
                        }
                        
                        const epRecord = {
                            series_id: candidate.seriesSlug,
                            season_number: candidate.season,
                            number: candidate.episode,
                            title: `Episodio ${candidate.episode}`,
                            url: `https://pub-77522f1e717f46bead2250b84f1ca547.r2.dev/${filename}`,
                            duration: '45m',
                            description: `Temporada ${candidate.season} - Episodio ${candidate.episode}`,
                            created_at: new Date().toISOString()
                        };
                        
                        const res = await makeSupabaseRequest('premium_episodes', 'POST', epRecord);
                        if (res.status === 201 || res.status === 200 || res.status === 204) {
                            console.log(`🎉 Episodio S${candidate.season}E${candidate.episode} registrado con éxito.`);
                            success = true;
                            added++;
                            break;
                        } else {
                            console.error(`❌ Error al registrar episodio en Supabase (status ${res.status}):`, res.data);
                        }
                    } catch (err) {
                        console.error("Error al subir o registrar episodio:", err.message);
                        if (fs.existsSync(filename)) { try { fs.unlinkSync(filename); } catch (_) {} }
                    }
                }
            }
        }
        if (!success) {
            console.log(`❌ No se pudo descargar el episodio S${candidate.season}E${candidate.episode} de '${candidate.seriesSlug}'.`);
        }
    }
}

async function startSync() {
    const chromePath = getChromePath();
    console.log(`🚀 INICIANDO SUPER MEGA SYNC ENGINE DIARIO. Chrome: ${chromePath}`);
    
    // 1. Sincronizar series y nuevos capítulos
    await syncSeriesAndEpisodes(chromePath);
    
    // 2. Sincronizar películas nuevas en portada
    await syncMovies(chromePath);
    
    console.log("\n🏁 PROCESO DE SINCRONIZACIÓN DIARIO COMPLETADO.");
}

// Salir explícitamente: handles abiertos (Chrome/sockets keep-alive) impedían que el proceso terminara
startSync()
    .then(() => process.exit(0))
    .catch((err) => { console.error(err); process.exit(1); });
