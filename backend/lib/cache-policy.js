const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ASSET_EXT_RE = /\.(png|jpe?g|webp|gif|svg|avif|ico|pdf|ttf|otf|woff2?|css|js)$/i;
const EXTERNAL_OR_SPECIAL_RE = /^(https?:|\/\/|data:|#|mailto:|tel:|javascript:|blob:)/i;

const NO_CACHE_HEADERS = Object.freeze({
    'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0',
    'Pragma': 'no-cache',
    'Expires': '0',
    'Surrogate-Control': 'no-store',
    'CDN-Cache-Control': 'no-store',
    'Vercel-CDN-Cache-Control': 'no-store'
});

const IMMUTABLE_ASSET_HEADERS = Object.freeze({
    'Cache-Control': 'public, max-age=31536000, immutable'
});

/**
 * Apply strict no-cache HTTP headers so updated HTML, manifests, API responses,
 * and unversioned or stale-version assets are never served from cache.
 */
function applyNoCacheHeaders(res) {
    for (const [key, value] of Object.entries(NO_CACHE_HEADERS)) {
        res.setHeader(key, value);
    }
}

/**
 * Compute an 8-character SHA-256 content hash for a file on disk.
 */
function getFileHash(filePath, length = 8) {
    const content = fs.readFileSync(filePath);
    return crypto.createHash('sha256').update(content).digest('hex').slice(0, length);
}

/**
 * Resolve a raw URL reference from HTML/CSS against assetDir.
 * Returns metadata if the reference points to an existing local asset file.
 */
function resolveLocalAsset(rawUrl, assetDir) {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    const trimmed = rawUrl.trim();
    if (!trimmed || EXTERNAL_OR_SPECIAL_RE.test(trimmed)) return null;

    const hashIdx = trimmed.indexOf('#');
    const fragment = hashIdx >= 0 ? trimmed.slice(hashIdx) : '';
    const beforeHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;

    const queryIdx = beforeHash.indexOf('?');
    const basePath = queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash;
    const cleanRel = basePath.replace(/^\.\//, '').replace(/^\/+/, '');

    let decodedRel = cleanRel;
    try {
        decodedRel = decodeURIComponent(cleanRel);
    } catch {
        // Keep cleanRel when already unencoded or malformed
    }

    if (!ASSET_EXT_RE.test(decodedRel)) return null;

    const resolvedDir = path.resolve(assetDir);
    const candidatePath = path.resolve(resolvedDir, decodedRel);
    if (!candidatePath.startsWith(resolvedDir + path.sep)) return null;
    if (!fs.existsSync(candidatePath) || !fs.statSync(candidatePath).isFile()) return null;

    return {
        key: decodedRel.split(path.sep).join('/'),
        basePath,
        fragment,
        filePath: candidatePath
    };
}

/**
 * Stamp ?v=<sha256> content hashes onto all local asset URLs inside HTML and inline CSS,
 * skipping <script> blocks so JavaScript template literals/code are never rewritten.
 */
function stampAssetVersions(html, assetDir) {
    const assets = {};
    const hashCache = new Map();

    const getCachedHash = (filePath) => {
        if (!hashCache.has(filePath)) {
            hashCache.set(filePath, getFileHash(filePath));
        }
        return hashCache.get(filePath);
    };

    const rewriteUrl = (rawUrl) => {
        const info = resolveLocalAsset(rawUrl, assetDir);
        if (!info) return rawUrl;
        const hash = getCachedHash(info.filePath);
        assets[info.key] = hash;
        return `${info.basePath}?v=${hash}${info.fragment}`;
    };

    const parts = html.split(/(<script\b[^>]*>[\s\S]*?<\/script>)/gi);
    const updated = parts
        .map((chunk, idx) => {
            // Odd indices are <script>...</script> blocks matched by the capturing group
            if (idx % 2 === 1) return chunk;

            let segment = chunk.replace(
                /\b(src|href|poster)\s*=\s*(["'])([^"']+)\2/gi,
                (match, attr, quote, urlVal) => {
                    const nextUrl = rewriteUrl(urlVal);
                    return `${attr}=${quote}${nextUrl}${quote}`;
                }
            );

            segment = segment.replace(
                /url\(\s*(["']?)([^"')]+)\1\s*\)/gi,
                (match, quote, urlVal) => {
                    const nextUrl = rewriteUrl(urlVal);
                    return `url(${quote}${nextUrl}${quote})`;
                }
            );

            return segment;
        })
        .join('');

    return { html: updated, assets };
}

/**
 * Build a deterministic manifest object for all tracked local assets in assetDir.
 */
function buildAssetManifest(html, assetDir, extraAssets = []) {
    const { assets } = stampAssetVersions(html, assetDir);

    for (const relPath of extraAssets) {
        const resolvedDir = path.resolve(assetDir);
        const fullPath = path.resolve(resolvedDir, relPath);
        if (
            fullPath.startsWith(resolvedDir + path.sep) &&
            fs.existsSync(fullPath) &&
            fs.statSync(fullPath).isFile()
        ) {
            const key = relPath.split(path.sep).join('/');
            assets[key] = getFileHash(fullPath);
        }
    }

    const sortedAssets = Object.fromEntries(
        Object.keys(assets)
            .sort()
            .map((k) => [k, assets[k]])
    );

    const version = crypto
        .createHash('sha256')
        .update(JSON.stringify(sortedAssets))
        .digest('hex')
        .slice(0, 12);

    return {
        version,
        assets: sortedAssets
    };
}

module.exports = {
    ASSET_EXT_RE,
    NO_CACHE_HEADERS,
    IMMUTABLE_ASSET_HEADERS,
    applyNoCacheHeaders,
    getFileHash,
    resolveLocalAsset,
    stampAssetVersions,
    buildAssetManifest
};
