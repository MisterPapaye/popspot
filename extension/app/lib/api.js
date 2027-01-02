// API web Spotify : OAuth PKCE, recherche et bibliothèque.
// Partagé par l'extension et ses préférences : aucun import du Shell ici.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Secret from 'gi://Secret';
import Soup from 'gi://Soup?version=3.0';

export const REDIRECT_URI = 'http://127.0.0.1:43822/callback';
const REDIRECT_PORT = 43822;
const TOKEN_URL = 'https://accounts.spotify.com/api/token';
const SCOPES = [
    'playlist-read-private', 'playlist-read-collaborative',
    'playlist-modify-private', 'playlist-modify-public',
    'user-library-read', 'user-library-modify',
    'user-read-recently-played',
    'user-read-playback-state', 'user-modify-playback-state',
].join(' ');

const SCHEMA = new Secret.Schema('org.gnome.shell.extensions.popspot',
    Secret.SchemaFlags.NONE, {kind: Secret.SchemaAttributeType.STRING});
const ATTRS = {kind: 'refresh-token'};

export class ApiError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

function call(fn) {
    return new Promise((resolve, reject) => fn((finish => res => {
        try {
            resolve(finish(res));
        } catch (e) {
            reject(e);
        }
    })));
}

const loadRefreshToken = () => call(cb => Secret.password_lookup(SCHEMA, ATTRS, null,
    (_o, res) => cb(r => Secret.password_lookup_finish(r))(res)));
const storeRefreshToken = token => call(cb => Secret.password_store(SCHEMA, ATTRS,
    Secret.COLLECTION_DEFAULT, 'Popspot (Spotify)', token, null,
    (_o, res) => cb(r => Secret.password_store_finish(r))(res)));
export const clearRefreshToken = () => call(cb => Secret.password_clear(SCHEMA, ATTRS, null,
    (_o, res) => cb(r => Secret.password_clear_finish(r))(res)));

const encodeForm = obj => Object.entries(obj)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');

async function send(session, message, cancellable) {
    const bytes = await call(cb => session.send_and_read_async(message,
        GLib.PRIORITY_DEFAULT, cancellable,
        (s, res) => cb(r => s.send_and_read_finish(r))(res)));
    const text = new TextDecoder().decode(bytes.toArray());
    let json = null;
    try {
        json = text ? JSON.parse(text) : null;
    } catch {
        // Certaines réponses sans contenu utile ne sont pas du JSON.
    }
    return {status: message.get_status(), json};
}

async function tokenRequest(session, form, cancellable) {
    const message = Soup.Message.new('POST', TOKEN_URL);
    message.set_request_body_from_bytes('application/x-www-form-urlencoded',
        new GLib.Bytes(new TextEncoder().encode(encodeForm(form))));
    const {status, json} = await send(session, message, cancellable);
    if (status !== 200)
        throw new ApiError(status, json?.error_description ?? json?.error ?? `Erreur ${status}`);
    return json;
}

const base64url = bytes => GLib.base64_encode(bytes)
    .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

function randomBytes(n) {
    const stream = Gio.File.new_for_path('/dev/urandom').read(null);
    const bytes = stream.read_bytes(n, null).toArray();
    stream.close(null);
    return bytes;
}

function sha256(text) {
    const hex = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, text, -1);
    return new Uint8Array(hex.match(/../g).map(h => parseInt(h, 16)));
}

// Ouvre le navigateur, attend le retour sur 127.0.0.1 et range le jeton
// dans le trousseau GNOME.
export async function login(clientId, cancellable) {
    const verifier = base64url(randomBytes(48));
    const state = base64url(randomBytes(16));
    const server = new Soup.Server();
    let timeoutId = 0;
    let cancelId = 0;
    try {
        const code = await new Promise((resolve, reject) => {
            server.add_handler('/callback', (_s, msg, _path, query) => {
                const ok = query?.state === state && query?.code;
                const body = ok
                    ? 'Popspot est connecté. Tu peux fermer cet onglet.'
                    : 'Connexion refusée ou invalide.';
                msg.set_status(ok ? 200 : 400, null);
                msg.set_response('text/html; charset=utf-8', Soup.MemoryUse.COPY,
                    new TextEncoder().encode(`<!doctype html><meta charset="utf-8"><title>Popspot</title>
<body style="font:18px system-ui;display:grid;place-items:center;height:90vh;background:#1e1e1e;color:#fff">${body}`));
                if (query?.state !== state)
                    return;
                // Laisser la page partir avant de fermer le serveur.
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
                    if (ok)
                        resolve(query.code);
                    else
                        reject(new Error(query.error ?? 'Connexion refusée'));
                    return GLib.SOURCE_REMOVE;
                });
            });
            server.listen_local(REDIRECT_PORT, Soup.ServerListenOptions.IPV4_ONLY);
            timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 300, () => {
                timeoutId = 0;
                reject(new Error('Délai dépassé'));
                return GLib.SOURCE_REMOVE;
            });
            cancelId = cancellable?.connect(() => reject(new Error('Annulé'))) ?? 0;
            Gio.AppInfo.launch_default_for_uri(
                `https://accounts.spotify.com/authorize?${encodeForm({
                    client_id: clientId,
                    response_type: 'code',
                    redirect_uri: REDIRECT_URI,
                    scope: SCOPES,
                    state,
                    code_challenge_method: 'S256',
                    code_challenge: base64url(sha256(verifier)),
                })}`, null);
        });
        const tokens = await tokenRequest(new Soup.Session(), {
            grant_type: 'authorization_code',
            code,
            redirect_uri: REDIRECT_URI,
            client_id: clientId,
            code_verifier: verifier,
        }, null);
        await storeRefreshToken(tokens.refresh_token);
    } finally {
        if (timeoutId)
            GLib.source_remove(timeoutId);
        if (cancelId)
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                cancellable.disconnect(cancelId);
                return GLib.SOURCE_REMOVE;
            });
        server.disconnect();
    }
}

export class SpotifyApi {
    constructor(settings) {
        this._settings = settings;
        this._session = new Soup.Session({timeout: 20});
        this._cancellable = new Gio.Cancellable();
        this.base = 'https://api.spotify.com/v1';
        this.reset();
    }

    reset() {
        this._access = null;
        this._expires = 0;
        this._refreshing = null;
        this._user = null;
        this._deviceId = null;
    }

    async connected() {
        if (this._access)
            return true;
        return !!this._settings.get_string('client-id') && !!await loadRefreshToken();
    }

    async _token() {
        if (this._access && Date.now() < this._expires)
            return this._access;
        this._refreshing ??= this._refresh().finally(() => (this._refreshing = null));
        return this._refreshing;
    }

    async _refresh() {
        const refresh = await loadRefreshToken();
        if (!refresh)
            throw new ApiError(401, 'Bibliothèque non connectée');
        let json;
        try {
            json = await tokenRequest(this._session, {
                grant_type: 'refresh_token',
                refresh_token: refresh,
                client_id: this._settings.get_string('client-id'),
            }, this._cancellable);
        } catch (e) {
            // Jeton expiré (6 mois) ou révoqué : seule une reconnexion aide.
            if (e instanceof ApiError && e.status === 400 && /refresh|revoked|invalid_grant|expired/i.test(e.message)) {
                await clearRefreshToken();
                throw new ApiError(401, 'Session expirée, reconnecte ta bibliothèque');
            }
            throw e;
        }
        if (json.refresh_token && json.refresh_token !== refresh)
            await storeRefreshToken(json.refresh_token);
        this._access = json.access_token;
        this._scopes = json.scope ?? '';
        this._expires = Date.now() + (json.expires_in - 60) * 1000;
        return this._access;
    }

    async request(method, path, {query, body, retried} = {}) {
        const token = await this._token();
        const url = (path.startsWith('http') ? path : this.base + path) +
            (query ? `?${encodeForm(query)}` : '');
        const message = Soup.Message.new(method, url);
        message.request_headers.append('Authorization', `Bearer ${token}`);
        if (body) {
            message.set_request_body_from_bytes('application/json',
                new GLib.Bytes(new TextEncoder().encode(JSON.stringify(body))));
        } else if (method !== 'GET') {
            message.request_headers.set_content_length(0);
        }
        const {status, json} = await send(this._session, message, this._cancellable);
        if (status >= 200 && status < 300)
            return json;
        if (status === 401 && !retried) {
            this._access = null;
            return this.request(method, path, {query, body, retried: true});
        }
        if (status === 429)
            throw new ApiError(429, 'Spotify demande de patienter un peu');
        throw new ApiError(status, json?.error?.message ?? `Erreur Spotify ${status}`);
    }

    get(path, query) {
        return this.request('GET', path, {query});
    }

    async userId() {
        this._user ??= await this.get('/me');
        return this._user.id;
    }

    // Les connexions faites avant l'ajout de cette autorisation ne l'ont pas.
    async canEditPlaylists() {
        await this._token();
        return /playlist-modify-private/.test(this._scopes ?? '');
    }

    addToPlaylist(id, uri) {
        return this.request('POST', `/playlists/${id}/items`, {body: {uris: [uri]}});
    }

    removeFromPlaylist(id, uri) {
        return this.request('DELETE', `/playlists/${id}/items`, {body: {items: [{uri}]}});
    }

    async likedUri() {
        return `spotify:user:${await this.userId()}:collection`;
    }

    async isLiked(uri) {
        const res = await this.get('/me/library/contains', {uris: uri});
        return !!res?.[0];
    }

    setLiked(uri, liked) {
        return this.request(liked ? 'PUT' : 'DELETE', '/me/library', {query: {uris: uri}});
    }

    // Évite d'attendre la recherche du lecteur au premier clic.
    async warm() {
        await this.likedUri();
    }

    // Lance un titre à l'intérieur de sa playlist ou de son album, ce que
    // l'API locale de Soloist ne sait pas faire.
    playInContext(deviceName, contextUri, trackUri) {
        return this._playOn(deviceName, {context_uri: contextUri, offset: {uri: trackUri}});
    }

    // Liste explicite : garantit l'ordre de lecture affiché.
    async playUris(deviceName, uris, position = 0) {
        const at = position ? {position_ms: position} : {};
        try {
            await this._playOn(deviceName, {uris: uris.slice(0, 300), ...at});
        } catch (e) {
            if (e.status !== 400 && e.status !== 413)
                throw e;
            await this._playOn(deviceName, {uris: uris.slice(0, 100), ...at});
        }
    }

    async findDevice(deviceName) {
        if (!this._deviceId) {
            const {devices} = await this.get('/me/player/devices');
            this._deviceId = devices.find(d => d.name === deviceName)?.id ?? null;
        }
    }

    async _playOn(deviceName, body) {
        const attempt = async () => {
            await this.findDevice(deviceName);
            if (!this._deviceId)
                throw new ApiError(404, 'Lecteur introuvable');
            await this.request('PUT', '/me/player/play',
                {query: {device_id: this._deviceId}, body});
        };
        try {
            await attempt();
        } catch (e) {
            if (e.status !== 404)
                throw e;
            this._deviceId = null;
            await attempt();
        }
    }

    destroy() {
        this._cancellable.cancel();
        this._session.abort();
    }
}
