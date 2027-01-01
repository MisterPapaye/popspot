import GLib from 'gi://GLib';

const data = GLib.build_filenamev([GLib.get_user_data_dir(), 'popspot']);

export const SERVICE = 'popspot.service';
export const DEVICE_NAME = 'Popspot';
export const PLAYER_DIR = GLib.build_filenamev([data, 'player']);
export const BINARY = GLib.build_filenamev([data, 'soloist']);
export const COVER_DIR = GLib.build_filenamev([GLib.get_user_cache_dir(), 'popspot', 'covers']);
