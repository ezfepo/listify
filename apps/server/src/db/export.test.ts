import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from './index.js';
import './schema.js';
import { createSubPlaylist } from './playlists.js';
import { setSetting } from './settings.js';
import { upsertTrack } from './tracks.js';
import {
  BACKUPS_TO_KEEP,
  deleteUserData,
  exportDatabaseSnapshot,
  importDatabaseSnapshot,
  writeBackupSnapshot,
} from './export.js';

function track(uri: string) {
  return {
    uri,
    name: 'Test Track',
    artists: 'Test Artist',
    album: null,
    imageUrl: null,
    durationMs: 1000,
    addedAt: null,
    isLocal: false,
    isrc: null,
  };
}

beforeEach(() => {
  db.exec(
    'DELETE FROM tracks; DELETE FROM playlists; DELETE FROM playlist_tracks; DELETE FROM settings;',
  );
});

describe('exportDatabaseSnapshot / importDatabaseSnapshot', () => {
  it('round-trips tracks, playlists and their assignment', () => {
    upsertTrack(track('spotify:track:1'), 'inbox');
    const playlist = createSubPlaylist({ name: 'Sad' });
    db.prepare(
      'INSERT INTO playlist_tracks (playlist_id, track_uri, assigned_at) VALUES (?, ?, ?)',
    ).run(playlist.id, 'spotify:track:1', new Date().toISOString());
    setSetting('main_playlist_spotify_id', 'main123');
    setSetting('archive_playlist_spotify_id', 'archive123');
    setSetting('spotify_access_token', 'super-secret-token');

    const snapshot = exportDatabaseSnapshot();

    expect(snapshot.tables.tracks).toHaveLength(1);
    expect(snapshot.tables.playlists).toHaveLength(1);
    expect(snapshot.tables.playlist_tracks).toHaveLength(1);
    expect(snapshot.settings).toEqual({
      main_playlist_spotify_id: 'main123',
      archive_playlist_spotify_id: 'archive123',
    });
    // Never leak OAuth tokens into an exported snapshot.
    expect(Object.keys(snapshot.settings)).not.toContain('spotify_access_token');
    expect(JSON.stringify(snapshot)).not.toContain('super-secret-token');

    db.exec('DELETE FROM tracks; DELETE FROM playlists; DELETE FROM playlist_tracks;');
    importDatabaseSnapshot(snapshot);

    const restoredTrack = db.prepare('SELECT * FROM tracks WHERE uri = ?').get('spotify:track:1');
    expect(restoredTrack).toBeTruthy();
    const restoredPlaylist = db.prepare('SELECT * FROM playlists').get() as { name: string };
    expect(restoredPlaylist.name).toBe('Sad');
    const restoredAssignment = db.prepare('SELECT * FROM playlist_tracks').get();
    expect(restoredAssignment).toBeTruthy();
  });

  it('rejects a snapshot with an unsupported version', () => {
    expect(() =>
      importDatabaseSnapshot({
        version: 2 as unknown as 1,
        exportedAt: new Date().toISOString(),
        tables: {
          tracks: [],
          playlists: [],
          playlist_tracks: [],
          track_features: [],
          track_tags: [],
          playlist_recipes: [],
          enrichment_status: [],
        },
        settings: {},
      }),
    ).toThrow(/unsupported/i);
  });
});

describe('writeBackupSnapshot', () => {
  it('writes a timestamped JSON file into the given directory', () => {
    upsertTrack(track('spotify:track:1'), 'inbox');
    const dir = mkdtempSync(join(tmpdir(), 'listify-backup-'));
    try {
      const path = writeBackupSnapshot(dir);
      expect(path.startsWith(dir)).toBe(true);
      expect(path.endsWith('.json')).toBe(true);
      const contents = JSON.parse(readFileSync(path, 'utf-8'));
      expect(contents.tables.tracks).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('stored Spotify content', () => {
  it('leaves song metadata out of snapshots but keeps URIs', () => {
    upsertTrack(track('spotify:track:1'), 'inbox');
    const [row] = exportDatabaseSnapshot().tables.tracks;
    expect(row).toMatchObject({ uri: 'spotify:track:1', name: '', artists: '' });
    expect(JSON.stringify(row)).not.toContain('Test Artist');
  });

  it('keeps only the newest backups and leaves other files alone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'listify-backup-'));
    try {
      for (let i = 1; i <= BACKUPS_TO_KEEP + 2; i++) {
        writeFileSync(join(dir, `backup-2000-01-0${i}.json`), '{}');
      }
      writeFileSync(join(dir, 'notes.txt'), '');
      const newest = writeBackupSnapshot(dir);
      const files = readdirSync(dir);
      expect(files.filter((f) => f.startsWith('backup-'))).toHaveLength(BACKUPS_TO_KEEP);
      expect(files).toContain('notes.txt');
      expect(
        newest.endsWith(
          files
            .filter((f) => f.startsWith('backup-'))
            .sort()
            .at(-1)!,
        ),
      ).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('deleteUserData empties the library, the log, settings and backups', () => {
    upsertTrack(track('spotify:track:1'), 'inbox');
    createSubPlaylist({ name: 'Sad' });
    setSetting('spotify_refresh_token', 'secret');
    db.prepare(
      "INSERT INTO operations (ts, batch_id, type, status) VALUES ('t', 'b', 'x', 'done')",
    ).run();
    const dir = mkdtempSync(join(tmpdir(), 'listify-backup-'));
    try {
      writeBackupSnapshot(dir);
      deleteUserData(dir);
      for (const table of ['tracks', 'playlists', 'settings', 'operations']) {
        expect(db.prepare(`SELECT * FROM ${table}`).all()).toHaveLength(0);
      }
      expect(readdirSync(dir)).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('deleteUserData works when no backup was ever written', () => {
    expect(() => deleteUserData(join(tmpdir(), 'listify-no-such-dir'))).not.toThrow();
  });
});
