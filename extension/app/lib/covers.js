// Pochettes réduites à la taille d'affichage, gardées sur disque.
// Le Shell les relit de façon synchrone : plus elles sont petites, plus
// l'ouverture est fluide.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GdkPixbuf from 'gi://GdkPixbuf';
import Soup from 'gi://Soup?version=3.0';

import {COVER_DIR} from './paths.js';

const MAX_FILES = 3000;

const wrap = start => new Promise((resolve, reject) => start(finish => (_o, res) => {
    try {
        resolve(finish(res));
    } catch (e) {
        reject(e);
    }
}));

export class CoverCache {
    constructor() {
        GLib.mkdir_with_parents(COVER_DIR, 0o700);
        this._session = new Soup.Session({timeout: 20, max_conns: 12, max_conns_per_host: 8});
        this._cancellable = new Gio.Cancellable();
        this._pending = new Map();
        this._known = new Set();
        this._colors = new Map();
        this._prune().catch(() => {});
    }

    _path(url, px) {
        const sum = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA1, url, -1);
        return `${COVER_DIR}/${sum}-${px}.jpg`;
    }

    // Chemin si la pochette est déjà là, sans attendre ; sinon null.
    peek(url, px) {
        if (!url?.startsWith('https://'))
            return null;
        const path = this._path(url, px);
        if (this._known.has(path))
            return path;
        if (!GLib.file_test(path, GLib.FileTest.EXISTS))
            return null;
        this._known.add(path);
        return path;
    }

    get(url, px) {
        if (!url?.startsWith('https://'))
            return Promise.resolve(null);
        const ready = this.peek(url, px);
        if (ready)
            return Promise.resolve(ready);
        const path = this._path(url, px);
        if (!this._pending.has(path)) {
            this._pending.set(path, this._download(url, path, px)
                .catch(() => null)
                .finally(() => this._pending.delete(path)));
        }
        return this._pending.get(path);
    }

    async _download(url, path, px) {
        const c = this._cancellable;
        const message = Soup.Message.new('GET', url);
        const bytes = await wrap(f => this._session.send_and_read_async(message,
            GLib.PRIORITY_LOW, c, f(r => this._session.send_and_read_finish(r))));
        if (message.get_status() !== 200)
            return null;
        const pixbuf = await wrap(f => GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
            Gio.MemoryInputStream.new_from_bytes(bytes), px, px, true, c,
            f(r => GdkPixbuf.Pixbuf.new_from_stream_finish(r))));
        const out = Gio.MemoryOutputStream.new_resizable();
        await wrap(f => pixbuf.save_to_streamv_async(out, 'jpeg', ['quality'], ['90'], c,
            f(r => GdkPixbuf.Pixbuf.save_to_stream_finish(r))));
        out.close(null);
        const file = Gio.File.new_for_path(path);
        await wrap(f => file.replace_contents_bytes_async(out.steal_as_bytes(), null, false,
            Gio.FileCreateFlags.REPLACE_DESTINATION, c, f(r => file.replace_contents_finish(r))));
        this._known.add(path);
        return path;
    }

    // Moyenne pondérée par la saturation, assombrie pour garder le texte
    // blanc lisible.
    async color(path) {
        if (this._colors.has(path))
            return this._colors.get(path);
        const stream = Gio.File.new_for_path(path).read(null);
        const pixbuf = await wrap(f => GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
            stream, 24, 24, false, this._cancellable,
            f(r => GdkPixbuf.Pixbuf.new_from_stream_finish(r))));
        const px = pixbuf.get_pixels();
        const ch = pixbuf.n_channels;
        const sum = [0, 0, 0];
        let weight = 0;
        for (let y = 0; y < pixbuf.height; y++) {
            for (let x = 0; x < pixbuf.width; x++) {
                const i = y * pixbuf.rowstride + x * ch;
                const rgb = [px[i], px[i + 1], px[i + 2]];
                const max = Math.max(...rgb);
                const sat = max ? (max - Math.min(...rgb)) / max : 0;
                const w = 0.05 + sat * sat * (max / 255);
                rgb.forEach((v, c) => (sum[c] += v * w));
                weight += w;
            }
        }
        let rgb = sum.map(v => v / weight);
        const lum = 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
        if (lum > 95)
            rgb = rgb.map(v => v * 95 / lum);
        rgb = rgb.map(Math.round);
        if (this._colors.size > 200)
            this._colors.clear();
        this._colors.set(path, rgb);
        return rgb;
    }

    async _prune() {
        const dir = Gio.File.new_for_path(COVER_DIR);
        const files = await wrap(f => dir.enumerate_children_async('standard::name,time::modified',
            Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_LOW, this._cancellable, f(r => {
                const en = dir.enumerate_children_finish(r);
                const list = [];
                for (let i = en.next_file(null); i; i = en.next_file(null))
                    list.push([i.get_name(), i.get_attribute_uint64('time::modified')]);
                en.close(null);
                return list;
            })));
        files.sort((a, b) => b[1] - a[1]).slice(MAX_FILES)
            .forEach(([name]) => dir.get_child(name).delete_async(GLib.PRIORITY_LOW, null, null));
    }

    destroy() {
        this._cancellable.cancel();
        this._session.abort();
    }
}
