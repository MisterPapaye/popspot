// Données de la bibliothèque : réponse immédiate depuis le cache (mémoire et
// disque), puis mise à jour en arrière-plan. 'updated' n'est émis que si le
// contenu a changé.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {EventEmitter} from 'resource:///org/gnome/shell/misc/signals.js';

const FILE = GLib.build_filenamev([GLib.get_user_cache_dir(), 'popspot', 'bibliotheque.json']);
const VERSION = 3;
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const MAX_DETAILS = 40;
const MAX_HISTORY = 12;
const MAX_TRACKS = 2000;
const MAX_LIKED_PLAY = 300;
// Au-delà, le contenu n'est gardé qu'en mémoire : le fichier reste léger.
const MAX_SAVED_ROWS = 300;
const MAX_SAVED_DETAILS = 15;

// Durée pendant laquelle une donnée est servie sans redemander à Spotify.
const MAX_AGE = {
    playlists: 2 * MINUTE,
    albums: 10 * MINUTE,
    liked: MINUTE,
    recent: MINUTE,
    suggest: 6 * HOUR,
};

const TRACK_FIELDS = 'uri,name,type,duration_ms,is_local,artists(id,name),album(id,name,uri,images)';

function pickImage(images, min) {
    const list = images ?? [];
    return (list.findLast(i => (i.width ?? 300) >= min) ?? list[0])?.url ?? '';
}

const trackRow = (t, album = null) => ({
    kind: 'track',
    uri: t.uri,
    title: t.name,
    subtitle: (t.artists ?? []).map(a => a.name).join(', ') || t.show?.name || '',
    image: pickImage((t.album ?? album)?.images ?? t.images, 60),
    duration: t.duration_ms,
    artist: t.artists?.[0]?.id ?? null,
    album: (t.album ?? album)?.id ?? null,
    disabled: t.is_playable === false || !!t.is_local,
});

const albumRow = a => ({
    kind: 'album', uri: a.uri, id: a.id, title: a.name,
    subtitle: [(a.artists ?? []).map(x => x.name).join(', '), a.release_date?.slice(0, 4)]
        .filter(Boolean).join(' · '),
    image: pickImage(a.images, 250),
    thumb: pickImage(a.images, 60),
});

const playlistRow = p => {
    const total = (p.items ?? p.tracks)?.total;
    return {
        kind: 'playlist', uri: p.uri, id: p.id, title: p.name,
        subtitle: [p.owner?.display_name, total !== undefined ? `${total} titres` : null]
            .filter(Boolean).join(' · '),
        image: pickImage(p.images, 250),
        thumb: pickImage(p.images, 60),
        snapshot: p.snapshot_id,
        owner: p.owner?.id ?? null,
        shared: !!p.collaborative,
    };
};

const artistRow = a => ({
    kind: 'artist', uri: a.uri, id: a.id, title: a.name, subtitle: 'Artiste',
    image: pickImage(a.images, 250), thumb: pickImage(a.images, 60), round: true,
});

const fold = s => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

function shuffled(list) {
    const a = [...list];
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}

export class Library extends EventEmitter {
    constructor(api, settings) {
        super();
        this._api = api;
        this._settings = settings;
        this._pending = new Map();
        this._searches = new Map();
        this._saveId = 0;
        this._warmId = 0;
        this._epoch = 0;
        this._reset();
        this.ready = this._load();
        // Préchargement discret : la première ouverture est déjà remplie.
        this.ready.then(() => {
            if (this._dead)
                return;
            this._warmId = GLib.timeout_add(GLib.PRIORITY_LOW, 1500, () => {
                this._warmId = 0;
                this.warm().catch(() => {});
                return GLib.SOURCE_REMOVE;
            });
        });
    }

    _reset() {
        this._entries = {};
        this._history = [];
        this._contexts = {};
    }

    async warm() {
        if (!await this._api.connected())
            return;
        await Promise.allSettled(['playlists', 'recent', 'liked'].map(k => this.refresh(k)));
        await Promise.allSettled([this.refresh('albums'), this._api.warm()]);
        await this.refresh('suggest');
    }

    // Changement de compte : ne rien garder de l'ancien.
    clear() {
        this._epoch++;
        this._pending.clear();
        this._searches.clear();
        this._reset();
        this._save();
        this.emit('updated', 'all');
        this.warm().catch(() => {});
    }

    data(key) {
        return this._entries[key]?.data ?? null;
    }

    invalidate(key) {
        if (this._entries[key])
            this._entries[key].time = 0;
    }

    refresh(key, force = false) {
        const entry = this._entries[key];
        if (!force && entry && Date.now() - entry.time < MAX_AGE[key])
            return Promise.resolve(entry.data);
        return this._fetch(key, () => this[`_fetch_${key}`]());
    }

    _fetch(key, run) {
        if (this._pending.has(key))
            return this._pending.get(key);
        const epoch = this._epoch;
        const p = (async () => {
            try {
                const data = await run();
                if (epoch === this._epoch && !this._dead)
                    this._put(key, data);
                return data;
            } finally {
                if (this._pending.get(key) === p)
                    this._pending.delete(key);
            }
        })();
        this._pending.set(key, p);
        return p;
    }

    _put(key, data) {
        const old = this._entries[key];
        const same = old && JSON.stringify(old.data) === JSON.stringify(data);
        this._entries[key] = {time: Date.now(), data};
        const details = Object.keys(this._entries).filter(k => k.startsWith('detail:'));
        if (details.length > MAX_DETAILS) {
            details.sort((a, b) => this._entries[a].time - this._entries[b].time)
                .slice(0, details.length - MAX_DETAILS).forEach(k => delete this._entries[k]);
        }
        this._save();
        if (!same)
            this.emit('updated', key);
    }

    async _all(path, query, map, max) {
        const rows = [];
        let page = await this._api.get(path, query);
        for (;;) {
            rows.push(...page.items.filter(Boolean).map(map).filter(Boolean));
            if (!page.next || rows.length >= max)
                return rows;
            page = await this._api.get(page.next);
        }
    }

    _fetch_playlists() {
        return this._all('/me/playlists', {limit: 50}, playlistRow, 500);
    }

    _fetch_albums() {
        return this._all('/me/albums', {limit: 50, market: 'from_token'},
            i => i.album && albumRow(i.album), 300);
    }

    async _fetch_liked() {
        return this._tracks(await this._api.get('/me/tracks', {limit: 50, market: 'from_token'}));
    }

    async _fetch_recent() {
        const {items} = await this._api.get('/me/player/recently-played', {limit: 50});
        const seen = new Set();
        const tracks = items.map(i => trackRow(i.track))
            .filter(r => !seen.has(r.uri) && seen.add(r.uri));
        const contexts = [...new Set(items.map(i => i.context?.uri)
            .filter(u => /^spotify:(playlist|album):/.test(u ?? '')))];
        await this._resolve([...this._history, ...contexts].slice(0, 12));
        return {tracks, contexts};
    }

    // Pas de recommandations Spotify pour les applications personnelles :
    // sorties des artistes écoutés et titres likés piochés au hasard.
    async _fetch_suggest() {
        const [recent, liked] = await Promise.all([this.refresh('recent'), this.refresh('liked')]);
        const saved = new Set((this.data('albums') ?? []).map(a => a.uri));
        const artists = [...new Map(recent.tracks.filter(t => t.artist)
            .map(t => [t.artist, t.subtitle.split(', ')[0]])).entries()];
        const byArtist = [];
        for (const [id, name] of shuffled(artists).slice(0, 6)) {
            if (byArtist.length === 2)
                break;
            try {
                const res = await this._api.get(`/artists/${id}/albums`,
                    {include_groups: 'album,single', limit: 10});
                const albums = res.items.map(albumRow).filter(a => !saved.has(a.uri)).slice(0, 4);
                if (albums.length === 4)
                    byArtist.push({name, albums});
            } catch (e) {
                if (e.status === 429)
                    break;
            }
        }
        let again = [];
        if (liked.total > 0) {
            const offset = Math.floor(Math.random() * Math.max(1, liked.total - 50));
            const page = this._tracks(await this._api.get('/me/tracks',
                {limit: 50, offset, market: 'from_token'}));
            again = shuffled(page.rows.filter(r => !r.disabled)).slice(0, 4);
        }
        return {byArtist, again};
    }

    _tracks(res, album = null) {
        return {
            rows: res.items.map(i => {
                const t = i?.item ?? i?.track ?? (i?.uri ? i : null);
                return t && {...trackRow(t, album), ...i.added_at ? {added: i.added_at} : {}};
            }).filter(Boolean),
            next: res.next ?? null,
            total: res.total ?? 0,
        };
    }

    /* ---------- contenu d'une playlist, d'un album, d'un artiste ---------- */

    detail(row) {
        return this.data(`detail:${row.uri}`);
    }

    openDetail(row) {
        const key = `detail:${row.uri}`;
        const entry = this._entries[key];
        if (entry) {
            // snapshot_id change dès que la playlist est modifiée.
            const current = this._byUri(row.uri)?.snapshot ?? row.snapshot;
            const fresh = row.kind === 'playlist'
                ? current && entry.data.snapshot === current
                : Date.now() - entry.time < 24 * HOUR;
            if (fresh)
                return Promise.resolve(entry.data);
        }
        return this._fetch(key, async () => {
            if (row.kind === 'playlist') {
                const snapshot = this._byUri(row.uri)?.snapshot ?? row.snapshot;
                return {rows: await this._playlistRows(row.id), next: null, snapshot};
            }
            if (row.kind === 'album') {
                const res = await this._api.get(`/albums/${row.id}/tracks`, {limit: 50, market: 'from_token'});
                return this._tracks(res, {images: [{url: row.thumb || row.image, width: 64}]});
            }
            const res = await this._api.get(`/artists/${row.id}/albums`,
                {include_groups: 'album,single', limit: 10});
            return {rows: res.items.map(albumRow), next: res.next ?? null, total: res.total ?? 0};
        });
    }

    // Toute la playlist, pages demandées en parallèle : il faut tout avoir
    // pour pouvoir trier par date d'ajout.
    async _playlistRows(id) {
        const get = offset => this._api.get(`/playlists/${id}/items`, {
            limit: 50, offset, market: 'from_token',
            fields: `total,items(added_at,item(${TRACK_FIELDS},is_playable))`,
        });
        const first = await get(0);
        const offsets = [];
        for (let o = 50; o < Math.min(first.total, MAX_TRACKS); o += 50)
            offsets.push(o);
        const pages = [first];
        while (offsets.length)
            pages.push(...await Promise.all(offsets.splice(0, 6).map(get)));
        return pages.flatMap(p => p.items).filter(i => i?.item)
            .map(i => ({...trackRow(i.item), added: i.added_at ?? ''}));
    }

    keepsOrder(uri) {
        return this._settings.get_strv('original-order').includes(uri);
    }

    toggleOrder(uri) {
        const list = this._settings.get_strv('original-order');
        this._settings.set_strv('original-order', list.includes(uri)
            ? list.filter(u => u !== uri) : [...list, uri]);
    }

    // Derniers ajouts en premier, sauf choix contraire. Les titres ajoutés
    // ensemble (un album, par exemple) restent dans leur ordre.
    sorted(row, rows) {
        if (row.kind !== 'playlist' || this.keepsOrder(row.uri))
            return rows;
        return rows.map((r, i) => [r, i])
            .sort(([a, i], [b, j]) => a.added === b.added ? i - j : a.added < b.added ? 1 : -1)
            .map(([r]) => r);
    }

    // Titres à lire, dans l'ordre affiché.
    async playOrder(row) {
        let rows;
        if (row.kind === 'liked') {
            const first = await this.refresh('liked');
            const key = `${first.rows[0]?.uri}/${first.total}`;
            if (this._likedOrder?.key !== key) {
                const offsets = [];
                for (let o = 50; o < Math.min(first.total, MAX_LIKED_PLAY); o += 50)
                    offsets.push(o);
                const pages = await Promise.all(offsets.map(offset =>
                    this._api.get('/me/tracks', {limit: 50, offset, market: 'from_token'})));
                this._likedOrder = {
                    key, rows: [...first.rows, ...pages.flatMap(p => this._tracks(p).rows)],
                };
            }
            rows = this._likedOrder.rows;
        } else {
            rows = this.sorted(row, (await this.openDetail(row)).rows);
        }
        return rows.filter(r => !r.disabled).map(r => r.uri);
    }

    /* ---------- actions du menu ---------- */

    async editablePlaylists() {
        const me = await this._api.userId();
        const list = await this.refresh('playlists');
        const recent = this.running.map(r => r.uri);
        const rank = p => recent.includes(p.uri) ? recent.indexOf(p.uri) : recent.length;
        return list.filter(p => p.owner === me || p.shared)
            .map((p, i) => [rank(p), i, p]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(x => x[2]);
    }

    async canEdit(row) {
        const p = this._byUri(row?.uri) ?? row;
        return p?.kind === 'playlist' && (p.shared || !!p.owner && p.owner === await this._api.userId());
    }

    // false si le titre y est déjà.
    async addToPlaylist(playlist, uri) {
        const {rows} = await this.openDetail(playlist);
        if (rows.some(r => r.uri === uri))
            return false;
        await this._api.addToPlaylist(playlist.id, uri);
        this._edited(playlist);
        return true;
    }

    async removeFromPlaylist(playlist, uri) {
        await this._api.removeFromPlaylist(playlist.id, uri);
        this._edited(playlist);
    }

    _edited(playlist) {
        delete this._entries[`detail:${playlist.uri}`];
        this.refresh('playlists', true).catch(() => {});
    }

    // Artiste et album d'un titre, sous la forme attendue par les pages.
    async trackLinks(uri) {
        const t = await this._api.get(`/tracks/${uri.split(':')[2]}`, {market: 'from_token'});
        return {album: albumRow(t.album), artists: t.artists.map(a => artistRow(a))};
    }

    async more(next, row = null) {
        const res = await this._api.get(next);
        if (row?.kind === 'artist')
            return {rows: res.items.map(albumRow), next: res.next ?? null};
        return this._tracks(res, row?.kind === 'album'
            ? {images: [{url: row.thumb || row.image, width: 64}]} : null);
    }

    /* ---------- accueil ---------- */

    _byUri(uri) {
        return this.data('playlists')?.find(p => p.uri === uri) ??
            this.data('albums')?.find(a => a.uri === uri) ?? null;
    }

    async _resolve(uris) {
        await Promise.all(uris.map(async uri => {
            if (this._contexts[uri] !== undefined || this._byUri(uri))
                return;
            const [, kind, id] = uri.split(':');
            try {
                this._contexts[uri] = kind === 'playlist'
                    ? playlistRow(await this._api.get(`/playlists/${id}`,
                        {fields: 'uri,id,name,images,owner(display_name),snapshot_id'}))
                    : albumRow(await this._api.get(`/albums/${id}`, {market: 'from_token'}));
            } catch (e) {
                // Playlists de Spotify : pas de fiche, ne plus redemander.
                if (e.status === 403 || e.status === 404)
                    this._contexts[uri] = null;
            }
        }));
    }

    // Retenir tout de suite ce qui est lancé : l'historique de Spotify a du retard.
    noteContext(uri) {
        if (!/^spotify:(playlist|album):/.test(uri ?? '') || this._history[0] === uri)
            return;
        this._history = [uri, ...this._history.filter(u => u !== uri)].slice(0, MAX_HISTORY);
        this._save();
        this._resolve([uri]).then(() => !this._dead && this.emit('updated', 'recent')).catch(() => {});
    }

    // Fiche d'une playlist ou d'un album d'après son adresse, si connue.
    lookup(uri) {
        return this._byUri(uri) ?? this._contexts[uri] ?? null;
    }

    get running() {
        const uris = new Set([...this._history, ...this.data('recent')?.contexts ?? []]);
        return [...uris].map(u => this._byUri(u) ?? this._contexts[u]).filter(Boolean);
    }

    get pinned() {
        let pins = [];
        try {
            pins = JSON.parse(this._settings.get_string('pinned'));
        } catch {
            // Réglage abîmé : repartir de zéro.
        }
        // Préférer la version à jour (nom ou image changés).
        return pins.map(p => this._byUri(p.uri) ?? p);
    }

    isPinned(uri) {
        return this.pinned.some(p => p.uri === uri);
    }

    togglePin(row) {
        const pins = this.pinned;
        const on = !pins.some(p => p.uri === row.uri);
        const {kind, uri, id, title, subtitle, image, thumb, round} = row;
        this._settings.set_string('pinned', JSON.stringify(on
            ? [...pins, {kind, uri, id, title, subtitle, image, thumb, round}]
            : pins.filter(p => p.uri !== uri)));
        this.emit('updated', 'pins');
        return on;
    }

    /* ---------- recherche ---------- */

    searchLocal(q) {
        const words = fold(q).split(/\s+/);
        const match = r => words.every(w => fold(`${r.title} ${r.subtitle}`).includes(w));
        return [...this.data('playlists') ?? [], ...this.data('albums') ?? []].filter(match).slice(0, 3);
    }

    searchCached(q) {
        return this._searches.get(fold(q)) ?? null;
    }

    async search(q) {
        // Pas de market=from_token ici : la recherche exigerait alors
        // l'autorisation user-read-private. 10 est le maximum accepté.
        const r = await this._api.get('/search',
            {q, type: 'track,artist,album,playlist', limit: 10});
        const rows = (list, map, n) => (list?.items ?? []).filter(Boolean).slice(0, n).map(map);
        const result = {
            tracks: rows(r.tracks, t => trackRow(t), 10),
            artists: rows(r.artists, artistRow, 4),
            albums: rows(r.albums, albumRow, 4),
            playlists: rows(r.playlists, playlistRow, 4),
        };
        if (this._searches.size > 60)
            this._searches.delete(this._searches.keys().next().value);
        this._searches.set(fold(q), result);
        return result;
    }

    /* ---------- disque ---------- */

    async _load() {
        const text = await new Promise(resolve => {
            Gio.File.new_for_path(FILE).load_contents_async(null, (f, res) => {
                try {
                    resolve(new TextDecoder().decode(f.load_contents_finish(res)[1]));
                } catch {
                    resolve(null);
                }
            });
        });
        try {
            const saved = JSON.parse(text);
            if (saved?.version >= 1 && !this._dead) {
                this._entries = saved.entries;
                // Version 1 : playlists sans dates d'ajout, à recharger.
                if (saved.version < VERSION) {
                    Object.keys(this._entries).filter(k => k.startsWith('detail:'))
                        .forEach(k => delete this._entries[k]);
                    // Version 2 : ni propriétaires ni dates des likés ; afficher, mais recharger.
                    Object.values(this._entries).forEach(e => (e.time = 0));
                }
                this._history = saved.history;
                this._contexts = saved.contexts;
                this.emit('updated', 'all');
            }
        } catch {
            // Cache illisible : il sera reconstruit.
        }
    }

    _save() {
        if (this._saveId || this._dead)
            return;
        this._saveId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 3, () => {
            this._saveId = 0;
            this._write();
            return GLib.SOURCE_REMOVE;
        });
    }

    _write() {
        const details = Object.entries(this._entries).filter(([k]) => k.startsWith('detail:'));
        const kept = details.filter(([, e]) => e.data.rows.length <= MAX_SAVED_ROWS)
            .sort(([, a], [, b]) => b.time - a.time).slice(0, MAX_SAVED_DETAILS);
        const entries = Object.fromEntries([
            ...Object.entries(this._entries).filter(([k]) => !k.startsWith('detail:')), ...kept,
        ]);
        const json = JSON.stringify({
            version: VERSION, entries, history: this._history, contexts: this._contexts,
        });
        const file = Gio.File.new_for_path(FILE);
        file.replace_contents_bytes_async(new GLib.Bytes(new TextEncoder().encode(json)), null, false,
            Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, null, (f, res) => {
                try {
                    f.replace_contents_finish(res);
                } catch (e) {
                    console.warn(`Popspot : cache non enregistré (${e.message})`);
                }
            });
    }

    destroy() {
        if (this._saveId) {
            GLib.source_remove(this._saveId);
            this._write();
        }
        if (this._warmId)
            GLib.source_remove(this._warmId);
        this._dead = true;
    }
}
