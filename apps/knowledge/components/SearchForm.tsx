/** The search box on the home page and in the library: a plain GET to /search, so it works without JavaScript. */
export function SearchForm({
  label,
  placeholder = "A topic, a tool or an error message",
}: {
  label: string;
  placeholder?: string;
}) {
  return (
    <form action="/search" role="search" className="search-form" data-testid="home-search">
      <input type="search" name="q" aria-label={label} placeholder={placeholder} maxLength={200} required />
      <button type="submit">Search</button>
    </form>
  );
}
