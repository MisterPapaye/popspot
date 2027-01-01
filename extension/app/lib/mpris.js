// Expose le lecteur en MPRIS : touches multimédia, écran verrouillé, GSConnect.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const BUS_NAME = 'org.mpris.MediaPlayer2.popspot';
const PATH = '/org/mpris/MediaPlayer2';

const ROOT_XML = `<node><interface name="org.mpris.MediaPlayer2">
<method name="Raise"/><method name="Quit"/>
<property name="CanQuit" type="b" access="read"/>
<property name="CanRaise" type="b" access="read"/>
<property name="HasTrackList" type="b" access="read"/>
<property name="Identity" type="s" access="read"/>
<property name="SupportedUriSchemes" type="as" access="read"/>
<property name="SupportedMimeTypes" type="as" access="read"/>
</interface></node>`;

const PLAYER_XML = `<node><interface name="org.mpris.MediaPlayer2.Player">
<method name="Next"/><method name="Previous"/><method name="Pause"/>
<method name="PlayPause"/><method name="Stop"/><method name="Play"/>
<method name="Seek"><arg direction="in" type="x" name="Offset"/></method>
<method name="SetPosition"><arg direction="in" type="o" name="TrackId"/><arg direction="in" type="x" name="Position"/></method>
<method name="OpenUri"><arg direction="in" type="s" name="Uri"/></method>
<signal name="Seeked"><arg type="x" name="Position"/></signal>
<property name="PlaybackStatus" type="s" access="read"/>
<property name="LoopStatus" type="s" access="readwrite"/>
<property name="Rate" type="d" access="readwrite"/>
<property name="Shuffle" type="b" access="readwrite"/>
<property name="Metadata" type="a{sv}" access="read"/>
<property name="Volume" type="d" access="readwrite"/>
<property name="Position" type="x" access="read"/>
<property name="MinimumRate" type="d" access="read"/>
<property name="MaximumRate" type="d" access="read"/>
<property name="CanGoNext" type="b" access="read"/>
<property name="CanGoPrevious" type="b" access="read"/>
<property name="CanPlay" type="b" access="read"/>
<property name="CanPause" type="b" access="read"/>
<property name="CanSeek" type="b" access="read"/>
<property name="CanControl" type="b" access="read"/>
</interface></node>`;

const LOOP = {off: 'None', context: 'Playlist', track: 'Track'};

export class MprisServer {
    constructor(soloist, onRaise) {
        this._s = soloist;
        this._ownerId = 0;
        this._last = {};

        this._root = Gio.DBusExportedObject.wrapJSObject(ROOT_XML, {
            Raise: () => onRaise(),
            Quit() {},
            CanQuit: false,
            CanRaise: true,
            HasTrackList: false,
            Identity: 'Spotify',
            SupportedUriSchemes: ['spotify'],
            SupportedMimeTypes: [],
        });

        const self = this;
        this._player = Gio.DBusExportedObject.wrapJSObject(PLAYER_XML, {
            Next: () => soloist.next(),
            Previous: () => soloist.previous(),
            Pause: () => soloist.pause(),
            Stop: () => soloist.pause(),
            Play: () => soloist.play(),
            PlayPause: () => soloist.playPause(),
            Seek: offset => soloist.seek(soloist.position + Number(offset) / 1000),
            SetPosition: (id, pos) => {
                if (id === self._trackId())
                    soloist.seek(Number(pos) / 1000);
            },
            OpenUri: uri => soloist.play(uri),
            get PlaybackStatus() {
                return self._status();
            },
            get LoopStatus() {
                return LOOP[soloist.repeat] ?? 'None';
            },
            set LoopStatus(v) {
                soloist.setRepeat(Object.keys(LOOP).find(k => LOOP[k] === v) ?? 'off');
            },
            get Shuffle() {
                return soloist.shuffle;
            },
            set Shuffle(v) {
                soloist.setShuffle(v);
            },
            get Metadata() {
                return self._metadata();
            },
            get Volume() {
                return soloist.volume / 100;
            },
            set Volume(v) {
                soloist.setVolume(v * 100);
            },
            get Position() {
                return Math.round(soloist.position * 1000);
            },
            Rate: 1, MinimumRate: 1, MaximumRate: 1,
            CanGoNext: true, CanGoPrevious: true, CanPlay: true,
            CanPause: true, CanSeek: true, CanControl: true,
        });
        this._root.export(Gio.DBus.session, PATH);
        this._player.export(Gio.DBus.session, PATH);

        this._changedId = soloist.connect('changed', (_o, what) => this._sync(what));
        this._sync('all');
    }

    _status() {
        if (!this._s.track)
            return 'Stopped';
        return this._s.playing ? 'Playing' : 'Paused';
    }

    _trackId() {
        const id = this._s.track?.uri.replace(/[^A-Za-z0-9]/g, '_');
        return id ? `/local/popspot/${id}` : '/org/mpris/MediaPlayer2/TrackList/NoTrack';
    }

    _metadata() {
        const t = this._s.track;
        const meta = {'mpris:trackid': new GLib.Variant('o', this._trackId())};
        if (t) {
            meta['mpris:length'] = new GLib.Variant('x', Math.round(t.duration * 1000));
            meta['mpris:artUrl'] = new GLib.Variant('s', t.coverLarge);
            meta['xesam:title'] = new GLib.Variant('s', t.name);
            meta['xesam:artist'] = new GLib.Variant('as', t.artists);
            meta['xesam:album'] = new GLib.Variant('s', t.album);
            meta['xesam:url'] = new GLib.Variant('s',
                t.uri.replace(/^spotify:(\w+):(\w+)$/, 'https://open.spotify.com/$1/$2'));
        }
        return meta;
    }

    _sync(what) {
        if (what === 'position') {
            if (this._ownerId) {
                this._player.emit_signal('Seeked',
                    new GLib.Variant('(x)', [Math.round(this._s.position * 1000)]));
            }
            return;
        }
        if (what === 'queue' || what === 'context')
            return;

        const values = {
            PlaybackStatus: new GLib.Variant('s', this._status()),
            Metadata: new GLib.Variant('a{sv}', this._metadata()),
            Volume: new GLib.Variant('d', this._s.volume / 100),
            Shuffle: new GLib.Variant('b', this._s.shuffle),
            LoopStatus: new GLib.Variant('s', LOOP[this._s.repeat] ?? 'None'),
        };
        for (const [name, value] of Object.entries(values)) {
            if (this._last[name]?.equal(value))
                continue;
            this._last[name] = value;
            this._player.emit_property_changed(name, value);
        }
        this._player.flush();

        // N'apparaître comme lecteur que lorsqu'un titre est chargé.
        if (this._s.track && !this._ownerId) {
            this._ownerId = Gio.DBus.session.own_name(BUS_NAME,
                Gio.BusNameOwnerFlags.NONE, null, null);
        } else if (!this._s.track && this._ownerId) {
            this._release();
        }
    }

    _release() {
        if (this._ownerId)
            Gio.DBus.session.unown_name(this._ownerId);
        this._ownerId = 0;
    }

    destroy() {
        this._s.disconnect(this._changedId);
        this._release();
        this._root.unexport();
        this._player.unexport();
    }
}
