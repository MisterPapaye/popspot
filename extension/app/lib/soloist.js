// Client de l'API WebSocket locale de Spotify Soloist.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';
import {EventEmitter} from 'resource:///org/gnome/shell/misc/signals.js';

import {PLAYER_DIR} from './paths.js';

const QUEUE_LIMIT = 100;

export function entityInfo(entity) {
    if (!entity?.uri)
        return null;
    const d = entity.decorations ?? {};
    const parent = d.parent?.entity;
    const covers = d.visual_identity?.cover ?? parent?.decorations?.visual_identity?.cover ?? [];
    const cover = size => covers.find(c => c.size === size)?.url;
    return {
        uri: entity.uri,
        type: entity.entity_type,
        name: d.identity?.name ?? '',
        artists: (d.creators ?? [])
            .map(c => c.entity?.decorations?.identity?.name).filter(Boolean),
        album: parent?.decorations?.identity?.name ?? '',
        albumUri: parent?.uri ?? '',
        cover: cover('default') ?? cover('large') ?? covers[0]?.url ?? '',
        coverLarge: cover('large') ?? cover('xlarge') ?? covers[0]?.url ?? '',
        duration: d.playback?.duration_ms ?? 0,
    };
}

export class SoloistClient extends EventEmitter {
    constructor(dir = PLAYER_DIR) {
        super();
        this._dir = dir;
        this._session = new Soup.Session();
        this._cancellable = new Gio.Cancellable();
        this._ws = null;
        this._wsIds = [];
        this._retryId = 0;
        this._retryDelay = 1;
        this._connecting = false;
        this._reset();

        GLib.mkdir_with_parents(dir, 0o700);
        this._monitor = Gio.File.new_for_path(dir)
            .monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, null);
        this._monitorId = this._monitor.connect('changed', (_m, file, other) => {
            if (file?.get_basename() === 'ws.port' || other?.get_basename() === 'ws.port') {
                this._retryDelay = 1;
                this._scheduleConnect(300);
            }
        });
        this._connect();
    }

    _reset() {
        this.connected = false;
        this.loggedIn = false;
        this.status = 'idle';
        this.track = null;
        this.context = null;
        this.volume = 0;
        this.shuffle = false;
        this.repeat = 'off';
        this.queue = [];
        this.previous = [];
        // Faux quand la musique joue sur un autre appareil.
        this.active = true;
        this._position = {position_ms: 0, timestamp_ms: 0, speed: 0};
        this._fullQueueAsked = false;
    }

    get playing() {
        return this.status === 'playing' || this.status === 'buffering';
    }

    get position() {
        const {position_ms: pos, timestamp_ms: ts, speed} = this._position;
        const elapsed = speed ? (Date.now() - ts) * speed : 0;
        const max = this.track?.duration || Number.MAX_SAFE_INTEGER;
        return Math.min(max, Math.max(0, pos + elapsed));
    }

    _scheduleConnect(ms) {
        if (this._retryId)
            GLib.source_remove(this._retryId);
        this._retryId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._retryId = 0;
            this._connect();
            return GLib.SOURCE_REMOVE;
        });
    }

    async _connect() {
        if (this._ws || this._connecting)
            return;
        this._connecting = true;
        let portKnown = false;
        try {
            const file = Gio.File.new_for_path(`${this._dir}/ws.port`);
            const [bytes] = await new Promise((resolve, reject) =>
                file.load_contents_async(this._cancellable, (f, res) => {
                    try {
                        const [, contents] = f.load_contents_finish(res);
                        resolve([contents]);
                    } catch (e) {
                        reject(e);
                    }
                }));
            const port = parseInt(new TextDecoder().decode(bytes).trim());
            if (!(port > 0 && port < 65536))
                throw new Error('port invalide');
            portKnown = true;
            const ws = await new Promise((resolve, reject) =>
                this._session.websocket_connect_async(
                    Soup.Message.new('GET', `ws://127.0.0.1:${port}/`),
                    null, [], GLib.PRIORITY_DEFAULT, this._cancellable, (s, res) => {
                        try {
                            resolve(s.websocket_connect_finish(res));
                        } catch (e) {
                            reject(e);
                        }
                    }));
            this._attach(ws);
        } catch {
            // Fichier absent : le moniteur préviendra au démarrage du service.
            // Port connu mais injoignable : démarrage en cours ou arrêt brutal.
            if (portKnown && !this._cancellable.is_cancelled()) {
                this._scheduleConnect(this._retryDelay * 1000);
                this._retryDelay = Math.min(30, this._retryDelay * 2);
            }
        } finally {
            this._connecting = false;
        }
    }

    _attach(ws) {
        ws.max_incoming_payload_size = 4 * 1024 * 1024;
        this._ws = ws;
        this._retryDelay = 1;
        this._wsIds = [
            ws.connect('message', (_w, type, bytes) => {
                if (type !== Soup.WebsocketDataType.TEXT)
                    return;
                let msg;
                try {
                    msg = JSON.parse(new TextDecoder().decode(bytes.toArray()));
                } catch {
                    return;
                }
                this._onMessage(msg);
            }),
            ws.connect('closed', () => {
                this._detach();
                this._reset();
                this.emit('changed', 'all');
                this._scheduleConnect(1000);
            }),
        ];
        this.connected = true;
        this.emit('changed', 'all');
        this._send('get_auth_state');
    }

    _detach() {
        this._wsIds.forEach(id => this._ws?.disconnect(id));
        this._wsIds = [];
        this._ws = null;
    }

    _onMessage(msg) {
        switch (msg.type) {
        case 'auth_state': {
            const was = this.loggedIn;
            this.loggedIn = !!msg.logged_in;
            this.active = msg.is_active !== false;
            if (this.loggedIn && !was) {
                this._send('get_state');
                this._send('get_queue', {limit: QUEUE_LIMIT});
                this._fullQueueAsked = true;
            } else if (!this.loggedIn) {
                this._reset();
                this.connected = true;
            }
            this.emit('changed', 'all');
            break;
        }
        case 'playback_state':
            this.status = msg.status ?? 'idle';
            this.active = msg.is_active !== false;
            this.track = entityInfo(msg.item);
            this.context = entityInfo(msg.context);
            this.volume = msg.volume ?? this.volume;
            this._setOptions(msg.options);
            if (msg.position)
                this._position = msg.position;
            this.emit('changed', 'all');
            break;
        case 'device_changed':
            this.active = msg.is_active !== false;
            this.emit('changed', 'all');
            break;
        case 'track_changed':
            this.track = entityInfo(msg.item);
            this.emit('changed', 'track');
            break;
        case 'playback_changed':
            // Figer la position avant de changer d'état ; position_sync suivra.
            if (msg.status === 'paused') {
                this._position = {
                    position_ms: this.position, timestamp_ms: Date.now(), speed: 0,
                };
            }
            this.status = msg.status;
            this.emit('changed', 'status');
            break;
        case 'position_sync':
            this._position = msg.position;
            this.emit('changed', 'position');
            break;
        case 'volume_changed':
            this.volume = msg.volume;
            this.emit('changed', 'volume');
            break;
        case 'context_changed':
            this.context = entityInfo(msg.context);
            this.emit('changed', 'context');
            break;
        case 'options_changed':
            this._setOptions(msg.options);
            this.emit('changed', 'options');
            break;
        case 'queue_changed': {
            const upcoming = msg.upcoming ?? [];
            const entries = list => list
                .map(e => ({...entityInfo(e.item), source: e.source}))
                .filter(e => e.uri);
            this.queue = entries(upcoming);
            this.previous = entries(msg.previous ?? []);
            // Les diffusions sont limitées à 10 titres : demander la suite.
            if (upcoming.length === 10 && !this._fullQueueAsked) {
                this._fullQueueAsked = true;
                this._send('get_queue', {limit: QUEUE_LIMIT});
            } else {
                this._fullQueueAsked = false;
                this.emit('changed', 'queue');
            }
            break;
        }
        case 'error':
            this.emit('error', msg.message ?? 'Erreur du lecteur');
            break;
        }
    }

    _setOptions(options) {
        if (!options)
            return;
        this.shuffle = !!options.shuffle;
        this.repeat = options.repeat ?? 'off';
    }

    _send(command, fields = {}) {
        if (this._ws?.state !== Soup.WebsocketState.OPEN)
            return false;
        this._ws.send_text(JSON.stringify({type: 'command', command, ...fields}));
        return true;
    }

    play(uri = null) {
        return this._send('play', uri ? {uri} : {});
    }

    pause() {
        return this._send('pause');
    }

    playPause() {
        return this.playing ? this.pause() : this.play();
    }

    // onNext : la file modifiée peut prendre la main (voir queue.js).
    next() {
        return this.onNext?.() || this.skip();
    }

    skip() {
        return this._send('skip_next');
    }

    previous() {
        return this._send('skip_prev');
    }

    seek(ms) {
        return this._send('seek', {position_ms: Math.max(0, Math.round(ms))});
    }

    setVolume(v) {
        return this._send('set_volume', {volume: Math.round(Math.min(100, Math.max(0, v)))});
    }

    setShuffle(enabled) {
        return this._send('set_shuffle', {enabled});
    }

    setRepeat(mode) {
        if (mode === 'track') {
            this._send('set_repeat_context', {enabled: false});
            this._send('set_repeat_track', {enabled: true});
        } else {
            this._send('set_repeat_track', {enabled: false});
            this._send('set_repeat_context', {enabled: mode === 'context'});
        }
    }

    enqueue(uri) {
        return this._send('add_to_queue', {uri});
    }

    destroy() {
        this._cancellable.cancel();
        if (this._retryId)
            GLib.source_remove(this._retryId);
        this._retryId = 0;
        this._monitor.disconnect(this._monitorId);
        this._monitor.cancel();
        const ws = this._ws;
        this._detach();
        if (ws?.state === Soup.WebsocketState.OPEN)
            ws.close(Soup.WebsocketCloseCode.NORMAL, null);
        this._session.abort();
    }
}
