// File d'attente modifiable.
//
// Le lecteur sait seulement lire la file et y ajouter un titre. Popspot garde
// donc sa propre version (« plan ») et la fait jouer au changement de titre,
// uniquement si le lecteur s'apprête à jouer autre chose : le titre en cours
// n'est jamais coupé.
import GLib from 'gi://GLib';
import {EventEmitter} from 'resource:///org/gnome/shell/misc/signals.js';

import {DEVICE_NAME} from './paths.js';

// Avance sur la fin du titre, pour couvrir le délai de la requête.
const LEAD_MS = 450;
// À partir de là, le lecteur n'a peut-être pas annoncé toute la suite.
const LONG_QUEUE = 50;
const SETTLE_MS = 5000;

const same = (a, b) => a.length === b.length && a.every((e, i) => e.uri === b[i].uri);
const startsWith = (list, head) => list.length >= head.length && head.every((e, i) => e.uri === list[i].uri);

export class QueueEditor extends EventEmitter {
    constructor(soloist, api) {
        super();
        this._soloist = soloist;
        this._api = api;
        // Fourni par la fenêtre : suite de la playlist au-delà de la file annoncée.
        this.tailProvider = null;
        this._plan = null;
        this._timer = 0;
        this._natives = [];
        this._track = soloist.track?.uri;
        this._entry = soloist.track;
        soloist.connectObject('changed', (_s, what) => this._onPlayer(what), this);
        soloist.onNext = () => this._next();
    }

    get items() {
        return this._plan ?? this._soloist.queue;
    }

    // Des changements attendent encore d'être pris en compte par le lecteur.
    get edited() {
        return !!this._plan;
    }

    /* ---------- modifications ---------- */

    _edit(list) {
        const s = this._soloist;
        if (!this._plan) {
            this.emit('begin');
            // Requête préalable faite maintenant, pas à la fin du titre.
            this._api.findDevice(DEVICE_NAME).catch(() => {});
            this._context = s.context?.uri;
            const known = new Set([...s.history, ...s.queue, ...s.track ? [s.track] : []].map(e => e.uri));
            this._tail = s.queue.length >= LONG_QUEUE && this.tailProvider
                ? this.tailProvider(known, s.queue.at(-1).uri).catch(() => []) : Promise.resolve([]);
        }
        this._applied = false;
        this._plan = !this._busy && same(list, s.queue) ? null : list;
        this._schedule();
        this.emit('changed');
    }

    remove(index) {
        this._edit(this.items.filter((_e, i) => i !== index));
    }

    move(from, to) {
        const list = [...this.items];
        list.splice(to, 0, ...list.splice(from, 1));
        this._edit(list);
    }

    // Retire ce que l'utilisateur a ajouté ; la playlist continue ensuite.
    clearAdded() {
        this._edit(this.items.filter(e => e.source !== 'queue'));
    }

    add(entry) {
        if (!this._plan)
            return this._soloist.enqueue(entry.uri);
        const list = [...this._plan];
        list.splice(list.findLastIndex(e => e.source === 'queue') + 1, 0, {...entry, source: 'queue'});
        this._edit(list);
        return true;
    }

    addNext(entry) {
        // Sans autre ajout en attente, le lecteur le place déjà en tête.
        if (!this._plan && !this._soloist.queue.some(e => e.source === 'queue'))
            return this._soloist.enqueue(entry.uri);
        if (!this._soloist.loggedIn)
            return false;
        this._edit([{...entry, source: 'queue'}, ...this.items]);
        return true;
    }

    // Jouer tout de suite ce titre, puis ceux qui le suivent.
    jump(index) {
        this._edit(this.items.slice(index));
        // Même sans différence avec le lecteur, il faut lancer la lecture.
        this._plan ??= [...this._soloist.queue];
        return this._apply();
    }

    // Oublier les changements : retour à la file du lecteur.
    reset() {
        this._stopTimer();
        this._landing = null;
        if (!this._plan)
            return;
        this._plan = null;
        this.emit('changed');
    }

    /* ---------- application ---------- */

    _stopTimer() {
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = 0;
    }

    // Le lecteur jouerait-il autre chose que prévu ?
    get _differs() {
        return !!this._plan && this._plan[0]?.uri !== this._soloist.queue[0]?.uri;
    }

    _schedule() {
        this._stopTimer();
        const s = this._soloist;
        if (!this._differs || this._busy || !s.playing || !s.track?.duration || s.repeat === 'track')
            return;
        // Juste après une application, attendre l'état à jour du lecteur.
        const ms = Math.max(0, s.track.duration - s.position - LEAD_MS, (this._waitUntil ?? 0) - Date.now());
        this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._timer = 0;
            this._apply();
            return GLib.SOURCE_REMOVE;
        });
    }

    // Bouton « suivant » : vrai si la file modifiée s'en charge.
    _next() {
        if (this._busy)
            return true;
        if (!this._plan?.length || !this._differs)
            return false;
        this._apply();
        return true;
    }

    async _apply() {
        if (this._busy || !this._plan)
            return;
        this._stopTimer();
        const s = this._soloist;
        const [first, ...rest] = this._plan;
        if (!first && this._applied && this._sticky && this._stopped) {
            // Déjà demandé sans effet : s'arrêter simplement là.
            this._plan = null;
            s.pause();
            this.emit('changed');
            return;
        }
        this._stopped = !first && !!this._sticky;
        this._busy = true;
        this._landing = first?.uri ?? null;
        this._plan = rest;
        this.emit('changed');
        let paused = false;
        try {
            const tail = await this._tail;
            // L'aléatoire mélangerait l'ordre choisi.
            if (s.shuffle)
                s.setShuffle(false);
            // Le lecteur garde ses titres ajoutés d'une lecture à l'autre : si
            // on l'a constaté, les passer en silence pour qu'ils ne
            // reviennent pas. Ceux à garder sont dans la liste envoyée.
            const extra = this._sticky ? s.queue.filter(e => e.source === 'queue').length : 0;
            const position = Math.round(s.position);
            const current = s.track.uri;
            if (extra) {
                for (let i = 0; i < extra; i++)
                    s.skip();
                s.pause();
                paused = true;
            }
            this._fresh = false;
            const uris = first ? [first.uri, ...rest.map(e => e.uri), ...tail] : [current];
            // File vidée : finir le titre en cours, puis s'arrêter.
            await this._api.playUris(DEVICE_NAME, uris, first ? 0 : position);
            this._busy = false;
            if (this._dead)
                return;
            this._applied = true;
            this._appliedAt = Date.now();
            this._waitUntil = this._fresh ? 0 : Date.now() + 3000;
            this._hasTail = tail.length > 0;
            this._natives = [];
            if (this._fresh)
                this._checkSticky();
            this.emit('applied', uris);
            this._settle();
            this._schedule();
        } catch (e) {
            this._busy = false;
            if (this._dead)
                return;
            if (paused)
                s.play();
            this.reset();
            this.emit('error', e.message);
        }
    }

    // Après une application, tout titre « ajouté » encore annoncé est un reste.
    _checkSticky() {
        if (this._plan && this._applied && this._soloist.queue.some(e => e.source === 'queue'))
            this._sticky = true;
    }

    // Le lecteur a repris la même suite : plus rien à imposer.
    _settle() {
        const queue = this._soloist.queue;
        if (!this._plan || this._busy)
            return;
        let done;
        if (!this._applied)
            done = same(this._plan, queue);
        else if (this._plan.length)
            done = startsWith(queue, this._plan);
        else
            done = this._hasTail || !queue.length;
        if (done) {
            this._plan = null;
            this._stopTimer();
            this.emit('changed');
        }
    }

    _onPlayer(what) {
        const s = this._soloist;
        const all = what === 'all';
        if (all && (!s.loggedIn || !s.active)) {
            // Musique partie sur un autre appareil : ne pas la reprendre.
            this._track = s.track?.uri;
            this._entry = s.track;
            this.reset();
            return;
        }
        if (what === 'queue') {
            if (s.queue[0])
                this._natives = [this._natives.at(-1), s.queue[0].uri];
            this._fresh = true;
            this._waitUntil = 0;
            if (!this._busy)
                this._checkSticky();
            this._settle();
        }
        if ((all || what === 'context') && this._plan && s.context?.uri !== this._context) {
            if (this._busy || this._applied && Date.now() - this._appliedAt < SETTLE_MS) {
                this._context = s.context?.uri;
            } else {
                // Autre chose a été lancé, ici ou depuis le téléphone.
                this.reset();
                return;
            }
        }
        if ((all || what === 'track') && s.track?.uri !== this._track) {
            const left = this._entry;
            this._track = s.track?.uri;
            this._entry = s.track;
            this._onTrack(this._track, left);
        }
        if (['all', 'track', 'status', 'position', 'queue', 'options'].includes(what))
            this._schedule();
    }

    _onTrack(uri, left) {
        if (!this._plan || this._busy)
            return;
        if (uri === this._landing) {
            this._landing = null;
        } else if (uri === this._plan[0]?.uri) {
            this._plan = this._plan.slice(1);
            this.emit('changed');
        } else if (left && (this._soloist.queue[0]?.uri === left.uri || this._soloist.history.at(-1)?.uri === uri)) {
            // Retour en arrière : le titre quitté redevient le suivant.
            this._plan = [{...left, source: 'context'}, ...this._plan];
            this.emit('changed');
        } else if (this._plan.length && this._natives.includes(uri)) {
            // « Suivant » depuis un autre appareil : reprendre la bonne suite.
            this._apply();
        }
    }

    destroy() {
        this._dead = true;
        this._stopTimer();
        this._soloist.onNext = null;
        this._soloist.disconnectObject(this);
    }
}
