let title = decodeURIComponent(location.pathname.split('/').slice(-2, -1)[0]);
document.title = title;

const IMAGE_PATTERN = /\.(jpe?g|png|gif|webp)$/i;
const VIDEO_PATTERN = /\.(webm|mp4)$/i;
const VIDEO_METADATA_TIMEOUT = 5000;

// Loads just the video header so the gallery knows its aspect ratio
function buildVideoEntry(file) {
    return new Promise(resolve => {
        const $video = $('<video>', {
            src: `Photos/${file}`,
            preload: 'metadata',
            controls: true,
            loop: true,
            playsinline: true,
            css: { width: '100%', height: '100%', objectFit: 'cover', display: 'block', background: '#000' }
        });
        // muted must be set as a property; the attribute alone is ignored once created via JS
        $video.prop({ muted: true, defaultMuted: true });
        const $entry = $('<div class="video-entry">').append($video);
        let settled = false;
        const done = (width, height) => {
            if (settled) return;
            settled = true;
            // justifiedGallery reads the entry's size when it has no <img>
            $entry.css({ width: width || 16, height: height || 9 });
            resolve($entry);
        };
        $video.one('loadedmetadata', () => done($video[0].videoWidth, $video[0].videoHeight));
        $video.one('error', () => done());
        // Never hold up the whole gallery if a browser skips loading metadata
        setTimeout(() => done(), VIDEO_METADATA_TIMEOUT);
    });
}

const GALLERY_OPTIONS = { rowHeight: 360, margins: 6 };

$(window).on('load', () => {
    const $gallery = $('#gallery');
    const $loading = $('<p id="loading">Loading…</p>').insertAfter($gallery);

    $.getJSON('Photos/photos.json', async (data) => {
        const images = data.filter(file => IMAGE_PATTERN.test(file));
        const videos = data.filter(file => VIDEO_PATTERN.test(file));

        const counts = [`${images.length} Images`];
        if (videos.length) counts.push(`${videos.length} Videos`);
        $('#title').text(title).after(`<h2>${counts.join(' · ')}</h2>`);

        // Start every video's metadata request now; each one only blocks the
        // entries after it, not the whole gallery
        const items = data.map(file => {
            if (IMAGE_PATTERN.test(file)) {
                return { $entry: $(`<a href="Photos/${file}" target="_blank"><img loading="lazy" src="Photos/${file}"/></a>`) };
            }
            if (VIDEO_PATTERN.test(file)) {
                const item = { pending: buildVideoEntry(file) };
                item.pending.then($entry => { item.$entry = $entry; });
                return item;
            }
            return null;
        }).filter(Boolean);

        let started = false;
        let batch = [];
        // Lays out the entries gathered so far, keeping the rows already placed
        const flush = () => {
            if (!batch.length) return;
            $gallery.append(batch);
            batch = [];
            // Default selector picks up both the <a> image links and the <div> video entries
            $gallery.justifiedGallery(started ? 'norewind' : GALLERY_OPTIONS);
            started = true;
        };

        for (const item of items) {
            if (!item.$entry) {
                flush(); // show everything above this video while it loads
                await item.pending;
            }
            batch.push(item.$entry);
        }

        $gallery.one('jg.complete', () => $loading.remove());
        flush();
        if (!started) $loading.remove(); // empty album
    });
});
