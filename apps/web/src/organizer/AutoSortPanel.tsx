import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '../lib/api';

interface AutoSortPanelProps {
  playlistId: number;
  playlistName: string;
  onBulkAssign: (uris: string[], playlistId: number) => void;
}

export function AutoSortPanel({ playlistId, playlistName, onBulkAssign }: AutoSortPanelProps) {
  const { data: suggestions = [], isLoading } = useQuery({
    queryKey: ['playlist-suggestions', playlistId],
    queryFn: () => api.getPlaylistSuggestions(playlistId, 100),
  });
  const [checked, setChecked] = useState<Set<string>>(new Set());

  function toggle(uri: string) {
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(uri)) next.delete(uri);
      else next.add(uri);
      return next;
    });
  }

  return (
    <div className="flex flex-col p-3 text-sm">
      <div className="mb-2 flex items-center justify-between">
        <h3 className="font-semibold">Auto-sort: {playlistName}</h3>
        <button
          onClick={() => setChecked(new Set(suggestions.map((s) => s.uri)))}
          className="text-xs text-muted hover:text-ink"
        >
          Select all
        </button>
      </div>

      {isLoading && <p className="text-muted">Scoring candidates…</p>}
      {!isLoading && suggestions.length === 0 && (
        <p className="text-muted">
          No unassigned candidates score above 0 for this playlist's recipe yet.
        </p>
      )}

      <div className="flex-1 space-y-1 overflow-y-auto">
        {suggestions.map((s) => (
          <div key={s.uri} className="flex items-start gap-1 rounded px-1 py-1 hover:bg-ground">
            <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-2">
              <input
                type="checkbox"
                checked={checked.has(s.uri)}
                onChange={() => toggle(s.uri)}
                className="mt-0.5"
              />
              <div className="min-w-0 flex-1">
                <div className="truncate">{s.name}</div>
                <div className="truncate text-xs text-muted">
                  {s.artists} · {s.score} · {s.reason}
                </div>
              </div>
            </label>
            <a
              href={s.uri}
              aria-label={`Open ${s.name} in Spotify`}
              title="Open Spotify"
              className="px-1 text-xs text-accent hover:underline"
            >
              ↗
            </a>
          </div>
        ))}
      </div>

      <button
        disabled={checked.size === 0}
        onClick={() => {
          onBulkAssign([...checked], playlistId);
          setChecked(new Set());
        }}
        className="mt-2 rounded bg-accent text-white px-2 py-1.5 disabled:opacity-40"
      >
        Assign {checked.size > 0 ? checked.size : ''} to {playlistName}
      </button>
    </div>
  );
}
