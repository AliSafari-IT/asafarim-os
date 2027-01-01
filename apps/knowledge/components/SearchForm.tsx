/** The search box in the top bar: a plain GET to /search, so it works without JavaScript. */
export function SearchForm({ label }: { label: string }) {
  return (
    <form action="/search" role="search" className="search-form" aria-label="Site" data-testid="home-search">
      <input type="search" name="q" aria-label={label} placeholder="Search" maxLength={200} required />
      <button type="submit" aria-label="Search">
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
          <path
            d="M11 4a7 7 0 1 1 0 14 7 7 0 0 1 0-14Zm5 12 4 4"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
          />
        </svg>
      </button>
    </form>
  );
}
