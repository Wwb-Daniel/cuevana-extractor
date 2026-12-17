// ============================================================
// METADATA CLEANER — metadata_cleaner.js
// Sanitiza títulos, descripciones, duraciones y ratings
// extraídos de Cuevana antes de guardar en Supabase.
// ============================================================

function decodeHtmlEntities(str) {
    if (!str) return '';
    return String(str)
        .replace(/&#0*39;|&#x0*27;|&apos;/gi, "'")
        .replace(/&#0*34;|&#x0*22;|&quot;/gi, '"')
        .replace(/&#8217;|&#x2019;|&rsquo;/gi, '’')
        .replace(/&#8216;|&#x2018;|&lsquo;/gi, '‘')
        .replace(/&#8220;|&#x201c;|&ldquo;/gi, '“')
        .replace(/&#8221;|&#x201d;|&rdquo;/gi, '”')
        .replace(/&#8211;|&#x2013;|&ndash;/gi, '–')
        .replace(/&#8212;|&#x2014;|&mdash;/gi, '—')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)));
}

function normalizeForCompare(str) {
    return String(str || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

function cleanTitle(rawTitle, { isSeries = false, slug = '' } = {}) {
    let title = decodeHtmlEntities(rawTitle || '').replace(/\s+/g, ' ').trim();
    let extractedRating = null;

    if (isSeries && /^Serie\s+/i.test(title)) {
        title = title.replace(/^Serie\s+/i, '').trim();
    }

    const decMatch = title.match(/^(.*?)\s+(\d{1,2}\.\d+)\s*$/);
    if (decMatch) {
        const val = parseFloat(decMatch[2]);
        if (!isNaN(val) && val > 0 && val <= 10 && decMatch[1].trim().length >= 2) {
            title = decMatch[1].trim();
            extractedRating = val.toFixed(1);
        }
    } else if (!isSeries) {
        const intMatch = title.match(/^(.*?)\s+(10|[1-9])\s*$/);
        if (intMatch) {
            const base = intMatch[1].trim();
            const numStr = intMatch[2];
            const numVal = parseInt(numStr, 10);
            const slugEndsWithNum = slug && new RegExp(`-${numStr}$`).test(String(slug));
            const isSequelWord = /\b(vol\.?|volumen|part|parte|chapter|cap[ií]tulo|no\.?|n[uú]mero|episode|episodio|season|temporada|#)$/i.test(base);
            if (!slugEndsWithNum && !isSequelWord && base.length >= 2) {
                title = base;
                if (numVal >= 2 && numVal <= 10) extractedRating = numVal.toFixed(1);
            }
        }
    }

    return { title, extractedRating };
}

function cleanDescription(rawDesc, title) {
    if (!rawDesc) return '';
    let d = decodeHtmlEntities(rawDesc).replace(/\s+/g, ' ').trim();
    if (/cuevana|no se almacena ning[uú]n v[ií]deo|todos los derechos reservados/i.test(d)) {
        return '';
    }
    const sepIdx = d.indexOf(' - ');
    if (sepIdx > 0 && sepIdx <= 90) {
        const prefix = d.slice(0, sepIdx).trim();
        const normPrefix = normalizeForCompare(prefix);
        const normTitle = normalizeForCompare(title);
        if (normTitle && (normPrefix === normTitle || normPrefix.startsWith(normTitle) || normTitle.startsWith(normPrefix))) {
            d = d.slice(sepIdx + 3).trim();
        }
    }
    if (d && /^[a-záéíóúñ]/.test(d)) {
        d = d.charAt(0).toUpperCase() + d.slice(1);
    }
    return d;
}

function cleanDuration(rawDuration, fallback = '1h 45m') {
    if (!rawDuration) return fallback;
    const s = String(rawDuration).trim();
    if (/cuevana|pel[ií]culas|derechos|almacena|\n/i.test(s)) return fallback;
    const m = s.match(/\b(\d+h\s*\d*m|\d{2,3}\s*min)\b/i);
    return m ? m[1] : fallback;
}

module.exports = {
    decodeHtmlEntities,
    cleanTitle,
    cleanDescription,
    cleanDuration
};
