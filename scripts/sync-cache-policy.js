#!/usr/bin/env node
/**
 * Synchronizes frontend assets/HTML between frontend/ and root / (GitHub Pages)
 * and stamps SHA-256 cache-busting query versions (?v=<hash>) plus asset-manifest.json.
 */
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
    ASSET_EXT_RE,
    buildAssetManifest,
    resolveLocalAsset,
    stampAssetVersions
} = require('../backend/lib/cache-policy');

const ROOT_DIR = path.resolve(__dirname, '..');
const FRONTEND_DIR = path.join(ROOT_DIR, 'frontend');
const EXTRA_ASSETS = ['me-sticker.png'];

function filesEqual(a, b) {
    if (!fs.existsSync(a) || !fs.existsSync(b)) return false;
    const statA = fs.statSync(a);
    const statB = fs.statSync(b);
    if (statA.size !== statB.size) return false;
    const hashA = crypto.createHash('sha256').update(fs.readFileSync(a)).digest('hex');
    const hashB = crypto.createHash('sha256').update(fs.readFileSync(b)).digest('hex');
    return hashA === hashB;
}

function copyIfChanged(src, dest) {
    if (!fs.existsSync(src)) return false;
    if (filesEqual(src, dest)) return false;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    return true;
}

function writeIfChanged(filePath, content) {
    if (fs.existsSync(filePath) && fs.readFileSync(filePath, 'utf8') === content) {
        return false;
    }
    fs.writeFileSync(filePath, content, 'utf8');
    return true;
}

function getReferencedAssetRelPaths(html, baseDir) {
    const found = new Set();
    const collect = (rawUrl) => {
        const info = resolveLocalAsset(rawUrl, baseDir);
        if (info) found.add(info.key);
    };

    for (const m of html.matchAll(/\b(src|href|poster)\s*=\s*(["'])([^"']+)\2/gi)) {
        collect(m[3]);
    }
    for (const m of html.matchAll(/url\(\s*(["']?)([^"')]+)\1\s*\)/gi)) {
        collect(m[2]);
    }
    for (const extra of EXTRA_ASSETS) {
        if (fs.existsSync(path.join(baseDir, extra))) {
            found.add(extra);
        }
    }
    return [...found];
}

function getStagedFiles() {
    try {
        const out = execFileSync('git', ['diff', '--cached', '--name-only'], {
            cwd: ROOT_DIR,
            encoding: 'utf8'
        });
        return new Set(out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
    } catch {
        return new Set();
    }
}

function isStaticPortfolioFile(relPath) {
    return relPath === 'index.html' || ASSET_EXT_RE.test(relPath);
}

function run({ fromStaged = false, stageUpdated = false, syncAll = true } = {}) {
    const changedFiles = [];

    if (fromStaged) {
        const staged = getStagedFiles();
        const stagedRootFiles = [...staged].filter((f) => !f.includes('/') && isStaticPortfolioFile(f));
        const stagedFrontendFiles = [...staged].filter((f) => f.startsWith('frontend/') && isStaticPortfolioFile(f.slice('frontend/'.length)));

        // If nothing portfolio/asset related is staged, only re-verify without forced sync
        if (stagedRootFiles.length === 0 && stagedFrontendFiles.length === 0) {
            return { changedFiles, skipped: true };
        }

        // Mirror edited root files to frontend/ when frontend/ copy wasn't separately staged
        for (const rootFile of stagedRootFiles) {
            const feRel = `frontend/${rootFile}`;
            if (!staged.has(feRel) && fs.existsSync(path.join(ROOT_DIR, rootFile))) {
                const dest = path.join(FRONTEND_DIR, rootFile);
                if (copyIfChanged(path.join(ROOT_DIR, rootFile), dest)) {
                    changedFiles.push(feRel);
                }
            }
        }

        // Mirror staged frontend/ files to root/
        for (const feFile of stagedFrontendFiles) {
            const rel = feFile.slice('frontend/'.length);
            const src = path.join(FRONTEND_DIR, rel);
            if (fs.existsSync(src)) {
                if (copyIfChanged(src, path.join(ROOT_DIR, rel))) {
                    changedFiles.push(rel);
                }
            }
        }
    } else if (syncAll) {
        const feIndex = path.join(FRONTEND_DIR, 'index.html');
        if (fs.existsSync(feIndex)) {
            const feHtml = fs.readFileSync(feIndex, 'utf8');
            if (copyIfChanged(feIndex, path.join(ROOT_DIR, 'index.html'))) {
                changedFiles.push('index.html');
            }
            for (const rel of getReferencedAssetRelPaths(feHtml, FRONTEND_DIR)) {
                const src = path.join(FRONTEND_DIR, rel);
                const dest = path.join(ROOT_DIR, rel);
                if (copyIfChanged(src, dest)) {
                    changedFiles.push(rel);
                }
            }
        }
    }

    // Stamp ?v=<sha256> hashes and update deterministic asset-manifest.json in both dirs
    for (const [label, dir] of [
        ['frontend', FRONTEND_DIR],
        ['root', ROOT_DIR]
    ]) {
        const indexPath = path.join(dir, 'index.html');
        if (!fs.existsSync(indexPath)) continue;

        const rawHtml = fs.readFileSync(indexPath, 'utf8');
        const { html: stampedHtml } = stampAssetVersions(rawHtml, dir);
        if (writeIfChanged(indexPath, stampedHtml)) {
            changedFiles.push(label === 'frontend' ? 'frontend/index.html' : 'index.html');
        }

        const manifest = buildAssetManifest(stampedHtml, dir, EXTRA_ASSETS);
        const manifestPath = path.join(dir, 'asset-manifest.json');
        const manifestJson = JSON.stringify(manifest, null, 2) + '\n';
        if (writeIfChanged(manifestPath, manifestJson)) {
            changedFiles.push(label === 'frontend' ? 'frontend/asset-manifest.json' : 'asset-manifest.json');
        }
    }

    const uniqueChanged = [...new Set(changedFiles)];
    if (stageUpdated && uniqueChanged.length > 0) {
        execFileSync('git', ['add', '--', ...uniqueChanged], { cwd: ROOT_DIR });
    }

    return { changedFiles: uniqueChanged, skipped: false };
}

if (require.main === module) {
    const args = new Set(process.argv.slice(2));
    const result = run({
        fromStaged: args.has('--from-staged'),
        stageUpdated: args.has('--stage'),
        syncAll: !args.has('--no-sync')
    });
    if (args.has('--check') && result.changedFiles.length > 0) {
        console.error('Cache policy out of sync:', result.changedFiles.join(', '));
        process.exit(1);
    }
    if (!result.skipped) {
        console.log(
            result.changedFiles.length > 0
                ? `Updated cache policy (${result.changedFiles.length} file(s)): ${result.changedFiles.join(', ')}`
                : 'Cache policy already up to date.'
        );
    }
}

module.exports = { run };
