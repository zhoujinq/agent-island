export function IslandMark({ attention = false }: { attention?: boolean }) {
  return (
    <svg className="island-mark" viewBox="0 0 40 40" fill="none" aria-hidden="true">
      <rect x="4" y="8" width="24" height="5" rx="2.5" fill="currentColor" opacity="0.42" />
      <rect x="4" y="17.5" width="30" height="5" rx="2.5" fill="currentColor" opacity="0.72" />
      <rect x="4" y="27" width="19" height="5" rx="2.5" fill="currentColor" />
      {attention && <circle cx="33" cy="10" r="4" fill="var(--coral)" stroke="var(--graphite)" strokeWidth="2" />}
    </svg>
  );
}
