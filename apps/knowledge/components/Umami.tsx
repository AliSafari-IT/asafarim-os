import {
  UMAMI_BEFORE_SEND,
  UMAMI_BEFORE_SEND_SCRIPT,
  UMAMI_DOMAINS,
  UMAMI_SCRIPT_URL,
  umamiWebsiteId,
} from "@/lib/umami";

/** Our own Umami (analytics.asafarim.site) on the public pages (lib/umami.ts). Server-rendered, so the tags exist only in the HTML. */
export function Umami() {
  const websiteId = umamiWebsiteId();
  if (!websiteId) return null;
  return (
    <>
      <script dangerouslySetInnerHTML={{ __html: UMAMI_BEFORE_SEND_SCRIPT }} />
      <script
        defer
        src={UMAMI_SCRIPT_URL}
        data-website-id={websiteId}
        data-domains={UMAMI_DOMAINS}
        data-before-send={UMAMI_BEFORE_SEND}
      />
    </>
  );
}
