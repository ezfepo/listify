import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  SpotifyPlaylistItemEntry,
  SpotifySavedTrackEntry,
  SpotifySimplifiedPlaylist,
} from '../spotify/schemas.js';

const FIXTURE_PLAYLISTS: SpotifySimplifiedPlaylist[] = [
  { id: 'main123', name: 'Main', owner: { id: 'me', display_name: 'Me' }, items: { total: 2 } },
  {
    id: 'archive456',
    name: 'Main – Archive',
    owner: { id: 'me', display_name: 'Me' },
    items: { total: 1 },
  },
];

const FIXTURE_ITEMS: Record<string, SpotifyPlaylistItemEntry[]> = {
  main123: [
    {
      added_at: '2026-01-01T00:00:00Z',
      is_local: false,
      item: {
        type: 'track',
        uri: 'spotify:track:1',
        id: '1',
        name: 'Song One',
        duration_ms: 200000,
        is_local: false,
        artists: [{ name: 'Artist A' }],
        album: { name: 'Album A', images: [{ url: 'https://img/1.jpg' }] },
      },
    },
    {
      added_at: '2026-01-02T00:00:00Z',
      is_local: false,
      item: {
        type: 'track',
        uri: 'spotify:track:2',
        id: '2',
        name: 'Song Two',
        duration_ms: 210000,
        is_local: false,
        artists: [{ name: 'Artist B' }],
        album: { name: 'Album B' },
      },
    },
    // Podcast episode mixed into Main — should be skipped entirely.
    {
      added_at: '2026-01-03T00:00:00Z',
      is_local: false,
      item: {
        type: 'episode',
        uri: 'spotify:episode:1',
        id: 'e1',
        name: 'Some Podcast',
        is_local: false,
      },
    },
    // A track that's no longer available — item is null, should be skipped.
    { added_at: null, is_local: false, item: null },
  ],
  archive456: [
    {
      added_at: '2025-06-01T00:00:00Z',
      is_local: false,
      item: {
        type: 'track',
        uri: 'spotify:track:3',
        id: '3',
        name: 'Song Three',
        duration_ms: 180000,
        is_local: false,
        artists: [{ name: 'Artist C' }],
        album: { name: 'Album C' },
      },
    },
  ],
  sub789: [
    {
      added_at: '2026-01-05T00:00:00Z',
      is_local: true,
      item: {
        type: 'track',
        uri: 'spotify:local:artist:album:song:123',
        id: null,
        name: 'Local Song',
        is_local: true,
        artists: [{ name: 'Local Artist' }],
      },
    },
  ],
};

const FIXTURE_SAVED_TRACKS: SpotifySavedTrackEntry[] = [
  {
    added_at: '2026-01-10T00:00:00Z',
    track: {
      uri: 'spotify:track:9',
      id: '9',
      name: 'Liked Song',
      duration_ms: 190000,
      is_local: false,
      artists: [{ name: 'Artist Z' }],
      album: { name: 'Album Z' },
    },
  },
];

vi.mock('../spotify/auth.js', () => ({
  getValidAccessToken: vi.fn(async () => 'fake-token'),
}));

vi.mock('../spotify/client.js', () => ({
  getMyPlaylists: vi.fn(async () => FIXTURE_PLAYLISTS),
  getPlaylistItems: vi.fn(
    async (_token: string, playlistId: string) => FIXTURE_ITEMS[playlistId] ?? [],
  ),
  getSavedTracks: vi.fn(async () => FIXTURE_SAVED_TRACKS),
}));

const { db } = await import('../db/index.js');
const { setSetting } = await import('../db/settings.js');
const { assignTrackToPlaylist, createSubPlaylist, getPlaylistBySpotifyId, upsertPlaylist } =
  await import('../db/playlists.js');
const { getTrackStatus, setTrackStatus, upsertTrack } = await import('../db/tracks.js');
const { pull, PullBlockedError, PullSetupError } = await import('./pull.js');
const { getPlaylistItems } = await import('../spotify/client.js');
const { LIKED_SONGS_SENTINEL } = await import('../spotify/liked-songs.js');

beforeEach(() => {
  db.exec(
    'DELETE FROM playlist_tracks; DELETE FROM tracks; DELETE FROM playlists; DELETE FROM settings;',
  );
});

describe('pull', () => {
  it('requires Main and Archive to be configured first', async () => {
    await expect(pull()).rejects.toBeInstanceOf(PullSetupError);
  });

  it('mirrors Main and Archive track counts into the DB', async () => {
    setSetting('main_playlist_spotify_id', 'main123');
    setSetting('archive_playlist_spotify_id', 'archive456');

    const summary = await pull();

    expect(summary.mainTrackCount).toBe(2);
    expect(summary.archiveTrackCount).toBe(1);
    expect(summary.skippedEpisodes).toBe(1);
  });

  it('adopts sub-playlists and links their tracks, flagging local tracks', async () => {
    setSetting('main_playlist_spotify_id', 'main123');
    setSetting('archive_playlist_spotify_id', 'archive456');
    upsertPlaylist('sub789', 'Road', 'sub');

    const summary = await pull();

    expect(summary.subPlaylists).toEqual([{ name: 'Road', trackCount: 1 }]);

    const row = db
      .prepare('SELECT is_local FROM tracks WHERE uri = ?')
      .get('spotify:local:artist:album:song:123') as { is_local: number };
    expect(row.is_local).toBe(1);
  });

  it('sends a track back to inbox when it falls out of its only sub-playlist on re-pull', async () => {
    setSetting('main_playlist_spotify_id', 'main123');
    setSetting('archive_playlist_spotify_id', 'archive456');
    upsertPlaylist('sub789', 'Road', 'sub');
    await pull(); // creates the local 'Road' row and links its one Spotify track

    // A Main song organized into Road locally, but the Spotify side never got it
    // (e.g. Apply hasn't run yet) — the next pull's replace should drop it.
    const road = getPlaylistBySpotifyId('sub789')!;
    assignTrackToPlaylist(road.id, 'spotify:track:1');
    setTrackStatus('spotify:track:1', 'organized');

    await pull({ discardLocalChanges: true });

    expect(getTrackStatus('spotify:track:1')).toBe('inbox');
  });

  describe('local assignments that are not on Spotify yet', () => {
    async function setupWithLocalOnlyPick() {
      setSetting('main_playlist_spotify_id', 'main123');
      setSetting('archive_playlist_spotify_id', 'archive456');
      upsertPlaylist('sub789', 'Road', 'sub');
      await pull();
      upsertTrack(
        {
          uri: 'spotify:track:99',
          name: 'Local-only pick',
          artists: 'A',
          album: null,
          imageUrl: null,
          durationMs: null,
          addedAt: null,
          isLocal: false,
          isrc: null,
        },
        'inbox',
      );
      const road = getPlaylistBySpotifyId('sub789')!;
      assignTrackToPlaylist(road.id, 'spotify:track:99');
      setTrackStatus('spotify:track:99', 'organized');
      return road;
    }

    it('blocks the pull, reporting how many assignments per playlist would be lost', async () => {
      const road = await setupWithLocalOnlyPick();

      const error = await pull().catch((e: unknown) => e);

      expect(error).toBeInstanceOf(PullBlockedError);
      expect((error as InstanceType<typeof PullBlockedError>).pending).toEqual([
        { playlistId: road.id, name: 'Road', count: 1 },
      ]);
    });

    it('writes nothing when blocked', async () => {
      const road = await setupWithLocalOnlyPick();
      const before = db.prepare('SELECT COUNT(*) AS n FROM playlist_tracks').get() as { n: number };

      await expect(pull()).rejects.toBeInstanceOf(PullBlockedError);

      const after = db.prepare('SELECT COUNT(*) AS n FROM playlist_tracks').get() as { n: number };
      expect(after.n).toBe(before.n);
      expect(getTrackStatus('spotify:track:99')).toBe('organized');
      const assigned = db
        .prepare('SELECT 1 FROM playlist_tracks WHERE playlist_id = ? AND track_uri = ?')
        .get(road.id, 'spotify:track:99');
      expect(assigned).toBeTruthy();
    });

    it('proceeds, discarding them, when explicitly told to', async () => {
      const road = await setupWithLocalOnlyPick();

      await pull({ discardLocalChanges: true });

      const assigned = db
        .prepare('SELECT 1 FROM playlist_tracks WHERE playlist_id = ? AND track_uri = ?')
        .get(road.id, 'spotify:track:99');
      expect(assigned).toBeUndefined();
    });

    it('does not block when local and Spotify agree, or when the playlist is not adopted yet', async () => {
      setSetting('main_playlist_spotify_id', 'main123');
      setSetting('archive_playlist_spotify_id', 'archive456');
      upsertPlaylist('sub789', 'Road', 'sub');
      await pull();
      await expect(pull()).resolves.toBeDefined(); // nothing local-only

      // A brand-new local playlist has no spotify_id: its assignments are not pull's business.
      const fresh = createSubPlaylist({ name: 'Fresh' });
      assignTrackToPlaylist(fresh.id, 'spotify:track:1');
      await expect(pull()).resolves.toBeDefined();
    });
  });

  it('forgets songs that are no longer in Main, Archive or any local playlist', async () => {
    const gone = {
      name: 'Old',
      artists: 'A',
      album: null,
      imageUrl: null,
      durationMs: 1,
      addedAt: null,
      isLocal: false,
      isrc: null,
    };
    upsertTrack({ ...gone, uri: 'spotify:track:gone' }, 'inbox');
    upsertTrack({ ...gone, uri: 'spotify:track:assigned' }, 'organized');
    assignTrackToPlaylist(createSubPlaylist({ name: 'Local only' }).id, 'spotify:track:assigned');

    setSetting('main_playlist_spotify_id', 'main123');
    setSetting('archive_playlist_spotify_id', 'archive456');

    await pull();

    const uris = db
      .prepare('SELECT uri FROM tracks')
      .all()
      .map((r) => r.uri);
    expect(uris).not.toContain('spotify:track:gone');
    expect(uris).toContain('spotify:track:assigned');
  });

  it('gives new Main tracks inbox status and Archive-only tracks organized status', async () => {
    setSetting('main_playlist_spotify_id', 'main123');
    setSetting('archive_playlist_spotify_id', 'archive456');

    await pull();

    const mainTrack = db
      .prepare('SELECT status FROM tracks WHERE uri = ?')
      .get('spotify:track:1') as {
      status: string;
    };
    const archiveTrack = db
      .prepare('SELECT status FROM tracks WHERE uri = ?')
      .get('spotify:track:3') as { status: string };

    expect(mainTrack.status).toBe('inbox');
    expect(archiveTrack.status).toBe('organized');
  });

  it('re-pulling clears in_main for tracks no longer in Spotify Main', async () => {
    setSetting('main_playlist_spotify_id', 'main123');
    setSetting('archive_playlist_spotify_id', 'archive456');
    await pull();

    const trimmedMain = (FIXTURE_ITEMS.main123 ?? []).filter(
      (e) => e.item?.uri !== 'spotify:track:2',
    );
    vi.mocked(getPlaylistItems).mockImplementationOnce(async () => trimmedMain);
    vi.mocked(getPlaylistItems).mockImplementationOnce(async () => FIXTURE_ITEMS.archive456 ?? []);
    await pull();

    // In no playlist at all any more, so the song is forgotten.
    expect(db.prepare('SELECT 1 FROM tracks WHERE uri = ?').get('spotify:track:2')).toBeUndefined();
  });

  it('reads Main from Liked Songs (GET /me/tracks) when configured', async () => {
    setSetting('main_playlist_spotify_id', LIKED_SONGS_SENTINEL);
    setSetting('archive_playlist_spotify_id', 'archive456');

    const summary = await pull();

    expect(summary.mainTrackCount).toBe(1);
    const track = db
      .prepare('SELECT status, name FROM tracks WHERE uri = ?')
      .get('spotify:track:9') as {
      status: string;
      name: string;
    };
    expect(track).toEqual({ status: 'inbox', name: 'Liked Song' });

    const playlistRow = db
      .prepare('SELECT name, kind FROM playlists WHERE spotify_id = ?')
      .get(LIKED_SONGS_SENTINEL) as { name: string; kind: string };
    expect(playlistRow).toEqual({ name: 'Liked Songs', kind: 'main' });
  });
});
