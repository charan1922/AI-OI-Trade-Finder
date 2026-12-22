'use client';

/** Root error boundary (audit 2026-12-22: none existed across 29 pages —
 *  a render throw blanked the whole app with no recovery path). */
export default function Error({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div className="mx-auto max-w-lg p-8 text-center">
      <h2 className="text-lg font-semibold">Something went wrong on this page</h2>
      <p className="mt-2 text-sm text-muted-foreground">
        {error.message || 'Unexpected error.'} Trading guards run server-side and are unaffected.
      </p>
      <button
        type="button"
        onClick={reset}
        className="mt-4 rounded border border-border px-4 py-2 text-sm font-semibold hover:bg-muted"
      >
        Retry
      </button>
    </div>
  );
}
