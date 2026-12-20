#!/usr/bin/env node
/*
 * albumify — builds every album in the project.
 *
 * Every top-level folder is an album (except node_modules and dot-folders).
 * To start a new album, create a folder and drop the pictures/videos straight
 * into it. For each album this script:
 *   0. moves any pictures/videos sitting in the album folder into Photos/
 *      (creating Photos/ if needed), so new files can be added the same way later
 *   1. converts images in Photos/ to .webp (via sharp) and deletes the originals
 *   2. converts videos in Photos/ to .webm (VP9 + Opus via ffmpeg) and deletes the originals
 *   3. writes Photos/photos.json listing every .webp and .webm file
 *   4. creates the album's index.html from the shared template if it is missing
 * Finally it writes albums.json at the root, which the landing page (index.html) reads.
 *
 * Usage:
 *   npm run build                 build every album
 *   npm run build -- --force      also overwrite existing index.html files
 *   npm run build -- "2019 Tetons" build only the named album(s)
 *
 * ffmpeg must be on PATH (or set FFMPEG_PATH) for video conversion.
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const sharp = require('sharp');

const ROOT = path.resolve(__dirname);
const PHOTOS_DIR = 'Photos';
const IGNORED_DIRS = new Set(['node_modules']);
// Built like any other album, but left off the landing page (albums.json)
const UNLISTED_ALBUMS = new Set(['Test Album']);
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const IMAGE_CONCURRENCY = 4;
const PREVIEW_COUNT = 4;

const IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.tif', '.tiff', '.avif'];
const VIDEO_EXTENSIONS = ['.mp4', '.mov', '.m4v', '.avi', '.mkv', '.wmv', '.3gp', '.mpg', '.mpeg', '.ogv'];
const OUTPUT_EXTENSIONS = ['.webp', '.webm'];

const INDEX_TEMPLATE = `<!DOCTYPE html>
<html lang="en">

<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <link rel="stylesheet" href="../justifiedGallery.min.css" />
    <script src="https://ajax.googleapis.com/ajax/libs/jquery/3.7.1/jquery.min.js"></script>
    <script src="../jquery.justifiedGallery.min.js"></script>
    <script src="../gallerify.js"></script>
    <style>
        body {
            background-color: #1b1b1b;
            padding: 5px;
            color: aliceblue;
            text-align: center;
        }

        #gallery .video-entry video {
            width: 100%;
            height: 100%;
            object-fit: cover;
            display: block;
            background: #000;
        }
    </style>
</head>

<body>
    <h1 id="title"></h1>
    <div id="gallery"></div>
</body>

</html>
`;

const extOf = fileName => path.extname(fileName).toLowerCase();
const isImageFile = fileName => IMAGE_EXTENSIONS.includes(extOf(fileName));
const isVideoFile = fileName => VIDEO_EXTENSIONS.includes(extOf(fileName));
const isOutputFile = fileName => OUTPUT_EXTENSIONS.includes(extOf(fileName));
const baseName = filePath => path.basename(filePath, path.extname(filePath));

async function exists(filePath) {
    try {
        await fs.promises.access(filePath);
        return true;
    } catch {
        return false;
    }
}

async function convertImageToWebP(filePath) {
    const outputPath = path.join(path.dirname(filePath), `${baseName(filePath)}.webp`);
    // .rotate() applies EXIF orientation so phone photos are not sideways
    await sharp(filePath).rotate().webp().toFile(outputPath);
    await fs.promises.unlink(filePath);
    console.log(`  image  ${path.basename(filePath)} -> ${path.basename(outputPath)}`);
}

function runFfmpeg(args) {
    return new Promise((resolve, reject) => {
        const proc = spawn(FFMPEG, args, { stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';
        proc.stderr.on('data', chunk => {
            stderr = (stderr + chunk).slice(-4000); // keep the tail for error reports
        });
        proc.on('error', err => {
            if (err.code === 'ENOENT') {
                reject(new Error(`ffmpeg not found ("${FFMPEG}"). Install ffmpeg or set FFMPEG_PATH.`));
            } else {
                reject(err);
            }
        });
        proc.on('close', code => {
            if (code === 0) resolve();
            else reject(new Error(`ffmpeg exited with code ${code}\n${stderr}`));
        });
    });
}

async function convertVideoToWebM(filePath) {
    const outputPath = path.join(path.dirname(filePath), `${baseName(filePath)}.webm`);
    const tempPath = `${outputPath}.part`;
    console.log(`  video  ${path.basename(filePath)} -> ${path.basename(outputPath)} (encoding, this can take a while)...`);

    try {
        await runFfmpeg([
            '-hide_banner', '-y',
            '-i', filePath,
            // Cap the longest side at 1920px, keep aspect ratio and even dimensions
            '-vf', "scale='if(gt(iw,ih),min(1920,iw),-2)':'if(gt(iw,ih),-2,min(1920,ih))'",
            '-fpsmax', '30',
            // Constrained quality: crf 33, but never above 2.5 Mbps. Pure crf (-b:v 0)
            // turned shaky, detailed phone clips into 50+ Mbps files, too big for GitHub
            '-c:v', 'libvpx-vp9', '-crf', '33', '-b:v', '2500k',
            '-deadline', 'good', '-cpu-used', '4', '-row-mt', '1',
            '-pix_fmt', 'yuv420p',
            '-c:a', 'libopus', '-b:a', '96k',
            '-f', 'webm',
            tempPath,
        ]);
    } catch (err) {
        await fs.promises.rm(tempPath, { force: true });
        throw err;
    }

    await fs.promises.rename(tempPath, outputPath);
    await fs.promises.unlink(filePath);
    console.log(`  video  ${path.basename(outputPath)} done`);
}

async function runWithConcurrency(items, limit, worker) {
    const queue = [...items];
    const runners = Array.from({ length: Math.min(limit, queue.length) }, async () => {
        while (queue.length) await worker(queue.shift());
    });
    await Promise.all(runners);
}

async function buildPhotos(photosDir) {
    const entries = await fs.promises.readdir(photosDir, { withFileTypes: true });
    const files = entries.filter(e => e.isFile()).map(e => e.name);
    const failures = [];

    const images = files.filter(isImageFile).map(f => path.join(photosDir, f));
    await runWithConcurrency(images, IMAGE_CONCURRENCY, async filePath => {
        try {
            await convertImageToWebP(filePath);
        } catch (err) {
            failures.push(filePath);
            console.error(`  ERROR converting ${filePath}:`, err.message);
        }
    });

    // Videos are encoded one at a time: ffmpeg already uses every core
    const videos = files.filter(isVideoFile).map(f => path.join(photosDir, f));
    for (const filePath of videos) {
        try {
            await convertVideoToWebM(filePath);
        } catch (err) {
            failures.push(filePath);
            console.error(`  ERROR converting ${filePath}:`, err.message);
        }
    }

    const media = (await fs.promises.readdir(photosDir))
        .filter(isOutputFile)
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

    await fs.promises.writeFile(path.join(photosDir, 'photos.json'), JSON.stringify(media, null, 2));
    const videoCount = media.filter(f => extOf(f) === '.webm').length;
    console.log(`  photos.json: ${media.length - videoCount} images, ${videoCount} videos`);

    return failures;
}

async function writeIndex(albumDir, force) {
    const indexPath = path.join(albumDir, 'index.html');
    if (!force && await exists(indexPath)) return;
    await fs.promises.writeFile(indexPath, INDEX_TEMPLATE);
    console.log(`  index.html ${force ? 'written' : 'created'}`);
}

const isMediaFile = fileName => isImageFile(fileName) || isVideoFile(fileName) || isOutputFile(fileName);

// Moves media dropped directly into the album folder into Photos/.
// Returns false if the album has no Photos/ folder and nothing to put in one.
async function gatherMedia(albumDir) {
    const photosDir = path.join(albumDir, PHOTOS_DIR);
    const entries = await fs.promises.readdir(albumDir, { withFileTypes: true });
    const loose = entries.filter(e => e.isFile() && isMediaFile(e.name)).map(e => e.name);
    const hasPhotosDir = entries.some(e => e.isDirectory() && e.name === PHOTOS_DIR);

    if (!hasPhotosDir && !loose.length) return false;
    if (!hasPhotosDir) {
        await fs.promises.mkdir(photosDir);
        console.log(`  initializing new album: created ${PHOTOS_DIR}/`);
    }

    for (const name of loose) {
        const target = path.join(photosDir, name);
        if (await exists(target)) {
            console.warn(`  WARNING ${name} already exists in ${PHOTOS_DIR}/, left in place`);
            continue;
        }
        await fs.promises.rename(path.join(albumDir, name), target);
    }
    if (loose.length) console.log(`  moved ${loose.length} file(s) into ${PHOTOS_DIR}/`);
    return true;
}

async function findAlbums(only) {
    const entries = await fs.promises.readdir(ROOT, { withFileTypes: true });
    return entries
        .filter(e => e.isDirectory() && !e.name.startsWith('.') && !IGNORED_DIRS.has(e.name))
        .map(e => e.name)
        .filter(name => !only.length || only.includes(name))
        .sort();
}

// Writes albums.json at the root for the landing page: every built album
// (not just the ones named on the command line) with a few preview images.
async function writeAlbumsIndex() {
    const albums = [];
    for (const name of await findAlbums([])) {
        if (UNLISTED_ALBUMS.has(name)) continue;
        let media;
        try {
            media = JSON.parse(await fs.promises.readFile(path.join(ROOT, name, PHOTOS_DIR, 'photos.json'), 'utf8'));
        } catch {
            continue; // not built yet
        }
        const images = media.filter(f => extOf(f) === '.webp');
        // Spread the previews across the album instead of taking the first few
        const count = Math.min(PREVIEW_COUNT, images.length);
        const preview = Array.from({ length: count }, (_, i) => images[Math.floor(i * images.length / count)]);
        albums.push({ name, images: images.length, videos: media.length - images.length, preview });
    }
    await fs.promises.writeFile(path.join(ROOT, 'albums.json'), JSON.stringify(albums, null, 2));
    console.log(`\nalbums.json: ${albums.length} album(s)`);
}

async function main() {
    const args = process.argv.slice(2);
    const force = args.includes('--force');
    const only = args.filter(a => !a.startsWith('--'));

    const albums = await findAlbums(only);
    if (!albums.length) {
        console.log('No albums found. Create a folder in the project root and put pictures in it.');
        return;
    }

    const failures = [];
    let built = 0;
    for (const album of albums) {
        console.log(`\n${album}`);
        const albumDir = path.join(ROOT, album);
        if (!await gatherMedia(albumDir)) {
            console.log('  no pictures or videos, skipped');
            continue;
        }
        failures.push(...await buildPhotos(path.join(albumDir, PHOTOS_DIR)));
        await writeIndex(albumDir, force);
        built++;
    }

    await writeAlbumsIndex();

    console.log(`\nBuilt ${built} album(s).`);
    if (failures.length) {
        console.error(`${failures.length} file(s) failed to convert and were left in place:`);
        failures.forEach(f => console.error(`  ${path.relative(ROOT, f)}`));
        process.exitCode = 1;
    }
}

main().catch(err => {
    console.error(err);
    process.exitCode = 1;
});
